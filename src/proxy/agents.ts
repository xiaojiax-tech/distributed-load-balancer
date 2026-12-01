import http from 'node:http';
import https from 'node:https';

export interface ProxyAgents {
  /** 按目标协议选择 agent（http / https）。 */
  for(targetUrl: string): http.Agent | https.Agent;
  destroy(): void;
}

/**
 * 复用后端连接。
 *
 * http-proxy 内部是 `outgoing.agent = options.agent || false`，
 * agent 为 false 时每个请求都会新建 TCP 连接并带上 `Connection: close`，
 * 高并发下连接建立与 TIME_WAIT 会直接吃掉吞吐。这里显式传入 keep-alive agent。
 */
export function createProxyAgents(maxSockets: number): ProxyAgents {
  const options = {
    keepAlive: true,
    keepAliveMsecs: 1000,
    maxSockets,
    maxFreeSockets: Math.min(64, maxSockets),
    timeout: 30_000,
  };

  const httpAgent = new http.Agent(options);
  const httpsAgent = new https.Agent(options);

  return {
    for: (targetUrl: string) => (targetUrl.startsWith('https:') ? httpsAgent : httpAgent),
    destroy: () => {
      httpAgent.destroy();
      httpsAgent.destroy();
    },
  };
}
