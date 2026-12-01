import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import { z, ZodError } from 'zod';
import type { Algorithm } from '../types/index.js';
import type { Registry } from '../registry/registry.js';
import type { Metrics } from '../metrics/collector.js';

export interface AdminDeps {
  lbId: string;
  lbPort: number;
  adminPort: number;
  startedAt: number;
  redisEnabled: boolean;
  healthPath: string;
  registry: Registry;
  metrics: Metrics;
  getAlgorithm: () => Algorithm;
  setAlgorithm: (algorithm: Algorithm) => void;
  getSticky: () => boolean;
  setSticky: (enabled: boolean) => void;
}

const algorithmSchema = z.object({
  algorithm: z.enum(['round-robin', 'least-connections', 'weighted']),
});

const stickySchema = z.object({
  sticky: z.boolean(),
});

const backendSchema = z.object({
  id: z.string().min(1).max(128).optional(),
  url: z.string().url(),
  weight: z.number().positive().max(1000).optional(),
});

const weightSchema = z.object({
  weight: z.number().positive().max(1000),
});

const testSchema = z.object({
  count: z.number().int().min(1).max(200).optional(),
  path: z.string().startsWith('/').max(200).optional(),
});

function invalid(reply: FastifyReply, error: ZodError) {
  return reply.code(400).send({
    error: 'Invalid request',
    issues: error.issues.map((issue) => ({
      path: issue.path.join('.') || '(root)',
      message: issue.message,
    })),
  });
}

function idFromUrl(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl);
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    return `${url.hostname}:${port}`;
  } catch {
    return null;
  }
}

export async function createAdminServer(deps: AdminDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });

  app.setErrorHandler((error: unknown, _req, reply) => {
    if (error instanceof ZodError) return invalid(reply, error);

    const fastifyError = error as { statusCode?: number; message?: string };
    const status =
      typeof fastifyError.statusCode === 'number' && fastifyError.statusCode >= 400
        ? fastifyError.statusCode
        : 500;
    if (status >= 500) console.error('[admin]', error);
    return reply.code(status).send({ error: fastifyError.message ?? 'Internal Server Error' });
  });

  const listBackends = () =>
    deps.registry.getAll().map((backend) => ({
      id: backend.id,
      url: backend.url,
      weight: backend.weight,
      healthy: backend.healthy,
      activeConnections: backend.activeConnections,
      consecutiveFailures: backend.consecutiveFailures,
      consecutiveSuccesses: backend.consecutiveSuccesses,
      lastCheckedAt: backend.lastCheckedAt,
      lastError: backend.lastError,
      requests: backend.requests,
      errors: backend.errors,
    }));

  const configPayload = () => ({
    lbId: deps.lbId,
    lbPort: deps.lbPort,
    adminPort: deps.adminPort,
    startedAt: deps.startedAt,
    algorithm: deps.getAlgorithm(),
    sticky: deps.getSticky(),
    redis: deps.redisEnabled,
    healthPath: deps.healthPath,
    backends: deps.registry.getAll().length,
    healthyBackends: deps.registry.getHealthy().length,
    node: process.version,
  });

  app.get('/admin/stats', async () => deps.metrics.snapshot());

  /**
   * 控制台一次轮询就能拿到全部数据，避免每秒 4 个往返。
   */
  app.get('/admin/dashboard', async (req) => {
    const { logs } = req.query as { logs?: string };
    const parsed = Number(logs ?? 40);
    const limit = Number.isFinite(parsed) ? Math.max(1, Math.min(200, parsed)) : 40;

    return {
      stats: deps.metrics.snapshot(),
      backends: listBackends(),
      config: configPayload(),
      logs: deps.metrics.getLogs(limit),
      seq: deps.metrics.getSeq(),
      serverTime: Date.now(),
    };
  });

  app.get('/admin/logs', async (req) => {
    const { limit, since } = req.query as { limit?: string; since?: string };
    const parsedLimit = Number(limit ?? 50);
    const safeLimit = Number.isFinite(parsedLimit) ? parsedLimit : 50;
    const parsedSince = Number(since ?? 0);
    return deps.metrics.getLogsSince(Number.isFinite(parsedSince) ? parsedSince : 0, safeLimit);
  });

  app.get('/admin/backends', async () => listBackends());

  app.post('/admin/backends', async (req, reply) => {
    const parsed = backendSchema.safeParse(req.body);
    if (!parsed.success) return invalid(reply, parsed.error);

    const url = parsed.data.url.replace(/\/+$/, '');
    const id = parsed.data.id ?? idFromUrl(url);
    if (!id) return reply.code(400).send({ error: `Invalid backend url: ${parsed.data.url}` });

    const weight = parsed.data.weight ?? 1;
    if (!deps.registry.add({ id, url, weight })) {
      return reply.code(409).send({ error: `Backend "${id}" already exists` });
    }
    return reply.code(201).send({ ok: true, backend: { id, url, weight } });
  });

  app.patch('/admin/backends/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = weightSchema.safeParse(req.body);
    if (!parsed.success) return invalid(reply, parsed.error);

    if (!deps.registry.get(id)) {
      return reply.code(404).send({ error: `Backend "${id}" not found` });
    }
    deps.registry.setWeight(id, parsed.data.weight);
    return { ok: true, id, weight: parsed.data.weight };
  });

  app.delete('/admin/backends/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!deps.registry.remove(id)) {
      return reply.code(404).send({ error: `Backend "${id}" not found` });
    }
    return { ok: true, id };
  });

  app.get('/admin/algorithm', async () => ({ algorithm: deps.getAlgorithm() }));

  app.post('/admin/algorithm', async (req, reply) => {
    const parsed = algorithmSchema.safeParse(req.body);
    if (!parsed.success) return invalid(reply, parsed.error);

    deps.setAlgorithm(parsed.data.algorithm);
    return { ok: true, algorithm: parsed.data.algorithm };
  });

  app.get('/admin/sticky', async () => ({ sticky: deps.getSticky() }));

  app.post('/admin/sticky', async (req, reply) => {
    const parsed = stickySchema.safeParse(req.body);
    if (!parsed.success) return invalid(reply, parsed.error);

    deps.setSticky(parsed.data.sticky);
    return { ok: true, sticky: parsed.data.sticky };
  });

  app.get('/admin/config', async () => configPayload());

  // 从 LB 自己的代理端口发真实请求，方便演示“一键造流量”。
  app.post('/admin/test', async (req, reply) => {
    const parsed = testSchema.safeParse(req.body ?? {});
    if (!parsed.success) return invalid(reply, parsed.error);

    const count = parsed.data.count ?? 10;
    const targetPath = parsed.data.path ?? '/';

    const results = await Promise.all(
      Array.from({ length: count }, async () => {
        try {
          const res = await fetch(`http://127.0.0.1:${deps.lbPort}${targetPath}`, {
            signal: AbortSignal.timeout(15_000),
          });
          const backendId = res.headers.get('x-lb-backend');
          await res.arrayBuffer().catch(() => undefined);
          return { status: res.status, backendId };
        } catch (err) {
          return {
            status: 0,
            backendId: null,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );

    const counts: Record<string, number> = {};
    for (const result of results) {
      const key = result.backendId ?? 'none';
      counts[key] = (counts[key] ?? 0) + 1;
    }
    return { requested: count, counts, results };
  });

  app.get('/', async (_req, reply) => {
    const file = path.resolve(process.cwd(), 'dashboard/index.html');
    if (!fs.existsSync(file)) {
      return reply.code(404).type('text/plain; charset=utf-8').send('dashboard/index.html not found');
    }
    return reply.type('text/html; charset=utf-8').send(fs.readFileSync(file, 'utf8'));
  });

  app.get('/favicon.ico', async (_req, reply) => reply.code(204).send());

  return app;
}
