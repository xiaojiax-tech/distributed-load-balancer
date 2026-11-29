import type { Backend } from '../types/index.js';
import type { Balancer } from './index.js';

export class RoundRobinBalancer implements Balancer {
  readonly name = 'round-robin';
  private counter = 0;

  pick(backends: Backend[]): Backend | null {
    if (backends.length === 0) return null;
    const backend = backends[this.counter % backends.length];
    this.counter = (this.counter + 1) % 1_000_000;
    return backend;
  }
}
