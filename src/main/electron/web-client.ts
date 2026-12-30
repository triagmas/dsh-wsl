/** WebUI client bound to the isolated Electron session partition. */
import type { WebClient } from '../core/supervisor.js';
import type { Logger } from '../core/logger.js';
import {
  MAX_BOOTSTRAP_REDIRECTS,
  parseBootstrapTokenUrl,
  parseLoopbackOrigin,
  resolveBootstrapRedirect,
} from '../backend/urls.js';

export interface SessionCookieDetails {
  url: string;
  name: string;
  value: string;
  path?: string;
  httpOnly?: boolean;
}

export interface SessionLike {
  fetch(input: string, init?: Record<string, unknown>): Promise<{ status: number }>;
  cookies?: {
    set(details: SessionCookieDetails): Promise<void> | void;
  };
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

interface StoredCookie {
  name: string;
  value: string;
  pair: string;
}

function parseSetCookieHeaders(response: Response): StoredCookie[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const rawHeaders =
    typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : (() => {
          const single = headers.get('set-cookie');
          return single === null ? [] : [single];
        })();
  const cookies: StoredCookie[] = [];
  for (const raw of rawHeaders) {
    const head = raw.split(';', 1)[0] ?? '';
    const separator = head.indexOf('=');
    if (separator <= 0) continue;
    const name = head.slice(0, separator).trim();
    const value = head.slice(separator + 1).trim();
    if (!COOKIE_NAME.test(name) || value === '' || value.length > 4096) continue;
    if (/[\u0000-\u001F\u007F;]/.test(value)) continue;
    cookies.push({ name, value, pair: `${name}=${value}` });
  }
  return cookies;
}

async function storeCookies(
  session: SessionLike,
  origin: string,
  cookies: StoredCookie[],
  log: Logger,
): Promise<boolean> {
  const cookieApi = session.cookies;
  if (cookieApi === undefined) {
    log.warn('startup token exchange failed: session cookie store unavailable');
    return false;
  }
  try {
    for (const cookie of cookies) {
      await cookieApi.set({
        url: `${origin}/`,
        name: cookie.name,
        value: cookie.value,
        path: '/',
        httpOnly: true,
      });
    }
    return true;
  } catch {
    log.warn('startup token exchange failed: session cookie store rejected');
    return false;
  }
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
 * root redirects, store the signed session cookie in the app session, and only
 * then confirm the session health. It never follows an arbitrary Location and
 * never logs the token, cookie or URL.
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
        let exchangedCookie = false;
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
              const cookies = parseSetCookieHeaders(response);
              if (cookies.length === 0) {
                log.warn('startup token exchange refused (missing session cookie)');
                return 0;
              }
              if (!(await storeCookies(session, parsed.origin, cookies, log))) return 0;
              cookieHeader = cookies.map((cookie) => cookie.pair).join('; ');
              exchangedCookie = true;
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
            !exchangedCookie
          ) {
            log.warn(`startup token exchange rejected (status=${response.status})`);
            return 0;
          }
          break;
        }

        const healthStatus = await healthForSession(session, parsed.origin);
        if (healthStatus !== 200) {
          log.warn(`startup token exchange session not ready (status=${healthStatus})`);
          return healthStatus;
        }
        log.info(`startup token exchange status=200 redirects=${redirects}`);
        return 200;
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
