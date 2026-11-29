import type { Backend } from '../types/index.js';
import type { Balancer } from './index.js';

export class LeastConnectionsBalancer implements Balancer {
  readonly name = 'least-connections';

  pick(backends: Backend[]): Backend | null {
    if (backends.length === 0) return null;

    let best = backends[0];
    for (const backend of backends) {
      if (backend.activeConnections < best.activeConnections) {
        best = backend;
        continue;
      }
      // 连接数相同时，用累计请求数做二次判定，避免永远压在第一台。
      if (
        backend.activeConnections === best.activeConnections &&
        backend.requests < best.requests
      ) {
        best = backend;
      }
    }
    return best;
  }
}
