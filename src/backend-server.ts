import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';

const id = process.env.BACKEND_ID ?? 'backend-1';
const port = Number(process.env.PORT ?? 3101);
const delayMs = Number(process.env.SIMULATED_DELAY_MS ?? 0);
const errorRate = Number(process.env.SIMULATED_ERROR_RATE ?? 0);

const app = Fastify({ logger: false });

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

app.get('/health', async () => ({
  status: 'ok',
  id,
  uptime: Math.round(process.uptime()),
}));

app.get('/fail', async (_req, reply) =>
  reply.code(500).send({ error: 'simulated failure', server: id }),
);

app.get('/slow', async (req) => {
  const { ms } = req.query as { ms?: string };
  const parsed = Number(ms ?? 1000);
  const wait = Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 60_000) : 1000;
  await sleep(wait);
  return { server: id, path: req.url, slowMs: wait, ts: Date.now() };
});

async function handleAny(req: FastifyRequest, reply: FastifyReply) {
  if (errorRate > 0 && Math.random() < errorRate) {
    return reply.code(500).send({ error: 'random failure', server: id });
  }
  if (delayMs > 0) {
    await sleep(Math.random() * delayMs);
  }
  return {
    server: id,
    method: req.method,
    path: req.url,
    ts: Date.now(),
    pid: process.pid,
  };
}

// Fastify v5 的通配路由是 `/*`；额外注册 `/` 以兼容不同 find-my-way 版本。
app.all('/', handleAny);
app.all('/*', handleAny);

app
  .listen({ port, host: '0.0.0.0' })
  .then(() => {
    console.log(`[${id}] listening on :${port} (delay≈${delayMs}ms, errorRate=${errorRate})`);
  })
  .catch((err: unknown) => {
    console.error(`[${id}] failed to start:`, err);
    process.exit(1);
  });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void app.close().then(() => process.exit(0));
  });
}
