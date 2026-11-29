import type { Backend, BackendConfig } from '../types/index.js';

export function createBackend(cfg: BackendConfig): Backend {
  return {
    id: cfg.id,
    url: cfg.url,
    weight: cfg.weight,
    healthy: true,
    activeConnections: 0,
    consecutiveFailures: 0,
    consecutiveSuccesses: 0,
    lastCheckedAt: 0,
    lastError: null,
    requests: 0,
    errors: 0,
  };
}

export function toConfig(backend: Backend): BackendConfig {
  return { id: backend.id, url: backend.url, weight: backend.weight };
}
