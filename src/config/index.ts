import 'dotenv/config';
import { z } from 'zod';
import type { BackendConfig } from '../types/index.js';

const DEFAULT_BACKENDS =
  'http://localhost:3101#3,http://localhost:3102,http://localhost:3103';

const schema = z.object({
  LB_ID: z.string().min(1).default('lb-1'),
  LB_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  ADMIN_PORT: z.coerce.number().int().min(1).max(65535).default(8081),
  ALGORITHM: z.enum(['round-robin', 'least-connections', 'weighted']).default('round-robin'),
  STICKY: z.string().default('false'),
  SESSION_SECRET: z.string().min(1).default('dev-secret-change-me'),
  STICKY_TTL_MS: z.coerce.number().int().positive().default(600_000),
  REDIS_URL: z.string().optional(),
  BACKENDS: z.string().default(DEFAULT_BACKENDS),
  HEALTH_PATH: z.string().startsWith('/').default('/health'),
  HEALTH_INTERVAL_MS: z.coerce.number().int().positive().default(2000),
  HEALTH_TIMEOUT_MS: z.coerce.number().int().positive().default(1000),
  HEALTH_FAILURE_THRESHOLD: z.coerce.number().int().min(1).default(3),
  HEALTH_SUCCESS_THRESHOLD: z.coerce.number().int().min(1).default(2),
  HEALTH_JITTER_MS: z.coerce.number().int().min(0).max(5000).default(200),
  PROXY_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  PROXY_MAX_SOCKETS: z.coerce.number().int().positive().max(10_000).default(256),
  MAX_RETRIES: z.coerce.number().int().min(0).max(3).default(1),
  REQUEST_LOG_SIZE: z.coerce.number().int().min(0).max(1000).default(100),
});

const env = schema.parse(process.env);

export interface Config {
  LB_ID: string;
  LB_PORT: number;
  ADMIN_PORT: number;
  ALGORITHM: 'round-robin' | 'least-connections' | 'weighted';
  STICKY: boolean;
  SESSION_SECRET: string;
  STICKY_TTL_MS: number;
  REDIS_URL: string | undefined;
  BACKENDS: string;
  HEALTH_PATH: string;
  HEALTH_INTERVAL_MS: number;
  HEALTH_TIMEOUT_MS: number;
  HEALTH_FAILURE_THRESHOLD: number;
  HEALTH_SUCCESS_THRESHOLD: number;
  HEALTH_JITTER_MS: number;
  PROXY_TIMEOUT_MS: number;
  PROXY_MAX_SOCKETS: number;
  MAX_RETRIES: number;
  REQUEST_LOG_SIZE: number;
}

function parseBool(value: string): boolean {
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

export const config: Config = {
  LB_ID: env.LB_ID,
  LB_PORT: env.LB_PORT,
  ADMIN_PORT: env.ADMIN_PORT,
  ALGORITHM: env.ALGORITHM,
  STICKY: parseBool(env.STICKY),
  SESSION_SECRET: env.SESSION_SECRET,
  STICKY_TTL_MS: env.STICKY_TTL_MS,
  REDIS_URL: env.REDIS_URL?.trim() ? env.REDIS_URL.trim() : undefined,
  BACKENDS: env.BACKENDS,
  HEALTH_PATH: env.HEALTH_PATH,
  HEALTH_INTERVAL_MS: env.HEALTH_INTERVAL_MS,
  HEALTH_TIMEOUT_MS: env.HEALTH_TIMEOUT_MS,
  HEALTH_FAILURE_THRESHOLD: env.HEALTH_FAILURE_THRESHOLD,
  HEALTH_SUCCESS_THRESHOLD: env.HEALTH_SUCCESS_THRESHOLD,
  HEALTH_JITTER_MS: env.HEALTH_JITTER_MS,
  PROXY_TIMEOUT_MS: env.PROXY_TIMEOUT_MS,
  PROXY_MAX_SOCKETS: env.PROXY_MAX_SOCKETS,
  MAX_RETRIES: env.MAX_RETRIES,
  REQUEST_LOG_SIZE: env.REQUEST_LOG_SIZE,
};

/**
 * 解析 BACKENDS：`http://host:port[#weight]`，逗号分隔。
 * 返回的 id 由 hostname:port 组成，保证多实例之间一致（会话粘性与 Redis 同步都依赖它）。
 */
export function parseBackends(raw: string = config.BACKENDS): BackendConfig[] {
  const result = new Map<string, BackendConfig>();

  for (const entry of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const [rawUrl, rawWeight] = entry.split('#');
    const url = rawUrl.trim().replace(/\/+$/, '');

    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`Invalid backend URL: "${entry}" (expected http://host:port[#weight])`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Unsupported backend protocol in "${entry}" (only http/https)`);
    }

    const defaultPort = parsed.protocol === 'https:' ? '443' : '80';
    const id = `${parsed.hostname}:${parsed.port || defaultPort}`;
    const weight = rawWeight === undefined ? 1 : Number(rawWeight.trim());

    if (!Number.isFinite(weight) || weight <= 0) {
      throw new Error(`Invalid weight in "${entry}" (expected a positive number after "#")`);
    }
    if (result.has(id)) {
      throw new Error(`Duplicate backend id "${id}" in BACKENDS`);
    }

    result.set(id, { id, url, weight });
  }

  if (result.size === 0) {
    throw new Error('BACKENDS is empty');
  }
  return [...result.values()];
}
