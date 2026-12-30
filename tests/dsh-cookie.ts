/**
 * Synthetic DSH browser-session cookies for loopback tests.
 *
 * Mirrors the cookie contract verified from the upstream
 * `@deepseek-ai/dsh-host-authentication-token` sources (inspected releases
 * 0.2.3-alpha.4, 0.3.0-rc.3 and 0.4.0-rc.2): the cookie name is
 * `dsh-auth-<base64url(sha256(host:port))>` and the value is
 * `v1.<base64url(payload)>.<base64url(hmac)>`. The signature is synthetic: the
 * app cannot and does not verify DSH's private signing secret, while the mocked
 * server still checks that the exact signed-shaped cookie is sent back.
 */
import { createHash, createHmac } from 'node:crypto';

export interface DshCookieOptions {
  issuedAt?: number;
  expiresAt?: number;
  /** Override only the name binding (for negative authority/cookie tests). */
  nameAuthority?: string;
  /** Override only the signed payload authority (for negative tests). */
  payloadAuthority?: string;
  /** Override the cookie attributes; the default is the strict DSH set. */
  attributes?: string;
  version?: number;
  secret?: string;
}

export interface DshTestCookie {
  name: string;
  value: string;
  pair: string;
  setCookie: string;
  authority: string;
  payload: { version: number; authority: string; issuedAt: number; expiresAt: number };
}

export function authorityFor(origin: string): string {
  return new URL(origin).host;
}

export function dshCookieName(authority: string): string {
  return `dsh-auth-${createHash('sha256').update(authority).digest('base64url')}`;
}

export function dshSessionCookie(origin: string, options: DshCookieOptions = {}): DshTestCookie {
  const authority = authorityFor(origin);
  const issuedAt = options.issuedAt ?? Date.now();
  const expiresAt = options.expiresAt ?? issuedAt + 30 * 24 * 60 * 60 * 1000;
  const version = options.version ?? 1;
  const payload = {
    version,
    authority: options.payloadAuthority ?? authority,
    issuedAt,
    expiresAt,
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', options.secret ?? 'synthetic-dsh-signing-secret')
    .update(body)
    .digest('base64url');
  const value = `v${version}.${body}.${signature}`;
  const name = dshCookieName(options.nameAuthority ?? authority);
  const pair = `${name}=${value}`;
  const attributes =
    options.attributes ?? 'HttpOnly; Path=/; SameSite=Strict; Max-Age=2592000';
  return {
    name,
    value,
    pair,
    setCookie: `${pair}; ${attributes}`,
    authority,
    payload,
  };
}
