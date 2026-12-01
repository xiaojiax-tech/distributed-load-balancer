import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { parse as parseUrl, type Url } from 'node:url';
import httpProxy from 'http-proxy';
import type { Backend } from '../types/index.js';
import type { Registry } from '../registry/registry.js';
import type { Balancer } from '../balancer/index.js';
import { parseCookies, SESSION_COOKIE, type StickySession } from '../session/sticky.js';
import type { Metrics } from '../metrics/collector.js';
import type { ProxyAgents } from './agents.js';

const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const MAX_PATH_LENGTH = 300;

/**
 * 后端 URL 在运行期基本不变，预解析一次即可。
 * http-proxy 在拿到字符串 target 时，每个请求都会跑一次 legacy `url.parse`；
 * 传 `url.parse` 的结果进去可以完全跳过这一步，行为与它内部完全一致。
 */
const targetCache = new Map<string, Url>();

function parseTarget(url: string): Url {
  const cached = targetCache.get(url);
  if (cached) return cached;

  const parsed = parseUrl(url);
  if (targetCache.size > 1000) targetCache.clear();
  targetCache.set(url, parsed);
  return parsed;
}

type ProxyInstance = ReturnType<typeof httpProxy.createProxyServer>;

export interface ProxyDeps {
  lbId: string;
  registry: Registry;
  /** 用 getter 而不是快照，管理端切换算法后立即生效。 */
  balancer: () => Balancer;
  /** 同上：粘性开关运行时可以打开/关闭。 */
  sticky: () => StickySession | null;
  stickyTtlMs: number;
  metrics: Metrics;
  proxy: ProxyInstance;
  /** 复用到后端的 keep-alive 连接池。 */
  agents: ProxyAgents;
  maxRetries: number;
  healthPath: string;
}

export function createProxyServer(deps: ProxyDeps): http.Server {
  const server = http.createServer((req, res) => {
    void handle(req, res, deps).catch((err: unknown) => {
      console.error('[proxy] unhandled error:', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
      }
      if (!res.writableEnded) {
        res.end(JSON.stringify({ error: 'Internal Error' }));
      }
    });
  });

  server.on('upgrade', (req, socket, head) => {
    handleUpgrade(req, socket, head, deps);
  });

  return server;
}

async function handle(req: IncomingMessage, res: ServerResponse, deps: ProxyDeps): Promise<void> {
  const startedAt = process.hrtime.bigint();
  const requestPath = req.url ?? '/';

  // LB 自身的健康端点，不参与转发与指标统计。
  if (isLbHealth(requestPath, deps.healthPath)) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        status: 'ok',
        lb: deps.lbId,
        uptimeMs: Math.round(process.uptime() * 1000),
      }),
    );
    return;
  }

  deps.metrics.recordRequest();

  let selected: Backend | null = null;
  let finalized = false;

  const finalize = (status: number): void => {
    if (finalized) return;
    finalized = true;

    const latencyMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    deps.metrics.recordResponse();
    deps.metrics.recordLatency(latencyMs, status);
    deps.metrics.log({
      method: req.method ?? 'GET',
      path: requestPath.slice(0, MAX_PATH_LENGTH),
      backendId: selected?.id ?? null,
      status,
      latencyMs: Number(latencyMs.toFixed(1)),
    });
  };

  // 'close' 在正常结束和客户端中断时都会触发，避免 activeConnections 只增不减。
  res.once('close', () => finalize(res.statusCode || 499));

  const sticky = deps.sticky();
  // 粘性关闭时完全不解析 Cookie 头，省掉每请求的 split + decode。
  const rawCookie = sticky ? parseCookies(req.headers.cookie)[SESSION_COOKIE] : undefined;

  const first = selectBackend(deps, sticky, rawCookie);
  if (!first) {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'No healthy backend available' }));
    finalize(503);
    return;
  }

  const tried = new Set<string>();
  let attempt = 0;

  /**
   * 每个请求只挂一次 close/finish 监听：重试时只切换 currentBackend，
   * 不再叠加监听，也保证 decConn 最多执行一次。
   */
  let currentBackend: Backend | null = null;
  const release = (): void => {
    if (!currentBackend) return;
    // 顺序不能反：先 dec 再置空，否则重试时 dec 的是 null。
    deps.registry.decConn(currentBackend.id);
    currentBackend = null;
  };
  res.once('close', release);
  res.once('finish', release);

  function sendTo(target: Backend): void {
    release(); // 先 dec 掉上一台，首次调用是空操作
    selected = target;
    tried.add(target.id);
    attempt++;

    currentBackend = target;
    deps.registry.markRequest(target.id);
    deps.registry.incConn(target.id);

    res.setHeader('x-lb-backend', target.id);
    res.setHeader('x-lb-attempt', String(attempt));

    if (sticky) {
      const expected = sticky.sign(target.id);
      if (rawCookie !== expected) {
        res.setHeader(
          'Set-Cookie',
          `${SESSION_COOKIE}=${expected}; Path=/; Max-Age=${Math.max(
            1,
            Math.floor(deps.stickyTtlMs / 1000),
          )}; HttpOnly; SameSite=Lax`,
        );
      }
    }

    deps.proxy.web(
      req,
      res,
      {
        target: parseTarget(target.url),
        agent: deps.agents.for(target.url),
      },
      (err) => {
        release();
        onProxyError(err, target);
      },
    );
  }

  function onProxyError(err: Error, target: Backend): void {
    deps.registry.markError(target.id);
    // 快速失败：不等健康检查，立刻把它摘掉，后续请求立刻换台。
    deps.registry.setHealth(target.id, false);
    console.error(`[proxy] ${target.id} failed: ${describeError(err)}`);

    if (res.headersSent || res.writableEnded) {
      res.destroy();
      return;
    }

    const canRetry =
      attempt <= deps.maxRetries && IDEMPOTENT_METHODS.has((req.method ?? 'GET').toUpperCase());
    if (canRetry) {
      const next = deps.balancer().pick(
        deps.registry.getHealthy().filter((b) => !tried.has(b.id)),
      );
      if (next) {
        sendTo(next);
        return;
      }
    }

    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Bad Gateway', backend: target.id }));
  }

  sendTo(first);
}

function selectBackend(
  deps: ProxyDeps,
  sticky: StickySession | null,
  rawCookie: string | undefined,
): Backend | null {
  if (sticky && rawCookie) {
    const backendId = sticky.verify(rawCookie);
    if (backendId) {
      const backend = deps.registry.get(backendId);
      if (backend && backend.healthy) return backend;
    }
  }
  return deps.balancer().pick(deps.registry.getHealthy());
}

function handleUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  deps: ProxyDeps,
): void {
  const sticky = deps.sticky();
  const rawCookie = sticky ? parseCookies(req.headers.cookie)[SESSION_COOKIE] : undefined;
  const backend = selectBackend(deps, sticky, rawCookie);

  if (!backend) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  deps.registry.markRequest(backend.id);
  deps.registry.incConn(backend.id);

  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    deps.registry.decConn(backend.id);
  };
  socket.once('close', release);

  deps.proxy.ws(
    req,
    socket,
    head,
    { target: parseTarget(backend.url), agent: deps.agents.for(backend.url) },
    (err) => {
      release();
      deps.registry.markError(backend.id);
      deps.registry.setHealth(backend.id, false);
      deps.metrics.recordError();
      console.error(`[proxy:ws] ${backend.id} failed: ${describeError(err)}`);
      socket.destroy();
    },
  );
}

function isLbHealth(path: string, healthPath: string): boolean {
  const pathname = path.split('?')[0];
  return pathname === healthPath || pathname === '/__lb_health';
}

/** socket 被对端直接关闭时 err.message 可能是空串，退回到 code。 */
function describeError(err: Error): string {
  if (err.message) return err.message;
  const code = (err as NodeJS.ErrnoException).code;
  return code ? String(code) : 'unknown error';
}
