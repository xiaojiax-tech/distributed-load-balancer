import crypto from 'node:crypto';

export const SESSION_COOKIE = 'LB_SESSION';

/** 解析 Cookie 头，容忍 `; ` / `;` 混用以及非法转义。 */
export function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;

  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;

    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!key) continue;

    try {
      result[key] = decodeURIComponent(value);
    } catch {
      result[key] = value;
    }
  }
  return result;
}

/**
 * HMAC 签名的会话粘性 Cookie：`<backendId>.<hex signature>`。
 * backendId 里可能包含 `.`（例如 example.com:80），所以签名从最后一个 `.` 处切分。
 */
export class StickySession {
  constructor(private readonly secret: string) {}

  sign(backendId: string): string {
    return `${backendId}.${this.hmac(backendId)}`;
  }

  verify(cookie: string): string | null {
    const index = cookie.lastIndexOf('.');
    if (index <= 0) return null;

    const backendId = cookie.slice(0, index);
    const signature = cookie.slice(index + 1);
    const expected = this.hmac(backendId);

    if (signature.length !== expected.length) return null;
    try {
      if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
    } catch {
      return null;
    }
    return backendId;
  }

  private hmac(value: string): string {
    return crypto.createHmac('sha256', this.secret).update(value).digest('hex');
  }
}
