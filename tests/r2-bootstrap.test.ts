/**
 * R2 / P2-2: the startup token exchange must not follow arbitrary redirects.
 *
 * These tests run a local loopback HTTP server and a fake Electron-like session
 * with an in-memory cookie store. They use synthetic tokens only; no real DSH,
 * external network or browser profile is touched.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createWebClient } from '../src/main/electron/web-client.js';
import { Supervisor } from '../src/main/core/supervisor.js';
import type { Logger } from '../src/main/core/logger.js';
import { backendProbe, createHarness, lastStatus } from './helpers.js';
import { dshSessionCookie } from './dsh-cookie.js';
import { readFileSync } from 'node:fs';

const TOKEN = 'synthetic-token-0123456789abcdef';
const TOKEN_PATH = `/?token=${TOKEN}`;

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections?.();
        }),
    ),
  );
});

function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{
  server: Server;
  port: number;
  origin: string;
}> {
  return new Promise((resolve, reject) => {
    const server = createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('server did not bind a TCP port'));
        return;
      }
      resolve({ server, port: address.port, origin: `http://127.0.0.1:${address.port}` });
    });
  });
}

function logs(): { log: Logger; entries: string[] } {
  const entries: string[] = [];
  const record = (level: string) => (message: string) => entries.push(`${level} ${message}`);
  return {
    entries,
    log: {
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
      debug: record('debug'),
      path: () => '/tmp/r2-bootstrap.log',
      tail: () => '',
    },
  };
}

interface CookieSetDetails {
  url: string;
  name: string;
  value: string;
  path?: string;
  httpOnly?: boolean;
  sameSite?: string;
  expirationDate?: number;
}

interface StoredCookie {
  name: string;
  value: string;
  path: string;
  httpOnly: boolean;
  sameSite: string;
  session: boolean;
  hostOnly: boolean;
  expirationDate?: number;
}

class FakeSession {
  private readonly jar = new Map<string, StoredCookie>();
  readonly cookies = {
    get: async (filter: { url?: string; name?: string }): Promise<StoredCookie[]> =>
      [...this.jar.values()].filter((cookie) => filter.name === undefined || cookie.name === filter.name),
    set: async (details: CookieSetDetails): Promise<void> => {
      this.jar.set(details.name, {
        name: details.name,
        value: details.value,
        path: details.path ?? '/',
        httpOnly: details.httpOnly ?? false,
        sameSite: details.sameSite ?? 'unspecified',
        session: details.expirationDate === undefined,
        hostOnly: true,
        ...(details.expirationDate === undefined ? {} : { expirationDate: details.expirationDate }),
      });
    },
    remove: async (_url: string, name: string): Promise<void> => {
      this.jar.delete(name);
    },
  };
  readonly calls: Array<{ url: string; init?: Record<string, unknown> }> = [];

  value(name: string): string | undefined {
    return this.jar.get(name)?.value;
  }

  async fetch(url: string, init?: Record<string, unknown>): Promise<Response> {
    this.calls.push({ url, ...(init === undefined ? {} : { init }) });
    const headers = new Headers((init?.headers as HeadersInit | undefined) ?? {});
    if (this.jar.size > 0) {
      headers.set(
        'cookie',
        [...this.jar.values()].map((cookie) => `${cookie.name}=${cookie.value}`).join('; '),
      );
    }
    return await fetch(url, { ...(init as RequestInit | undefined), headers });
  }
}

function clientFor(session: FakeSession): { client: ReturnType<typeof createWebClient>; entries: string[] } {
  const { log, entries } = logs();
  // Extra surface (`cookies`) is what the hardened client uses; it is harmless
  // for the baseline implementation, which only sees `fetch`.
  return { client: createWebClient(() => session as never, log), entries };
}

async function closedPort(): Promise<number> {
  const { server, port } = await listen((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));
  servers.splice(servers.indexOf(server), 1);
  return port;
}

describe('R2 bootstrap token exchange', () => {
  it('accepts a clean same-origin redirect, stores the cookie and confirms health', async () => {
    const session = new FakeSession();
    let tokenHits = 0;
    let rootHitsWithCookie = 0;
    let cookie = {} as ReturnType<typeof dshSessionCookie>;
    const site = await listen((req, res) => {
      if (req.url === TOKEN_PATH) {
        tokenHits += 1;
        res.writeHead(303, {
          Location: './',
          'Set-Cookie': cookie.setCookie,
        });
        res.end();
        return;
      }
      if (req.url === '/') {
        if ((req.headers.cookie ?? '').includes(cookie.pair)) {
          rootHitsWithCookie += 1;
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<html>ok</html>');
          return;
        }
        res.writeHead(401);
        res.end('login required');
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    cookie = dshSessionCookie(site.origin);
    const { client, entries } = clientFor(session);

    const status = await client.bootstrapToken(`${site.origin}${TOKEN_PATH}`);

    expect(status).toBe(200);
    expect(tokenHits).toBe(1);
    // One authenticated root request in the exchange plus the health check.
    expect(rootHitsWithCookie).toBe(2);
    expect(session.value(cookie.name)).toBe(cookie.value);
    expect(session.calls.some((call) => call.url === `${site.origin}/`)).toBe(true);
    expect(entries.join('\n')).not.toContain(TOKEN);
    expect(entries.join('\n')).not.toContain(cookie.value);
  });

  it('never requests a foreign origin, port or scheme target from a redirect', async () => {
    const foreign = await listen((_req, res) => {
      res.writeHead(200);
      res.end('foreign');
    });
    let foreignHits = 0;
    foreign.server.on('request', () => {
      foreignHits += 1;
    });
    const site = await listen((req, res) => {
      res.writeHead(303, {
        Location: `${foreign.origin}/`,
        'Set-Cookie': dshSessionCookie(`http://${req.headers.host}`).setCookie,
      });
      res.end();
    });
    const { client, entries } = clientFor(new FakeSession());

    const status = await client.bootstrapToken(`${site.origin}${TOKEN_PATH}`);

    expect(status).not.toBe(200);
    expect(foreignHits).toBe(0);
    expect(entries.join('\n')).not.toContain(TOKEN);
  });

  it.each([
    ['missing Location', null],
    ['relative path away from root', '/login'],
    ['subpath', '/app'],
    ['token query kept', `/?token=${TOKEN}`],
    ['other query', '/?next=/app'],
    ['fragment', '/#session'],
    ['credentials', 'http://user:pw@127.0.0.1:3080/'],
    ['different host', 'http://localhost:3080/'],
  ])('rejects an invalid clean redirect: %s', async (_label, location) => {
    let hits = 0;
    const site = await listen((req, res) => {
      hits += 1;
      const headers: Record<string, string> = {
        'Set-Cookie': dshSessionCookie(`http://${req.headers.host}`).setCookie,
      };
      if (location !== null) headers.Location = location.replace('3080', String((res.socket?.localPort ?? 3080) as number));
      res.writeHead(303, headers);
      res.end();
    });
    const { client } = clientFor(new FakeSession());

    const status = await client.bootstrapToken(`${site.origin}${TOKEN_PATH}`);

    expect(status).not.toBe(200);
    // Only the token request was made; no unvalidated Location was fetched.
    expect(hits).toBe(1);
  });

  it('rejects a redirect to a different port without touching it', async () => {
    const foreign = await listen((_req, res) => {
      res.writeHead(200);
      res.end('foreign');
    });
    let foreignHits = 0;
    foreign.server.on('request', () => {
      foreignHits += 1;
    });
    const site = await listen((req, res) => {
      res.writeHead(303, {
        Location: `http://127.0.0.1:${foreign.port}/`,
        'Set-Cookie': dshSessionCookie(`http://${req.headers.host}`).setCookie,
      });
      res.end();
    });
    const { client } = clientFor(new FakeSession());

    expect(await client.bootstrapToken(`${site.origin}${TOKEN_PATH}`)).not.toBe(200);
    expect(foreignHits).toBe(0);
  });

  it('bounds redirects and rejects a redirect loop', async () => {
    let hits = 0;
    const site = await listen((req, res) => {
      hits += 1;
      res.writeHead(303, {
        Location: '/',
        'Set-Cookie': dshSessionCookie(`http://${req.headers.host}`).setCookie,
      });
      res.end();
    });
    const { client } = clientFor(new FakeSession());

    const status = await client.bootstrapToken(`${site.origin}${TOKEN_PATH}`);

    expect(status).not.toBe(200);
    expect(hits).toBeLessThanOrEqual(5);
  });

  it('rejects HTTP and network failures without treating them as authentication', async () => {
    const serverError = await listen((_req, res) => {
      res.writeHead(500);
      res.end('broken');
    });
    const { client } = clientFor(new FakeSession());
    expect(await client.bootstrapToken(`${serverError.origin}${TOKEN_PATH}`)).not.toBe(200);

    const port = await closedPort();
    expect(await client.bootstrapToken(`http://127.0.0.1:${port}${TOKEN_PATH}`)).not.toBe(200);
  });

  it('requires the documented redirect and cookie evidence, not just a 200', async () => {
    // The token URL answers 200 directly and the root is public: no documented
    // redirect/cookie exchange took place.
    const direct = await listen((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>ok</html>');
    });
    const first = clientFor(new FakeSession());
    expect(await first.client.bootstrapToken(`${direct.origin}${TOKEN_PATH}`)).not.toBe(200);

    // A clean redirect without any Set-Cookie is also missing auth evidence.
    const noCookie = await listen((req, res) => {
      if (req.url === TOKEN_PATH) {
        res.writeHead(303, { Location: '/' });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });
    const second = clientFor(new FakeSession());
    expect(await second.client.bootstrapToken(`${noCookie.origin}${TOKEN_PATH}`)).not.toBe(200);
  });

  it('rejects a non-loopback token URL before any request', async () => {
    const session = new FakeSession();
    const { client } = clientFor(session);
    for (const url of [
      'https://127.0.0.1:3080/?token=synthetic-token-0123456789abcdef',
      'http://localhost:3080/?token=synthetic-token-0123456789abcdef',
      'http://127.0.0.1:3080/path?token=synthetic-token-0123456789abcdef',
      'http://127.0.0.1:3080/?token=short',
    ]) {
      expect(await client.bootstrapToken(url)).not.toBe(200);
    }
    expect(session.calls).toHaveLength(0);
  });

  it('keeps external reauthorization working end to end over loopback', async () => {
    let cookie = {} as ReturnType<typeof dshSessionCookie>;
    const site = await listen((req, res) => {
      if (req.url === TOKEN_PATH) {
        res.writeHead(303, {
          Location: './',
          'Set-Cookie': cookie.setCookie,
        });
        res.end();
        return;
      }
      if (req.url === '/') {
        if (req.headers.cookie === cookie.pair) {
          res.writeHead(200);
          res.end('ok');
        } else {
          res.writeHead(401);
          res.end('login required');
        }
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    cookie = dshSessionCookie(site.origin);
    const port = site.port;
    const EXTERNAL_PID = 9191;
    const harness = createHarness({
      config: { port, maxRestartAttempts: 2 },
      portState: 'occupied',
      wsl: {
        portOwner: EXTERNAL_PID,
        probe: (pid) =>
          pid === EXTERNAL_PID
            ? backendProbe({
                port,
                state: 'S',
                cmdline: `/usr/bin/node /usr/local/bin/dsh web --host 127.0.0.1 --port ${port} --no-open`,
              })
            : null,
      },
    });
    const session = new FakeSession();
    const { log, entries } = logs();
    const supervisor = new Supervisor({
      ...harness.deps,
      web: createWebClient(() => session as never, log),
      log,
    });
    await expect(supervisor.start()).rejects.toMatchObject({ code: 'session-expired' });
    expect(supervisor.state).toBe('ERROR');

    await supervisor.authorizeExternal(`${site.origin}${TOKEN_PATH}`);

    expect(supervisor.state).toBe('READY');
    expect(lastStatus(harness.statuses).externalBackend).toBe(true);
    expect(harness.wsl.starts).toHaveLength(0);
    expect(harness.wsl.signals).toHaveLength(0);
    expect(entries.join('\n')).not.toContain(TOKEN);
    expect(readFileSync(new URL('../src/main/electron/web-client.ts', import.meta.url), 'utf8')).toContain(
      'redirect',
    );
  });
});
