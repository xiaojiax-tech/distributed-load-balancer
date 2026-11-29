import type { Backend } from '../types/index.js';

export interface Balancer {
  readonly name: string;
  /** 从给定的候选列表里挑一个；列表为空时返回 null。 */
  pick(backends: Backend[]): Backend | null;
}
