import type { Backend, BackendConfig, RegistryEvent } from '../types/index.js';
import { createBackend } from './backend.js';

type Listener = (event: RegistryEvent) => void;

export class Registry {
  private readonly backends = new Map<string, Backend>();
  private readonly listeners = new Set<Listener>();

  /**
   * 健康列表缓存。getHealthy() 在每个请求上都会被调用，
   * 每次都 spread + filter 会产生两个临时数组，属于高频分配点。
   * 只在增删后端 / 健康状态变化时失效重建。
   */
  private healthyCache: Backend[] | null = null;

  /** 返回 false 表示 id 已存在（未做任何修改）。 */
  add(cfg: BackendConfig): boolean {
    if (this.backends.has(cfg.id)) return false;
    this.backends.set(cfg.id, createBackend(cfg));
    this.healthyCache = null;
    this.emit({ type: 'added', backend: cfg });
    return true;
  }

  /** 用于 Redis 同步：存在则更新权重，不存在则新增。 */
  upsert(cfg: BackendConfig): void {
    if (this.backends.has(cfg.id)) {
      this.setWeight(cfg.id, cfg.weight);
      return;
    }
    this.add(cfg);
  }

  remove(id: string): boolean {
    if (!this.backends.delete(id)) return false;
    this.healthyCache = null;
    this.emit({ type: 'removed', backendId: id });
    return true;
  }

  get(id: string): Backend | undefined {
    return this.backends.get(id);
  }

  getAll(): Backend[] {
    return [...this.backends.values()];
  }

  getHealthy(): Backend[] {
    if (this.healthyCache) return this.healthyCache;
    this.healthyCache = this.getAll().filter((b) => b.healthy);
    return this.healthyCache;
  }

  setHealth(id: string, healthy: boolean): boolean {
    const backend = this.backends.get(id);
    if (!backend || backend.healthy === healthy) return false;

    backend.healthy = healthy;
    if (healthy) {
      backend.consecutiveFailures = 0;
      backend.lastError = null;
    }
    this.healthyCache = null;
    this.emit({ type: 'health', backendId: id, healthy });
    return true;
  }

  setWeight(id: string, weight: number): boolean {
    const backend = this.backends.get(id);
    if (!backend || !Number.isFinite(weight) || weight <= 0 || backend.weight === weight) {
      return false;
    }
    backend.weight = weight;
    this.emit({ type: 'weight', backendId: id, weight });
    return true;
  }

  incConn(id: string): void {
    const backend = this.backends.get(id);
    if (backend) backend.activeConnections++;
  }

  decConn(id: string): void {
    const backend = this.backends.get(id);
    if (backend) backend.activeConnections = Math.max(0, backend.activeConnections - 1);
  }

  markRequest(id: string): void {
    const backend = this.backends.get(id);
    if (backend) backend.requests++;
  }

  markError(id: string): void {
    const backend = this.backends.get(id);
    if (backend) backend.errors++;
  }

  onEvent(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private emit(event: RegistryEvent): void {
    for (const fn of [...this.listeners]) fn(event);
  }
}
