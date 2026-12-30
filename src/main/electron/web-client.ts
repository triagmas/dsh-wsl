/** WebUI client bound to the isolated Electron session partition. */
import { createHash } from 'node:crypto';
import type { WebClient } from '../core/supervisor.js';
import type { Logger } from '../core/logger.js';
import {
  MAX_BOOTSTRAP_REDIRECTS,
  parseBootstrapTokenUrl,
  parseLoopbackOrigin,
  resolveBootstrapRedirect,
} from '../backend/urls.js';

export type CookieSameSite = 'unspecified' | 'no_restriction' | 'lax' | 'strict';

export interface SessionCookieDetails {
  url: string;
  name: string;
  value: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: CookieSameSite;
  expirationDate?: number;
  domain?: string;
}

export interface SessionCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: CookieSameSite;
  session?: boolean;
  hostOnly?: boolean;
  expirationDate?: number;
}

export interface SessionCookieStore {
  get(filter: { url: string; name?: string }): Promise<SessionCookie[]> | SessionCookie[];
  set(details: SessionCookieDetails): Promise<void> | void;
  remove(url: string, name: string): Promise<void> | void;
}

export interface SessionLike {
  fetch(input: string, init?: Record<string, unknown>): Promise<{ status: number }>;
  cookies?: SessionCookieStore;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const DSH_COOKIE_PREFIX = 'dsh-auth-';
const DSH_COOKIE_VERSION = 'v1';
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/**
 * The documented DSH browser-session cookie is bound to the exact HTTP
 * authority (`host:port`): its name is the prefix plus the unpadded base64url
 * SHA-256 digest of that authority, and its value is a signed v1 payload.
 * Verified against @deepseek-ai/dsh-host-authentication-token 0.2.3-alpha.4,
 * 0.3.0-rc.3 and 0.4.0-rc.2 (the documented 0.2.x train uses the same protocol).
 */
function dshSessionCookieName(authority: string): string {
  return `${DSH_COOKIE_PREFIX}${createHash('sha256').update(authority).digest('base64url')}`;
}

function decodeBase64Url(value: string): Buffer | null {
  if (!BASE64URL.test(value) || value.length % 4 === 1) return null;
  const padding = '='.repeat((4 - (value.length % 4)) % 4);
  const decoded = Buffer.from(value.replaceAll('-', '+').replaceAll('_', '/') + padding, 'base64');
  return decoded.toString('base64url') === value ? decoded : null;
}

/**
 * Validate the signed-shaped DSH browser cookie without the server's private
 * signing secret: the payload must be the v1 login payload bound to this exact
 * authority and still current. The actual signature is confirmed only by the
 * isolated session health request; a public 200 is never accepted by itself.
 */
function isDshSessionCookieValue(value: string, authority: string, nowMs: number): boolean {
  const parts = value.split('.');
  if (parts.length !== 3) return false;
  const [version, body, encodedSignature] = parts;
  if (
    version !== DSH_COOKIE_VERSION ||
    body === undefined ||
    encodedSignature === undefined ||
    body === '' ||
    encodedSignature === ''
  ) {
    return false;
  }
  const bodyBytes = decodeBase64Url(body);
  const signature = decodeBase64Url(encodedSignature);
  if (bodyBytes === null || signature === null || signature.length !== 32) return false;
  let decoded: unknown;
  try {
    decoded = JSON.parse(bodyBytes.toString('utf8'));
  } catch {
    return false;
  }
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) return false;
  const payload = decoded as Record<string, unknown>;
  if (payload.version !== 1 || payload.authority !== authority) return false;
  if (typeof payload.issuedAt !== 'number' || !Number.isSafeInteger(payload.issuedAt)) return false;
  if (typeof payload.expiresAt !== 'number' || !Number.isSafeInteger(payload.expiresAt)) return false;
  return payload.issuedAt <= nowMs && payload.expiresAt > nowMs && payload.expiresAt > payload.issuedAt;
}

interface StoredCookie {
  name: string;
  value: string;
  pair: string;
  path: '/';
  httpOnly: true;
  sameSite: 'strict';
  /** Epoch seconds for Electron `cookies.set`, absent for a session cookie. */
  expirationDate?: number;
}

type CookieParseResult =
  | { ok: true; cookies: StoredCookie[] }
  | { ok: false; reason: string };

interface CookieSnapshot {
  name: string;
  previous: SessionCookie[];
}

interface StagedCookies {
  rollback(): Promise<void>;
}

function parseCookie(
  raw: string,
  origin: string,
  nowMs: number,
): { ok: true; cookie: StoredCookie } | { ok: false; reason: string } {
  const parts = raw.split(';');
  const head = (parts[0] ?? '').trim();
  const separator = head.indexOf('=');
  if (separator <= 0) return { ok: false, reason: 'malformed-cookie' };
  const name = head.slice(0, separator).trim();
  const value = head.slice(separator + 1).trim();
  if (!COOKIE_NAME.test(name) || value === '' || value.length > 4096) {
    return { ok: false, reason: 'malformed-cookie' };
  }
  if (/[\u0000-\u001F\u007F;]/.test(value)) return { ok: false, reason: 'malformed-cookie' };
  const authority = new URL(origin).host;
  if (name !== dshSessionCookieName(authority)) {
    return { ok: false, reason: 'unexpected-cookie-name' };
  }

  let httpOnly = false;
  let sameSite: 'strict' | null = null;
  let path: string | null = null;
  let maxAge: number | null = null;
  let expiresMs: number | null = null;

  for (const rawAttribute of parts.slice(1)) {
    const attribute = rawAttribute.trim();
    if (attribute === '') return { ok: false, reason: 'malformed-cookie-attribute' };
    const separatorIndex = attribute.indexOf('=');
    const key = (separatorIndex < 0 ? attribute : attribute.slice(0, separatorIndex)).trim().toLowerCase();
    const attributeValue = separatorIndex < 0 ? '' : attribute.slice(separatorIndex + 1).trim();
    switch (key) {
      case 'httponly':
        if (separatorIndex >= 0) return { ok: false, reason: 'malformed-cookie-attribute' };
        httpOnly = true;
        break;
      case 'samesite':
        if (attributeValue.toLowerCase() !== 'strict') {
          return { ok: false, reason: 'invalid-cookie-samesite' };
        }
        sameSite = 'strict';
        break;
      case 'path':
        if (attributeValue !== '/') return { ok: false, reason: 'invalid-cookie-path' };
        path = '/';
        break;
      case 'max-age': {
        if (!/^-?\d+$/.test(attributeValue)) return { ok: false, reason: 'invalid-cookie-lifetime' };
        const parsed = Number.parseInt(attributeValue, 10);
        if (!Number.isSafeInteger(parsed)) return { ok: false, reason: 'invalid-cookie-lifetime' };
        maxAge = parsed;
        break;
      }
      case 'expires': {
        const parsed = Date.parse(attributeValue);
        if (!Number.isFinite(parsed)) return { ok: false, reason: 'invalid-cookie-lifetime' };
        expiresMs = parsed;
        break;
      }
      case 'domain':
      case 'secure':
      case 'partitioned':
        // The exchange requires a host-only loopback cookie: a Domain
        // attribute, Secure (impossible over plain loopback HTTP) or a
        // partitioned cookie is a different scope than the intended session.
        return { ok: false, reason: 'invalid-cookie-scope' };
      default:
        // Fail closed on attributes whose scope or lifetime semantics we do
        // not understand.
        return { ok: false, reason: 'unsupported-cookie-attribute' };
    }
  }

  if (!httpOnly) return { ok: false, reason: 'missing-cookie-httponly' };
  if (sameSite !== 'strict') return { ok: false, reason: 'missing-cookie-samesite' };
  // The token URL is always the loopback root; an absent Path defaults to `/`
  // for that path, while any explicit non-root Path targets a different scope.
  const effectivePath = path ?? '/';
  if (effectivePath !== '/') return { ok: false, reason: 'invalid-cookie-path' };

  let expirationDate: number | undefined;
  const nowSeconds = Math.floor(nowMs / 1000);
  if (maxAge !== null) {
    // Max-Age takes precedence over Expires (RFC 6265).
    if (maxAge <= 0) return { ok: false, reason: 'expired-cookie' };
    const expiration = nowSeconds + maxAge;
    if (!Number.isSafeInteger(expiration) || expiration <= nowSeconds) {
      return { ok: false, reason: 'invalid-cookie-lifetime' };
    }
    expirationDate = expiration;
  } else if (expiresMs !== null) {
    if (expiresMs <= nowMs) return { ok: false, reason: 'expired-cookie' };
    expirationDate = Math.floor(expiresMs / 1000);
    if (expirationDate <= nowSeconds) return { ok: false, reason: 'expired-cookie' };
  }
  if (maxAge === null && expiresMs === null) {
    return { ok: false, reason: 'missing-cookie-lifetime' };
  }
  if (!isDshSessionCookieValue(value, authority, nowMs)) {
    return { ok: false, reason: 'invalid-cookie-value' };
  }

  return {
    ok: true,
    cookie: {
      name,
      value,
      pair: `${name}=${value}`,
      path: '/',
      httpOnly: true,
      sameSite: 'strict',
      ...(expirationDate === undefined ? {} : { expirationDate }),
    },
  };
}

function parseSetCookieHeaders(
  response: Response,
  origin: string,
  nowMs = Date.now(),
): CookieParseResult {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const rawHeaders =
    typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : (() => {
          const single = headers.get('set-cookie');
          return single === null ? [] : [single];
        })();
  if (rawHeaders.length === 0) return { ok: false, reason: 'missing-session-cookie' };
  // The verified upstream exchange sets exactly one session cookie. Accepting
  // extra cookies would persist unrelated state in the isolated partition.
  if (rawHeaders.length !== 1) return { ok: false, reason: 'unexpected-additional-cookie' };
  const parsed = parseCookie(rawHeaders[0] as string, origin, nowMs);
  if (!parsed.ok) return parsed;
  return { ok: true, cookies: [parsed.cookie] };
}

function restoreDetails(cookie: SessionCookie, rootUrl: string): SessionCookieDetails {
  const details: SessionCookieDetails = {
    url: rootUrl,
    name: cookie.name,
    value: cookie.value,
    path: cookie.path ?? '/',
    httpOnly: cookie.httpOnly === true,
  };
  if (cookie.secure === true) details.secure = true;
  if (
    cookie.sameSite === 'unspecified' ||
    cookie.sameSite === 'no_restriction' ||
    cookie.sameSite === 'lax' ||
    cookie.sameSite === 'strict'
  ) {
    details.sameSite = cookie.sameSite;
  }
  if (cookie.hostOnly === false && cookie.domain !== undefined) details.domain = cookie.domain;
  if (typeof cookie.expirationDate === 'number' && cookie.session !== true) {
    details.expirationDate = cookie.expirationDate;
  }
  return details;
}

async function rollbackCookies(
  cookieApi: SessionCookieStore,
  rootUrl: string,
  snapshots: CookieSnapshot[],
  log: Logger,
): Promise<void> {
  let complete = true;
  for (const snapshot of snapshots) {
    try {
      await cookieApi.remove(rootUrl, snapshot.name);
    } catch {
      complete = false;
    }
    for (const previous of snapshot.previous) {
      try {
        await cookieApi.set(restoreDetails(previous, rootUrl));
      } catch {
        complete = false;
      }
    }
  }
  if (!complete) log.warn('startup token exchange failed: previous session cookie state could not be fully restored');
}

/**
 * Snapshot the previous cookie state for every name the exchange will touch,
 * then apply the validated session cookies. Nothing is written when the
 * snapshot itself fails, and a partial store failure rolls back every name
 * that was attempted.
 */
async function stageCookies(
  session: SessionLike,
  origin: string,
  cookies: StoredCookie[],
  log: Logger,
): Promise<StagedCookies | null> {
  const cookieApi = session.cookies;
  if (
    cookieApi === undefined ||
    typeof cookieApi.get !== 'function' ||
    typeof cookieApi.set !== 'function' ||
    typeof cookieApi.remove !== 'function'
  ) {
    log.warn('startup token exchange failed: session cookie store unavailable');
    return null;
  }
  const rootUrl = `${origin}/`;
  const snapshots: CookieSnapshot[] = [];
  try {
    for (const cookie of cookies) {
      const previous = await cookieApi.get({ url: rootUrl, name: cookie.name });
      if (!Array.isArray(previous)) throw new Error('cookie snapshot unavailable');
      snapshots.push({ name: cookie.name, previous });
    }
  } catch {
    log.warn('startup token exchange failed: session cookie store could not be read');
    return null;
  }

  const attempted: CookieSnapshot[] = [];
  try {
    for (const cookie of cookies) {
      const snapshot = snapshots.find((entry) => entry.name === cookie.name);
      if (snapshot !== undefined) attempted.push(snapshot);
      await cookieApi.set({
        url: rootUrl,
        name: cookie.name,
        value: cookie.value,
        path: '/',
        httpOnly: true,
        sameSite: 'strict',
        ...(cookie.expirationDate === undefined ? {} : { expirationDate: cookie.expirationDate }),
      });
    }
  } catch {
    log.warn('startup token exchange failed: session cookie store rejected');
    await rollbackCookies(cookieApi, rootUrl, attempted, log);
    return null;
  }

  return {
    async rollback() {
      await rollbackCookies(cookieApi, rootUrl, attempted, log);
    },
  };
}

async function healthForSession(session: SessionLike, origin: string): Promise<number> {
  if (parseLoopbackOrigin(origin) === null) return 0;
  try {
    const response = await session.fetch(`${origin}/`, {
      method: 'GET',
      redirect: 'manual',
      cache: 'no-store',
      credentials: 'include',
    });
    return response.status;
  } catch {
    return 0;
  }
}

/**
 * `bootstrapToken` performs the documented token exchange in a narrow, bounded
 * way: validate the exact loopback token URL, accept only clean same-origin
 * root redirects, validate the cookie scope/lifetime/attributes, follow the
 * redirect without mutating the session, then stage the signed session cookie
 * with a rollback snapshot and only after health succeeds keep it. It never
 * follows an arbitrary Location and never logs the token, cookie or URL.
 */
export function createWebClient(getSession: () => SessionLike, log: Logger): WebClient {
  return {
    async bootstrapToken(tokenUrl) {
      try {
        const parsed = parseBootstrapTokenUrl(tokenUrl);
        if (!parsed.ok) {
          log.warn(`startup token exchange refused (${parsed.error})`);
          return 0;
        }
        const session = getSession();
        const rootUrl = `${parsed.origin}/`;
        let requestUrl = parsed.tokenUrl;
        let cookieHeader = '';
        let redirects = 0;
        let pendingCookies: StoredCookie[] | null = null;
        const seen = new Set<string>();

        for (;;) {
          const init: RequestInit = { method: 'GET', redirect: 'manual', cache: 'no-store' };
          if (cookieHeader !== '') init.headers = { cookie: cookieHeader };
          const response = await fetch(requestUrl, init);

          if (REDIRECT_STATUSES.has(response.status)) {
            if (redirects >= MAX_BOOTSTRAP_REDIRECTS) {
              log.warn('startup token exchange refused (too many redirects)');
              return 0;
            }
            const resolved = resolveBootstrapRedirect(response.headers.get('location'), parsed.origin);
            if (!resolved.ok) {
              log.warn(`startup token exchange refused (${resolved.reason})`);
              return 0;
            }
            if (redirects === 0) {
              const cookieResult = parseSetCookieHeaders(response, parsed.origin);
              if (!cookieResult.ok) {
                log.warn(`startup token exchange refused (${cookieResult.reason})`);
                return 0;
              }
              pendingCookies = cookieResult.cookies;
              cookieHeader = pendingCookies.map((cookie) => cookie.pair).join('; ');
            }
            if (seen.has(resolved.url)) {
              log.warn('startup token exchange refused (redirect loop)');
              return 0;
            }
            seen.add(resolved.url);
            redirects += 1;
            requestUrl = resolved.url;
            continue;
          }

          if (
            response.status !== 200 ||
            requestUrl !== rootUrl ||
            redirects === 0 ||
            pendingCookies === null
          ) {
            log.warn(`startup token exchange rejected (status=${response.status})`);
            return 0;
          }
          const staged = await stageCookies(session, parsed.origin, pendingCookies, log);
          if (staged === null) return 0;
          const healthStatus = await healthForSession(session, parsed.origin);
          if (healthStatus !== 200) {
            await staged.rollback();
            log.warn(`startup token exchange session not ready (status=${healthStatus})`);
            return healthStatus;
          }
          log.info(`startup token exchange status=200 redirects=${redirects}`);
          return 200;
        }
      } catch (error) {
        log.error(`startup token exchange failed: ${error instanceof Error ? error.name : 'error'}`);
        return 0;
      }
    },

    async health(origin) {
      return await healthForSession(getSession(), origin);
    },
  };
}
