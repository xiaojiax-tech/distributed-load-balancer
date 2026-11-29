import Redis from 'ioredis';
import type { BackendConfig, RegistryEvent } from '../types/index.js';
import type { Registry } from './registry.js';

const CHANNEL = 'lb:events';
const KEY_BACKENDS = 'lb:backends';
const KEY_HEALTH = 'lb:health';

function createClient(url: string): Redis {
  return new Redis(url, {
    maxRetriesPerRequest: 5,
    connectTimeout: 3000,
    retryStrategy: (times) => Math.min(times * 200, 2000),
  });
}

/**
 * 多实例状态同步：后端列表 / 健康状态 / 权重。
 * 仅当配置了 REDIS_URL 时才实例化；否则 LB 以纯内存模式运行。
 */
export class RedisSync {
  private readonly pub: Redis;
  private readonly sub: Redis;
  private readonly store: Redis;
  private applyingRemote = false;
  private lastErrorLog = 0;
  private unsubscribe: (() => void) | null = null;

  constructor(
    url: string,
    private readonly registry: Registry,
  ) {
    this.pub = createClient(url);
    this.sub = createClient(url);
    this.store = createClient(url);

    for (const client of [this.pub, this.sub, this.store]) {
      client.on('error', (err: Error) => this.logError(err));
    }
  }

  async init(): Promise<void> {
    const storedBackends = await this.store.hgetall(KEY_BACKENDS);
    const storedHealth = await this.store.hgetall(KEY_HEALTH);

    if (Object.keys(storedBackends).length === 0) {
      // 首次启动：把当前配置写入 Redis，作为其他实例的初始视图。
      const pipeline = this.store.pipeline();
      for (const backend of this.registry.getAll()) {
        pipeline.hset(
          KEY_BACKENDS,
          backend.id,
          JSON.stringify({ id: backend.id, url: backend.url, weight: backend.weight }),
        );
        pipeline.hset(KEY_HEALTH, backend.id, JSON.stringify({ healthy: backend.healthy }));
      }
      await pipeline.exec();
    } else {
      for (const json of Object.values(storedBackends)) {
        try {
          this.registry.upsert(JSON.parse(json) as BackendConfig);
        } catch {
          /* 跳过脏数据 */
        }
      }
      for (const [id, json] of Object.entries(storedHealth)) {
        try {
          const { healthy } = JSON.parse(json) as { healthy: boolean };
          const backend = this.registry.get(id);
          if (backend) backend.healthy = healthy;
        } catch {
          /* 跳过脏数据 */
        }
      }
    }

    await this.sub.subscribe(CHANNEL);
    this.sub.on('message', (_channel: string, message: string) => {
      try {
        this.handleRemote(JSON.parse(message) as RegistryEvent);
      } catch {
        /* 忽略非法消息 */
      }
    });

    this.unsubscribe = this.registry.onEvent((event) => {
      if (this.applyingRemote) return;
      void this.publish(event).catch(() => undefined);
    });
  }

  private handleRemote(event: RegistryEvent): void {
    // 防止“收到远端事件 → 本地 emit → 又发布出去”的广播风暴。
    this.applyingRemote = true;
    try {
      switch (event.type) {
        case 'health': {
          const backend = this.registry.get(event.backendId);
          if (backend) backend.healthy = event.healthy;
          break;
        }
        case 'added':
          this.registry.upsert(event.backend);
          break;
        case 'removed':
          this.registry.remove(event.backendId);
          break;
        case 'weight':
          this.registry.setWeight(event.backendId, event.weight);
          break;
      }
    } finally {
      this.applyingRemote = false;
    }
  }

  private async publish(event: RegistryEvent): Promise<void> {
    switch (event.type) {
      case 'health':
        await this.store.hset(KEY_HEALTH, event.backendId, JSON.stringify({ healthy: event.healthy }));
        break;
      case 'added':
        await this.store.hset(KEY_BACKENDS, event.backend.id, JSON.stringify(event.backend));
        break;
      case 'removed':
        await this.store.hdel(KEY_BACKENDS, event.backendId);
        await this.store.hdel(KEY_HEALTH, event.backendId);
        break;
      case 'weight': {
        const backend = this.registry.get(event.backendId);
        if (backend) {
          await this.store.hset(
            KEY_BACKENDS,
            backend.id,
            JSON.stringify({ id: backend.id, url: backend.url, weight: backend.weight }),
          );
        }
        break;
      }
    }
    await this.pub.publish(CHANNEL, JSON.stringify(event));
  }

  async close(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = null;
    await Promise.allSettled([this.pub.quit(), this.sub.quit(), this.store.quit()]);
  }

  private logError(err: Error): void {
    const now = Date.now();
    if (now - this.lastErrorLog < 5000) return;
    this.lastErrorLog = now;
    console.error(`[redis] ${err.message}`);
  }
}
