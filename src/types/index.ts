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
  p95LatencyMs: number;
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
