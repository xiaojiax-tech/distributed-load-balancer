export type Algorithm = 'round-robin' | 'least-connections' | 'weighted';

export interface Backend {
  id: string;
  url: string;
  weight: number;
  healthy: boolean;
  activeConnections: number;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  lastCheckedAt: number;
  lastError: string | null;
  requests: number;
  errors: number;
}

export interface BackendConfig {
  id: string;
  url: string;
  weight: number;
}

export type RegistryEvent =
  | { type: 'health'; backendId: string; healthy: boolean }
  | { type: 'added'; backend: BackendConfig }
  | { type: 'removed'; backendId: string }
  | { type: 'weight'; backendId: string; weight: number };

export interface MetricsSnapshot {
  totalRequests: number;
  totalErrors: number;
  activeConnections: number;
  qps: number;
  avgLatencyMs: number;
  /** 样本不足时返回 null（前端显示 `-`），避免 1 个慢请求直接把 P95 顶到 1000ms。 */
  p95LatencyMs: number | null;
  p99LatencyMs: number | null;
  errorRate: number;
  windowStart: number;
}

export interface RequestLogEntry {
  id: number;
  ts: number;
  method: string;
  path: string;
  backendId: string | null;
  status: number;
  latencyMs: number;
}
