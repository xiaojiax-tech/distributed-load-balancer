import httpProxy from 'http-proxy';
import { config, parseBackends } from './config/index.js';
import { Registry } from './registry/registry.js';
import { RedisSync } from './registry/redis-sync.js';
import { createBalancer } from './balancer/factory.js';
import type { Algorithm } from './types/index.js';
import { HealthChecker } from './health/checker.js';
import { StickySession } from './session/sticky.js';
import { Metrics } from './metrics/collector.js';
import { createProxyServer } from './proxy/server.js';
import { createProxyAgents } from './proxy/agents.js';
import { createAdminServer } from './admin/server.js';

async function main(): Promise<void> {
  const startedAt = Date.now();

  const registry = new Registry();
  for (const cfg of parseBackends()) {
    registry.add(cfg);
  }
  console.log(`[${config.LB_ID}] ${registry.getAll().length} backend(s) configured`);

  // Redis 是可选的：没配 REDIS_URL 就纯内存运行。
  let redis: RedisSync | null = config.REDIS_URL
    ? new RedisSync(config.REDIS_URL, registry)
    : null;
  if (redis) {
    try {
      await redis.init();
      console.log(`[${config.LB_ID}] redis sync enabled (${config.REDIS_URL})`);
    } catch (err) {
      console.error(
        `[${config.LB_ID}] redis unavailable, running without sync: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      await redis.close().catch(() => undefined);
      redis = null;
    }
  } else {
    console.log(`[${config.LB_ID}] redis not configured, running in memory-only mode`);
  }

  let algorithm: Algorithm = config.ALGORITHM;
  let balancer = createBalancer(algorithm);
  let stickyEnabled = config.STICKY;
  const stickyImpl = new StickySession(config.SESSION_SECRET);
  const metrics = new Metrics(config.REQUEST_LOG_SIZE);

  const health = new HealthChecker(registry, {
    intervalMs: config.HEALTH_INTERVAL_MS,
    timeoutMs: config.HEALTH_TIMEOUT_MS,
    failureThreshold: config.HEALTH_FAILURE_THRESHOLD,
    successThreshold: config.HEALTH_SUCCESS_THRESHOLD,
    path: config.HEALTH_PATH,
    jitterMs: config.HEALTH_JITTER_MS,
  });

  const agents = createProxyAgents(config.PROXY_MAX_SOCKETS);
  // 静态选项上提到这里：http-proxy 每个请求都会 extend 一次全局 options，
  // 放在这里可以让每次调用只合并 { target, agent }。
  const proxyInstance = httpProxy.createProxyServer({
    xfwd: true,
    changeOrigin: true,
    proxyTimeout: config.PROXY_TIMEOUT_MS,
  });
  // http-proxy 在没有业务监听器时会直接 throw，必须挂一个。
  proxyInstance.on('error', (err) => {
    console.error('[proxy:global]', err.message);
  });

  const proxyServer = createProxyServer({
    lbId: config.LB_ID,
    registry,
    balancer: () => balancer,
    sticky: () => (stickyEnabled ? stickyImpl : null),
    stickyTtlMs: config.STICKY_TTL_MS,
    metrics,
    proxy: proxyInstance,
    agents,
    maxRetries: config.MAX_RETRIES,
    healthPath: config.HEALTH_PATH,
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    proxyServer.once('error', onError);
    proxyServer.listen(config.LB_PORT, '0.0.0.0', () => {
      proxyServer.off('error', onError);
      resolve();
    });
  });
  console.log(`[${config.LB_ID}] proxy listening on :${config.LB_PORT}`);
  health.start();

  const admin = await createAdminServer({
    lbId: config.LB_ID,
    lbPort: config.LB_PORT,
    adminPort: config.ADMIN_PORT,
    startedAt,
    redisEnabled: redis !== null,
    healthPath: config.HEALTH_PATH,
    registry,
    metrics,
    getAlgorithm: () => algorithm,
    setAlgorithm: (next) => {
      algorithm = next;
      balancer = createBalancer(next);
      console.log(`[${config.LB_ID}] algorithm -> ${next}`);
    },
    getSticky: () => stickyEnabled,
    setSticky: (enabled) => {
      stickyEnabled = enabled;
      console.log(`[${config.LB_ID}] sticky -> ${enabled ? 'on' : 'off'}`);
    },
  });

  await admin.listen({ port: config.ADMIN_PORT, host: '0.0.0.0' });
  console.log(`[${config.LB_ID}] admin + dashboard on :${config.ADMIN_PORT}`);

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[${config.LB_ID}] ${signal} received, shutting down...`);

    health.stop();

    // 1. 停止接收新连接，并关掉空闲的 keep-alive 连接（否则 close 会一直等它们）。
    const drained = new Promise<void>((resolve) => {
      proxyServer.close(() => resolve());
      proxyServer.closeIdleConnections();
    });

    // 2. 等在途请求结束，最多 5 秒。
    const outcome = await new Promise<'drained' | 'timeout'>((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), 5000);
      timer.unref();
      void drained.then(() => {
        clearTimeout(timer);
        resolve('drained');
      });
    });
    if (outcome === 'timeout') {
      console.warn(
        `[${config.LB_ID}] drain timeout, ${metrics.getActiveConnections()} request(s) still in flight`,
      );
    }

    await Promise.allSettled([admin.close(), redis ? redis.close() : Promise.resolve()]);
    agents.destroy();

    console.log(`[${config.LB_ID}] bye`);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err: unknown) => {
  console.error('[lb] fatal:', err);
  process.exit(1);
});
