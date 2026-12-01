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
 * 少于该样本数时不计算 P95 / P99。
 * 只有 10 个请求时，1 个 1000ms 的慢请求就会让 P95 直接等于 1000ms，
 * 既误导用户，也会把控制台图表的 Y 轴顶满。
 */
const MIN_PERCENTILE_SAMPLES = 50;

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

  private percentileCache: {
    avg: number;
    p95: number | null;
    p99: number | null;
  } | null = null;
  private percentileCachedAt = 0;

  private windowStart = Date.now();
  private windowRequests = 0;
  private lastQps = 0;

  private logSeq = 0;
  /** 固定长度环形数组：写入 O(1)，不再用 unshift 的整体搬移。 */
  private readonly logs: Array<RequestLogEntry | undefined>;
  /** 下一个写入位置。 */
  private logCursor = 0;
  /** 当前有效条目数（未写满时小于 maxLogs）。 */
  private logCount = 0;
  private readonly maxLogs: number;

  constructor(maxLogs = 100) {
    this.maxLogs = Math.max(0, maxLogs);
    this.logs = new Array(this.maxLogs);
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

    this.logs[this.logCursor] = { id: ++this.logSeq, ts: Date.now(), ...entry };
    this.logCursor = (this.logCursor + 1) % this.maxLogs;
    if (this.logCount < this.maxLogs) this.logCount++;
  }

  /** 最新在前。 */
  getLogs(limit = 50): RequestLogEntry[] {
    if (this.logCount === 0) return [];

    const max = Math.max(1, Math.min(limit, this.maxLogs));
    const result: RequestLogEntry[] = [];
    for (let i = 1; i <= max && i <= this.logCount; i++) {
      const entry = this.logs[(this.logCursor - i + this.maxLogs) % this.maxLogs];
      if (entry) result.push(entry);
    }
    return result;
  }

  /** 只返回 id 大于 since 的日志（最新在前），供前端做增量追加。 */
  getLogsSince(since: number, limit = 50): RequestLogEntry[] {
    if (this.logCount === 0) return [];

    const max = Math.max(1, Math.min(limit, this.maxLogs));
    const oldestId = this.logCount < this.maxLogs ? 1 : this.logSeq - this.maxLogs + 1;

    // since 比环形缓冲区里最旧的还小，说明日志已被覆盖：按“全部”处理，
    // 否则会一路读到越界，看起来像 bug。
    let cursor = Number.isFinite(since) && since > 0 ? since : 0;
    if (cursor < oldestId - 1) cursor = oldestId - 1;

    const result: RequestLogEntry[] = [];
    for (let i = 1; i <= this.logCount; i++) {
      const entry = this.logs[(this.logCursor - i + this.maxLogs) % this.maxLogs];
      if (!entry) break;
      if (entry.id <= cursor) break;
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
    const { avg, p95, p99 } = this.percentiles(now);

    return {
      totalRequests: this.totalRequests,
      totalErrors: this.totalErrors,
      activeConnections: this.activeConnections,
      qps: round(qps),
      avgLatencyMs: round(avg),
      p95LatencyMs: p95 === null ? null : round(p95),
      p99LatencyMs: p99 === null ? null : round(p99),
      errorRate: this.totalRequests > 0 ? round((this.totalErrors / this.totalRequests) * 100) : 0,
      windowStart: this.windowStart,
    };
  }

  private percentiles(now: number): {
    avg: number;
    p95: number | null;
    p99: number | null;
  } {
    if (this.latencyCount === 0) return { avg: 0, p95: null, p99: null };

    const avg = this.latencySum / this.latencyCount;

    // 低样本量保护：平均延迟仍然有意义，分位数则先不给。
    if (this.latencyCount < MIN_PERCENTILE_SAMPLES) {
      return { avg, p95: null, p99: null };
    }

    if (this.percentileCache && now - this.percentileCachedAt < PERCENTILE_CACHE_MS) {
      return this.percentileCache;
    }

    const p95Target = Math.ceil(this.latencyCount * 0.95);
    const p99Target = Math.ceil(this.latencyCount * 0.99);

    let cumulative = 0;
    let p95 = MAX_LATENCY_MS;
    let p99 = MAX_LATENCY_MS;
    let found95 = false;

    // 一次遍历同时定位 P95 和 P99。
    for (let bucket = 0; bucket < BUCKET_COUNT; bucket++) {
      cumulative += this.histogram[bucket];
      if (!found95 && cumulative >= p95Target) {
        p95 = bucket;
        found95 = true;
      }
      if (cumulative >= p99Target) {
        p99 = bucket;
        break;
      }
    }

    const result = { avg, p95, p99 };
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
