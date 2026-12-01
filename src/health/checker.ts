import type { Backend } from '../types/index.js';
import type { Registry } from '../registry/registry.js';

export interface HealthOpts {
  intervalMs: number;
  timeoutMs: number;
  failureThreshold: number;
  successThreshold: number;
  path: string;
  /** 每个后端探测前随机等待 0~jitterMs，避免一轮内同时打出去。 */
  jitterMs: number;
}

/**
 * 主动健康检查：连续失败 N 次摘除，连续成功 M 次恢复。
 * 用 setTimeout 链而不是 setInterval，探测变慢时不会叠加。
 */
export class HealthChecker {
  private timer: NodeJS.Timeout | undefined;
  private stopped = true;

  constructor(
    private readonly registry: Registry,
    private readonly opts: HealthOpts,
  ) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.tick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;

    const startedAt = Date.now();
    await this.checkAll();
    if (this.stopped) return;

    const elapsed = Date.now() - startedAt;
    this.timer = setTimeout(() => void this.tick(), Math.max(0, this.opts.intervalMs - elapsed));
  }

  private async checkAll(): Promise<void> {
    const backends = this.registry.getAll();
    await Promise.all(
      backends.map(async (backend) => {
        // 每轮、每台都重新随机：既打散同一轮内的并发，也避免多实例长期同步。
        if (this.opts.jitterMs > 0) {
          await delay(Math.random() * this.opts.jitterMs);
          if (this.stopped) return;
        }
        await this.checkOne(backend);
      }),
    );
  }

  private async checkOne(backend: Backend): Promise<void> {
    const url = `${backend.url}${this.opts.path}`;

    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(this.opts.timeoutMs),
        headers: { 'user-agent': 'lb-health-checker' },
      });
      // 把响应体读掉，避免 keep-alive 连接被挂住。
      await res.arrayBuffer().catch(() => undefined);

      if (res.ok) {
        this.markSuccess(backend);
      } else {
        this.markFailure(backend, `HTTP ${res.status}`);
      }
    } catch (err) {
      this.markFailure(backend, err instanceof Error ? err.message : String(err));
    } finally {
      backend.lastCheckedAt = Date.now();
    }
  }

  private markSuccess(backend: Backend): void {
    backend.consecutiveFailures = 0;
    backend.consecutiveSuccesses++;
    backend.lastError = null;

    if (!backend.healthy && backend.consecutiveSuccesses >= this.opts.successThreshold) {
      this.registry.setHealth(backend.id, true);
    }
  }

  private markFailure(backend: Backend, reason: string): void {
    backend.consecutiveSuccesses = 0;
    backend.consecutiveFailures++;
    backend.lastError = reason;

    if (backend.healthy && backend.consecutiveFailures >= this.opts.failureThreshold) {
      this.registry.setHealth(backend.id, false);
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
