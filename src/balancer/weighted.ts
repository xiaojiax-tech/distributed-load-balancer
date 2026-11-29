import type { Backend } from '../types/index.js';
import type { Balancer } from './index.js';

/** 平滑加权轮询（Smooth Weighted Round Robin）。 */
export class WeightedBalancer implements Balancer {
  readonly name = 'weighted';
  private readonly currentWeights = new Map<string, number>();

  pick(backends: Backend[]): Backend | null {
    if (backends.length === 0) return null;

    // 清理已经下线的后端，避免它们重新上线时带着旧的“欠账”造成突发。
    if (this.currentWeights.size > backends.length) {
      const alive = new Set(backends.map((b) => b.id));
      for (const id of this.currentWeights.keys()) {
        if (!alive.has(id)) this.currentWeights.delete(id);
      }
    }

    let total = 0;
    let best: Backend | null = null;
    let bestWeight = -Infinity;

    for (const backend of backends) {
      total += backend.weight;
      const current = (this.currentWeights.get(backend.id) ?? 0) + backend.weight;
      this.currentWeights.set(backend.id, current);
      if (current > bestWeight) {
        bestWeight = current;
        best = backend;
      }
    }

    if (best) this.currentWeights.set(best.id, bestWeight - total);
    return best;
  }
}
