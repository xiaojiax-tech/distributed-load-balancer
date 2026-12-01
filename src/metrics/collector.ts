import type { MetricsSnapshot, RequestLogEntry } from '../types/index.js';

const WINDOW_MS = 5000;

/** 直方图覆盖 0–1000ms，最后一桶是 overflow。 */
const MAX_LATENCY_MS = 1000;
const BUCKET_COUNT = MAX_LATENCY_MS + 1;

/** 每分钟把桶计数衰减一半，让分位数反映“最近”的流量而不是启动至今。 */
const DECAY_INTERVAL_MS = 60_000;

/** 同一毫秒内多个控制台轮询时，复用上一次的分位数结果。 */
const PERCENTILE_CACHE_MS = 200;

/**
 * 指标采集。
 *
 * 关键点：
 * 1. snapshot() 是纯读操作（只在窗口过期时顺带滚动一次），
 *    所以多个控制台同时轮询不会互相影响 QPS 结果。
 * 2. 延迟用固定桶直方图统计，插入 O(1)、P95 查询 O(桶数)。
 *    早期版本用数组 + `splice(0, 1)` 维护 2 万样本，数组满之后
 *    每个请求都要整体前移 2 万个元素，是真正的高 QPS 热点。
 */
export class Metrics {
  private totalRequests = 0;
  private totalErrors = 0;
  private activeConnections = 0;

  private readonly histogram = new Uint32Array(BUCKET_COUNT);
  private latencySum = 0;
  private latencyCount = 0;
  private decayedAt = Date.now();

  private percentileCache: { avg: number; p95: number } | null = null;
  private percentileCachedAt = 0;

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
    const value = Number.isFinite(ms) && ms > 0 ? ms : 0;
    const bucket = value >= MAX_LATENCY_MS ? MAX_LATENCY_MS : Math.floor(value);

    this.histogram[bucket]++;
    this.latencySum += value;
    this.latencyCount++;
    this.percentileCache = null;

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

  /** 只返回 id 大于 since 的日志，供前端做增量追加。 */
  getLogsSince(since: number, limit = 50): RequestLogEntry[] {
    if (!Number.isFinite(since) || since <= 0) return this.getLogs(limit);
    const result: RequestLogEntry[] = [];
    const max = Math.max(1, Math.min(limit, this.maxLogs));
    for (const entry of this.logs) {
      if (entry.id <= since) break;
      result.push(entry);
      if (result.length >= max) break;
    }
    return result;
  }

  /** 当前日志序号，前端可以据此做增量拉取。 */
  getSeq(): number {
    return this.logSeq;
  }

  getActiveConnections(): number {
    return this.activeConnections;
  }

  snapshot(): MetricsSnapshot {
    this.rotate();
    this.decay();

    const now = Date.now();
    const elapsed = Math.max(0.001, (now - this.windowStart) / 1000);
    const qps = this.windowRequests > 0 ? this.windowRequests / elapsed : this.lastQps;
    const { avg, p95 } = this.percentiles(now);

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

  private percentiles(now: number): { avg: number; p95: number } {
    if (this.latencyCount === 0) return { avg: 0, p95: 0 };

    if (this.percentileCache && now - this.percentileCachedAt < PERCENTILE_CACHE_MS) {
      return this.percentileCache;
    }

    const target = Math.ceil(this.latencyCount * 0.95);
    let cumulative = 0;
    let p95 = MAX_LATENCY_MS;

    for (let bucket = 0; bucket < BUCKET_COUNT; bucket++) {
      cumulative += this.histogram[bucket];
      if (cumulative >= target) {
        p95 = bucket;
        break;
      }
    }

    const result = { avg: this.latencySum / this.latencyCount, p95 };
    this.percentileCache = result;
    this.percentileCachedAt = now;
    return result;
  }

  /** 指数衰减：旧样本逐渐淡出，避免启动几小时后 P95 被历史数据拖住。 */
  private decay(): void {
    const now = Date.now();
    if (now - this.decayedAt < DECAY_INTERVAL_MS) return;
    this.decayedAt = now;

    for (let i = 0; i < BUCKET_COUNT; i++) {
      this.histogram[i] = Math.floor(this.histogram[i] / 2);
    }
    this.latencySum /= 2;
    this.latencyCount = Math.floor(this.latencyCount / 2);
    this.percentileCache = null;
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
