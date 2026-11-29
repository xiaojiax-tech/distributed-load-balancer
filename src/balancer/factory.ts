import type { Algorithm } from '../types/index.js';
import type { Balancer } from './index.js';
import { RoundRobinBalancer } from './round-robin.js';
import { LeastConnectionsBalancer } from './least-connections.js';
import { WeightedBalancer } from './weighted.js';

export function createBalancer(name: Algorithm): Balancer {
  switch (name) {
    case 'round-robin':
      return new RoundRobinBalancer();
    case 'least-connections':
      return new LeastConnectionsBalancer();
    case 'weighted':
      return new WeightedBalancer();
    default: {
      // 双保险：即使管理端漏了校验，也不会返回 undefined 让代理层崩溃。
      const exhaustive: never = name;
      throw new Error(`Unknown balancing algorithm: ${String(exhaustive)}`);
    }
  }
}
