#!/usr/bin/env node
/**
 * 一键启动多个测试后端。
 *
 *   npm run dev:backends
 *   BACKEND_COUNT=4 npm run dev:backends
 *   BACKEND_BASE_PORT=3101 npm run dev:backends
 *
 * 端口默认 3101、3102、3103…（避开常见的 3000/3001 冲突）。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tsxCli = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const entry = path.join(root, 'src', 'backend-server.ts');

if (!existsSync(tsxCli)) {
  console.error('[dev:backends] tsx not found. Run "npm install" first.');
  process.exit(1);
}

const count = Math.max(1, Number(process.env.BACKEND_COUNT ?? 3) || 3);
const basePort = Number(process.env.BACKEND_BASE_PORT ?? 3101) || 3101;
const delay = process.env.SIMULATED_DELAY_MS ?? '10';

let stopping = false;
const children = [];

for (let i = 0; i < count; i++) {
  const port = basePort + i;
  const id = `backend-${i + 1}`;

  const child = spawn(process.execPath, [tsxCli, entry], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      BACKEND_ID: id,
      SIMULATED_DELAY_MS: delay,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  // 后端自己会打印 [backend-N] 前缀，这里直接透传，避免出现双前缀。
  child.stdout.on('data', (chunk) => process.stdout.write(chunk));
  child.stderr.on('data', (chunk) => process.stderr.write(chunk));
  child.on('exit', (code) => {
    if (!stopping && code !== 0) console.error(`[dev:backends] ${id} exited with code ${code}`);
  });

  children.push(child);
}

console.log(
  `[dev:backends] started ${count} backend(s) on ports ${basePort}..${basePort + count - 1}`,
);
console.log(`[dev:backends] BACKENDS=http://localhost:${basePort}#3` +
  Array.from({ length: count - 1 }, (_, i) => `,http://localhost:${basePort + i + 1}`).join(''));

function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`\n[dev:backends] ${signal} received, stopping ${children.length} backend(s)...`);

  for (const child of children) child.kill('SIGTERM');

  const force = setTimeout(() => {
    for (const child of children) child.kill('SIGKILL');
    process.exit(0);
  }, 3000);
  force.unref();

  Promise.all(
    children.map(
      (child) =>
        new Promise((resolve) => {
          if (child.exitCode !== null) resolve();
          else child.once('exit', resolve);
        }),
    ),
  ).then(() => {
    clearTimeout(force);
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
