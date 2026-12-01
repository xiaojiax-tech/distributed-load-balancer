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

  /** 待写入的本地变更，用于把同一轮的多条事件合并成一次 pipeline。 */
  private pending: RegistryEvent[] = [];
  private flushScheduled = false;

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
      this.queue(event);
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

  private queue(event: RegistryEvent): void {
    this.pending.push(event);
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    // 让同一轮健康检查产生的多条事件落在同一个 tick，合并写入。
    setImmediate(() => void this.flush().catch(() => undefined));
  }

  private async flush(): Promise<void> {
    this.flushScheduled = false;
    const events = this.pending;
    this.pending = [];
    if (events.length === 0) return;

    // 同一后端在批内多次变化时只保留最后一次。
    const deduped = new Map<string, RegistryEvent>();
    for (const event of events) {
      const id = event.type === 'added' ? event.backend.id : event.backendId;
      deduped.set(`${event.type}:${id}`, event);
    }

    const storePipeline = this.store.pipeline();
    for (const event of deduped.values()) {
      switch (event.type) {
        case 'health':
          storePipeline.hset(
            KEY_HEALTH,
            event.backendId,
            JSON.stringify({ healthy: event.healthy }),
          );
          break;
        case 'added':
          storePipeline.hset(KEY_BACKENDS, event.backend.id, JSON.stringify(event.backend));
          break;
        case 'removed':
          storePipeline.hdel(KEY_BACKENDS, event.backendId);
          storePipeline.hdel(KEY_HEALTH, event.backendId);
          break;
        case 'weight': {
          const backend = this.registry.get(event.backendId);
          if (backend) {
            storePipeline.hset(
              KEY_BACKENDS,
              backend.id,
              JSON.stringify({ id: backend.id, url: backend.url, weight: backend.weight }),
            );
          }
          break;
        }
      }
    }
    await storePipeline.exec();

    const pubPipeline = this.pub.pipeline();
    for (const event of deduped.values()) {
      pubPipeline.publish(CHANNEL, JSON.stringify(event));
    }
    await pubPipeline.exec();
  }

  async close(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = null;
    await this.flush().catch(() => undefined);
    await Promise.allSettled([this.pub.quit(), this.sub.quit(), this.store.quit()]);
  }

  private logError(err: Error): void {
    const now = Date.now();
    if (now - this.lastErrorLog < 5000) return;
    this.lastErrorLog = now;
    console.error(`[redis] ${err.message}`);
  }
}
