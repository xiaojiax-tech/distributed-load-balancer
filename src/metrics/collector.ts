import type { MetricsSnapshot, RequestLogEntry } from '../types/index.js';

const WINDOW_MS = 5000;
const MAX_LATENCY_SAMPLES = 20_000;

/**
 * 指标采集。
 *
 * 关键点：snapshot() 是纯读操作（只在窗口过期时顺带滚动一次），
 * 所以多个控制台同时轮询不会互相影响 QPS 结果。
 */
export class Metrics {
  private totalRequests = 0;
  private totalErrors = 0;
  private activeConnections = 0;
  private readonly latencies: number[] = [];

  private windowStart = Date.now();
  private windowRequests = 0;
  private lastQps = 0;

  private logSeq = 0;
  private readonly logs: RequestLogEntry[] = [];
  private readonly maxLogs: number;

  constructor(maxLogs = 100) {
    this.maxLogs = maxLogs;
  }

  recordRequest(): void {
    this.rotate();
    this.totalRequests++;
    this.windowRequests++;
    this.activeConnections++;
  }

  recordResponse(): void {
    this.activeConnections = Math.max(0, this.activeConnections - 1);
  }

  /** 5xx 在这里统一计入错误数，避免和 recordError() 重复计数。 */
  recordLatency(ms: number, status: number): void {
    const value = Number.isFinite(ms) && ms >= 0 ? ms : 0;
    this.latencies.push(value);
    if (this.latencies.length > MAX_LATENCY_SAMPLES) {
      this.latencies.splice(0, this.latencies.length - MAX_LATENCY_SAMPLES);
    }
    if (status >= 500) this.totalErrors++;
  }

  /** 仅用于没有 HTTP 响应的错误（例如 WebSocket 建连失败）。 */
  recordError(): void {
    this.totalErrors++;
  }

  log(entry: Omit<RequestLogEntry, 'id' | 'ts'>): void {
    if (this.maxLogs <= 0) return;
    this.logs.unshift({ id: ++this.logSeq, ts: Date.now(), ...entry });
    if (this.logs.length > this.maxLogs) this.logs.length = this.maxLogs;
  }

  getLogs(limit = 50): RequestLogEntry[] {
    return this.logs.slice(0, Math.max(1, Math.min(limit, this.maxLogs)));
  }

  snapshot(): MetricsSnapshot {
    this.rotate();

    const now = Date.now();
    const elapsed = Math.max(0.001, (now - this.windowStart) / 1000);
    const qps = this.windowRequests > 0 ? this.windowRequests / elapsed : this.lastQps;

    const sorted = [...this.latencies].sort((a, b) => a - b);
    const avg = sorted.length > 0 ? sorted.reduce((sum, v) => sum + v, 0) / sorted.length : 0;
    const p95 =
      sorted.length > 0
        ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]
        : 0;

    return {
      totalRequests: this.totalRequests,
      totalErrors: this.totalErrors,
      activeConnections: this.activeConnections,
      qps: round(qps),
      avgLatencyMs: round(avg),
      p95LatencyMs: round(p95),
      errorRate: this.totalRequests > 0 ? round((this.totalErrors / this.totalRequests) * 100) : 0,
      windowStart: this.windowStart,
    };
  }

  private rotate(): void {
    const now = Date.now();
    const elapsedMs = now - this.windowStart;
    if (elapsedMs < WINDOW_MS) return;

    if (elapsedMs > 0) this.lastQps = this.windowRequests / (elapsedMs / 1000);
    this.windowStart = now;
    this.windowRequests = 0;
  }
}

function round(value: number): number {
  return Number(value.toFixed(2));
}
