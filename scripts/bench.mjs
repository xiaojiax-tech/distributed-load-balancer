#!/usr/bin/env node
/**
 * 零依赖压测脚本。
 *
 *   node scripts/bench.mjs                        # 5000 请求 / 50 并发，打 8080
 *   node scripts/bench.mjs -n 20000 -c 100
 *   node scripts/bench.mjs -u http://localhost:3101/   # 直连某台后端做对照
 *
 * 输出 QPS、平均延迟、P50/P95/P99、状态码分布与错误数。
 */
import { performance } from 'node:perf_hooks';

function parseArgs(argv) {
  const opts = { n: 5000, c: 50, u: 'http://localhost:8080/', warmup: 200, timeout: 15000 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case '-n':
      case '--requests':
        opts.n = Number(next());
        break;
      case '-c':
      case '--concurrency':
        opts.c = Number(next());
        break;
      case '-u':
      case '--url':
        opts.u = next();
        break;
      case '-w':
      case '--warmup':
        opts.warmup = Number(next());
        break;
      case '--timeout':
        opts.timeout = Number(next());
        break;
      case '-h':
      case '--help':
        console.log('usage: node scripts/bench.mjs [-n requests] [-c concurrency] [-u url] [-w warmup]');
        process.exit(0);
      default:
        console.error(`unknown argument: ${arg}`);
        process.exit(1);
    }
  }
  if (!Number.isFinite(opts.n) || opts.n < 1) throw new Error('invalid -n');
  if (!Number.isFinite(opts.c) || opts.c < 1) throw new Error('invalid -c');
  return opts;
}

const { n: total, c: concurrency, u: url, warmup, timeout } = parseArgs(process.argv.slice(2));

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[index];
}

async function run(count) {
  const latencies = new Float64Array(count);
  const statuses = new Map();
  let errors = 0;
  let cursor = 0;

  const startedAt = performance.now();

  const worker = async () => {
    for (;;) {
      const index = cursor++;
      if (index >= count) return;

      const t0 = performance.now();
      try {
        const res = await fetch(url, {
          headers: { connection: 'keep-alive' },
          signal: AbortSignal.timeout(timeout),
        });
        await res.arrayBuffer().catch(() => undefined);
        statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
        if (res.status >= 500) errors++;
      } catch {
        errors++;
        statuses.set(0, (statuses.get(0) ?? 0) + 1);
      }
      latencies[index] = performance.now() - t0;
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, count) }, worker));

  const elapsedSec = (performance.now() - startedAt) / 1000;
  const sorted = Array.from(latencies).sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);

  return {
    elapsedSec,
    qps: count / elapsedSec,
    avg: sum / count,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    p99: percentile(sorted, 0.99),
    max: sorted[sorted.length - 1] ?? 0,
    errors,
    statuses,
  };
}

const fmt = (value, digits = 2) => value.toFixed(digits);

console.log(`target      ${url}`);
console.log(`requests    ${total}   concurrency ${concurrency}`);

if (warmup > 0) {
  process.stdout.write('warmup...   ');
  await run(warmup);
  console.log('done');
}

const result = await run(total);

console.log('');
console.log('--- result ---');
console.log(`QPS         ${fmt(result.qps, 1)}`);
console.log(`latency avg ${fmt(result.avg)} ms`);
console.log(`latency p50 ${fmt(result.p50)} ms`);
console.log(`latency p95 ${fmt(result.p95)} ms`);
console.log(`latency p99 ${fmt(result.p99)} ms`);
console.log(`latency max ${fmt(result.max)} ms`);
console.log(`elapsed     ${fmt(result.elapsedSec, 2)} s`);
console.log(`errors      ${result.errors}`);
console.log(
  `statuses    ${[...result.statuses.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([code, count]) => `${code}×${count}`)
    .join('  ')}`,
);
