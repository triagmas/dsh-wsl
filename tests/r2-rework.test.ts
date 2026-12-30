/**
 * R2 REWORK #1: negative reproductions and regressions from independent review.
 *
 * Covers cookie lifetime/scope and rollback (P2-2), redaction before
 * truncation (P2-4), unsupported-filesystem refusal (P2-3) and explicit
 * microphone consent (P2-1). All fixtures are loopback mocks, disposable temp
 * homes and synthetic secrets; no real backend, audio, credentials or mounts.
 */
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { createWebClient } from '../src/main/electron/web-client.js';
import { BoundedTextTail } from '../src/main/wsl/output.js';
import { sanitizeOptional } from '../src/main/core/display.js';
import { createLogger } from '../src/main/core/logger.js';
import type { Logger } from '../src/main/core/logger.js';
import { createWslGateway } from '../src/main/wsl/gateway.js';
import { PREPARE_ISOLATION_SCRIPT, SCRIPT_ARGV0, START_WRAPPER_SCRIPT } from '../src/main/wsl/args.js';
import { decidePermission } from '../src/main/core/navigation.js';
import { dshSessionCookie } from './dsh-cookie.js';

const ORIGIN = 'http://127.0.0.1:3080';
const TOKEN = 'synthetic-token-0123456789abcdef';
const TOKEN_PATH = `/?token=${TOKEN}`;
const shellAvailable = process.platform !== 'win32' && existsSync('/bin/bash') && existsSync('/bin/sh');
const statPath = existsSync('/usr/bin/stat') ? '/usr/bin/stat' : '/bin/stat';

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
      path: () => '/tmp/r2-rework.log',
      tail: () => '',
    },
  };
}

interface SetDetails {
  url: string;
  name: string;
  value: string;
  path?: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
  expirationDate?: number;
  domain?: string;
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
  readonly jar = new Map<string, StoredCookie>();
  setCalls = 0;
  failSetOn: string | null = null;
  failSetAfterWrite = false;
  healthOverride: number | null = null;
  readonly calls: Array<{ url: string; init?: Record<string, unknown> }> = [];

  readonly cookies = {
    get: async (filter: { url?: string; name?: string }): Promise<StoredCookie[]> =>
      [...this.jar.values()].filter((cookie) => filter.name === undefined || cookie.name === filter.name),
    set: async (details: SetDetails): Promise<void> => {
      this.setCalls += 1;
      if (this.failSetOn === details.name && !this.failSetAfterWrite) {
        throw new Error('synthetic cookie store failure');
      }
      this.jar.set(details.name, {
        name: details.name,
        value: details.value,
        path: details.path ?? '/',
        httpOnly: details.httpOnly ?? false,
        sameSite: details.sameSite ?? 'unspecified',
        session: details.expirationDate === undefined,
        hostOnly: details.domain === undefined,
        ...(details.expirationDate === undefined ? {} : { expirationDate: details.expirationDate }),
      });
      if (this.failSetOn === details.name && this.failSetAfterWrite) {
        // Fail only this application: rollback's restore write must succeed.
        this.failSetOn = null;
        throw new Error('synthetic partial cookie store failure');
      }
    },
    remove: async (_url: string, name: string): Promise<void> => {
      this.jar.delete(name);
    },
  };

  seed(name: string, value: string): void {
    this.jar.set(name, {
      name,
      value,
      path: '/',
      httpOnly: true,
      sameSite: 'strict',
      session: true,
      hostOnly: true,
    });
  }

  async fetch(url: string, init?: Record<string, unknown>): Promise<Response> {
    this.calls.push({ url, ...(init === undefined ? {} : { init }) });
    if (this.healthOverride !== null) {
      return new Response('synthetic health failure', { status: this.healthOverride });
    }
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

function clientFor(session: FakeSession): ReturnType<typeof createWebClient> {
  return createWebClient(() => session as never, logs().log);
}

describe('R2 REWORK P2-2 bootstrap cookie semantics and rollback', () => {
  it('leaves the cookie jar untouched when the post-redirect session is rejected', async () => {
    const session = new FakeSession();
    let cookie = {} as ReturnType<typeof dshSessionCookie>;
    const site = await listen((req, res) => {
      if (req.url === TOKEN_PATH) {
        res.writeHead(303, { Location: './', 'Set-Cookie': cookie.setCookie });
        res.end();
        return;
      }
      res.writeHead(401);
      res.end('login required');
    });
    cookie = dshSessionCookie(site.origin);
    session.seed(cookie.name, 'previous-session-value');

    const status = await clientFor(session).bootstrapToken(`${site.origin}${TOKEN_PATH}`);

    expect(status).not.toBe(200);
    expect(session.setCalls).toBe(0);
    expect(session.jar.get(cookie.name)?.value).toBe('previous-session-value');
  });

  it.each([
    ['expired Max-Age', 'HttpOnly; Path=/; SameSite=Strict; Max-Age=0'],
    [
      'expired Expires',
      'HttpOnly; Path=/; SameSite=Strict; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    ],
    ['non-root Path', 'HttpOnly; Path=/app; SameSite=Strict'],
    ['Domain attribute', 'HttpOnly; Path=/; SameSite=Strict; Domain=127.0.0.1'],
    ['Secure on loopback HTTP', 'HttpOnly; Path=/; SameSite=Strict; Secure'],
    ['non-strict SameSite', 'HttpOnly; Path=/; SameSite=Lax'],
    ['missing HttpOnly', 'Path=/; SameSite=Strict'],
    ['unknown/partitioned attribute', 'HttpOnly; Path=/; SameSite=Strict; Partitioned'],
  ])('refuses an invalid session cookie (%s)', async (_label, attributes) => {
    const site = await listen((req, res) => {
      if (req.url === TOKEN_PATH) {
        res.writeHead(303, {
          Location: './',
          'Set-Cookie': dshSessionCookie(`http://${req.headers.host}`, { attributes }).setCookie,
        });
        res.end();
        return;
      }
      // A permissive root proves the refusal comes from cookie validation.
      res.writeHead(200);
      res.end('ok');
    });
    const session = new FakeSession();
    expect(await clientFor(session).bootstrapToken(`${site.origin}${TOKEN_PATH}`)).not.toBe(200);
    expect(session.setCalls).toBe(0);
    expect(session.jar.size).toBe(0);
  });

  it('refuses an additional Set-Cookie header instead of persisting unrelated cookies', async () => {
    let cookie = {} as ReturnType<typeof dshSessionCookie>;
    const site = await listen((req, res) => {
      if (req.url === TOKEN_PATH) {
        res.writeHead(303, {
          Location: './',
          'Set-Cookie': [
            cookie.setCookie,
            'unrelated=value; HttpOnly; Path=/; SameSite=Strict; Max-Age=2592000',
          ],
        });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });
    cookie = dshSessionCookie(site.origin);
    const session = new FakeSession();
    expect(await clientFor(session).bootstrapToken(`${site.origin}${TOKEN_PATH}`)).not.toBe(200);
    expect(session.setCalls).toBe(0);
    expect(session.jar.size).toBe(0);
  });

  it('accepts a single strict session cookie with a future Expires lifetime', async () => {
    const expires = 'Wed, 01 Jan 2099 00:00:00 GMT';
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
      if (req.headers.cookie === cookie.pair) {
        res.writeHead(200);
        res.end('ok');
        return;
      }
      res.writeHead(401);
      res.end('login required');
    });
    cookie = dshSessionCookie(site.origin, {
      expiresAt: Date.parse(expires),
      attributes: `HttpOnly; Path=/; SameSite=Strict; Expires=${expires}`,
    });
    const session = new FakeSession();
    expect(await clientFor(session).bootstrapToken(`${site.origin}${TOKEN_PATH}`)).toBe(200);
    const stored = session.jar.get(cookie.name);
    expect(stored?.value).toBe(cookie.value);
    expect(stored?.session).toBe(false);
    expect(stored?.expirationDate).toBe(Math.floor(Date.parse(expires) / 1000));
  });

  it('restores the previous cookie when health fails after the cookie was applied', async () => {
    const session = new FakeSession();
    let cookie = {} as ReturnType<typeof dshSessionCookie>;
    session.healthOverride = 401;
    const site = await listen((req, res) => {
      if (req.url === TOKEN_PATH) {
        res.writeHead(303, { Location: './', 'Set-Cookie': cookie.setCookie });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });
    cookie = dshSessionCookie(site.origin);
    session.seed(cookie.name, 'previous-session-value');

    const status = await clientFor(session).bootstrapToken(`${site.origin}${TOKEN_PATH}`);

    expect(status).not.toBe(200);
    expect(session.jar.get(cookie.name)?.value).toBe('previous-session-value');
  });

  it('leaves no new cookie when health fails with no previous session', async () => {
    const session = new FakeSession();
    let cookie = {} as ReturnType<typeof dshSessionCookie>;
    session.healthOverride = 401;
    const site = await listen((req, res) => {
      if (req.url === TOKEN_PATH) {
        res.writeHead(303, { Location: './', 'Set-Cookie': cookie.setCookie });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });
    cookie = dshSessionCookie(site.origin);

    expect(await clientFor(session).bootstrapToken(`${site.origin}${TOKEN_PATH}`)).not.toBe(200);
    expect(session.setCalls).toBe(1);
    expect(session.jar.size).toBe(0);
  });

  it('restores the previous cookie when the store rejects after applying the new one', async () => {
    const session = new FakeSession();
    let cookie = {} as ReturnType<typeof dshSessionCookie>;
    const site = await listen((req, res) => {
      if (req.url === TOKEN_PATH) {
        res.writeHead(303, { Location: './', 'Set-Cookie': cookie.setCookie });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });
    cookie = dshSessionCookie(site.origin);
    session.seed(cookie.name, 'previous-session-value');
    session.failSetOn = cookie.name;
    session.failSetAfterWrite = true;

    expect(await clientFor(session).bootstrapToken(`${site.origin}${TOKEN_PATH}`)).not.toBe(200);
    expect(session.setCalls).toBe(2);
    expect(session.jar.get(cookie.name)?.value).toBe('previous-session-value');
  });
});

describe('R2 REWORK P2-4 redaction before truncation', () => {
  it('does not leak a complete Bearer value after the tail drops its identifying prefix', () => {
    const token = `synthetic-bearer-${'a'.repeat(27)}`;
    const tail = new BoundedTextTail(token.length + 4, 'stderr');
    tail.push(`Bearer ${token}`);
    const safe = sanitizeOptional(tail.toString());
    expect(safe ?? '').not.toContain(token);

    const root = mkdtempSync(join(tmpdir(), 'wss-r2-rework-log-'));
    try {
      const filePath = join(root, 'app.log');
      const logger = createLogger(filePath, { console: false });
      logger.warn(safe ?? '');
      expect(readFileSync(filePath, 'utf8')).not.toContain(token);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not leak a Bearer value split across streamed chunks or at the stderr tail boundary', async () => {
    const split = `synthetic-split-${'b'.repeat(27)}`;
    const small = new BoundedTextTail(split.length + 4, 'stderr');
    small.push('Bearer ');
    small.push(split.slice(0, 12));
    small.push(split.slice(12));
    expect(sanitizeOptional(small.toString()) ?? '').not.toContain(split);

    // A token longer than the 16 KiB processing slice is redacted at the slice
    // boundary and its continuation is swallowed in the next slice.
    const huge = 'e'.repeat(16 * 1024 + 128);
    const sliced = new BoundedTextTail(4000, 'stderr');
    sliced.push(`Bearer ${huge}`);
    const slicedText = sanitizeOptional(sliced.toString()) ?? '';
    expect(slicedText).toContain('Bearer [redacted]');
    expect(slicedText).not.toContain('e'.repeat(32));

    const longToken = `synthetic-long-${'c'.repeat(3980)}`;
    const child = new ControlledChild();
    const gateway = createWslGateway({ log: logs().log, spawnImpl: (() => child) as never });
    const handle = gateway.startServer({
      distro: 'Ubuntu',
      dshPath: '/usr/local/bin/dsh',
      port: 3080,
      workspace: '~',
      host: '127.0.0.1',
      isolationRoot: '-',
      nodePath: '/usr/bin/node',
    });
    child.stderr.write(`Bearer ${longToken}`);
    child.stop();
    await handle.exited;
    expect(sanitizeOptional(handle.stderrTail()) ?? '').not.toContain(longToken);
    expect(handle.stderrTail()).not.toContain(longToken);
  });

  it('redacts a command hint before capping it to the newest characters', async () => {
    const token = `synthetic-hint-${'d'.repeat(781)}`;
    const child = new ControlledChild();
    const gateway = createWslGateway({ log: logs().log, spawnImpl: (() => child) as never });
    queueMicrotask(() => {
      child.stderr.write(`Bearer ${token}`);
      child.emit('close', 1, null);
    });
    let error: unknown;
    try {
      await gateway.ensureDistro('Ubuntu');
    } catch (caught) {
      error = caught;
    }
    const hint = (error as { hint?: string | null }).hint ?? '';
    expect(hint).not.toContain(token);
  });

  it('drops a partial command line at the capture boundary before building a hint', async () => {
    const token = 'f'.repeat(262140);
    const child = new ControlledChild();
    const { log, entries } = logs();
    const gateway = createWslGateway({ log, spawnImpl: (() => child) as never });
    queueMicrotask(() => {
      // The 256 KiB capture starts inside this Bearer token: its prefix is gone.
      child.stderr.write(`Bearer ${token}\nlast-error-line`);
      child.emit('close', 1, null);
    });
    let error: unknown;
    try {
      await gateway.ensureDistro('Ubuntu');
    } catch (caught) {
      error = caught;
    }
    const hint = (error as { hint?: string | null }).hint ?? '';
    expect(hint).toContain('last-error-line');
    expect(hint).not.toContain('f'.repeat(32));
    expect(entries.join('\n')).not.toContain('f'.repeat(32));
  });

  it('fails closed when a bounded log tail starts inside a legacy raw token', () => {
    const root = mkdtempSync(join(tmpdir(), 'wss-r2-rework-log-tail-'));
    try {
      const filePath = join(root, 'app.log');
      const maxRead = 512 * 1024;
      const token = `synthetic-legacy-${'g'.repeat(60)}`;
      const prefix = 'Bearer ';
      // File length = maxRead + prefix.length + 10, so the 512 KiB suffix read
      // begins 10 characters into the token, after its identifying prefix.
      const fillerLen = maxRead - token.length - 2;
      writeFileSync(filePath, `${prefix}${token}\n${'z'.repeat(fillerLen)}\nlast-line\n`, 'utf8');
      const logger = createLogger(filePath, { console: false });
      const tail = logger.tail(10);
      expect(tail).toContain('last-line');
      expect(tail).not.toContain(token.slice(10));
      expect(tail).not.toContain(token);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

class ControlledChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 4242;

  kill(): boolean {
    return true;
  }

  stop(): void {
    this.emit('close', 0, null);
  }

  unref(): void {}
}

describe.skipIf(!shellAvailable)('R2 REWORK P2-3 filesystem privacy capability', () => {
  function sandbox(): string {
    return mkdtempSync(join(tmpdir(), 'wss-r2-rework-fs-'));
  }

  function fakeStat(home: string, mode: 'unsupported' | 'failure' = 'unsupported'): string {
    const bin = join(home, 'fake-stat-bin');
    mkdirSync(bin, { recursive: true });
    const fake = join(bin, 'stat');
    const filesystemProbe =
      mode === 'unsupported' ? "printf '%s\\n' drvfs; exit 0" : 'exit 1';
    writeFileSync(
      fake,
      `#!/bin/sh
if [ "$1" = "-f" ]; then ${filesystemProbe}; fi
exec "${statPath}" "$@"
`,
    );
    chmodSync(fake, 0o755);
    return bin;
  }

  function runScript(
    script: string,
    args: string[],
    home: string,
    options: { pathPrefix?: string } = {},
  ) {
    const path = `${options.pathPrefix === undefined ? '' : `${options.pathPrefix}:`}/usr/local/bin:/usr/bin:/bin`;
    return spawnSync('/bin/bash', ['-c', script, ...args], {
      encoding: 'utf8',
      cwd: home,
      env: { PATH: path, HOME: home },
    });
  }

  it('refuses preparation before creating any directory on an unsupported filesystem', () => {
    const home = sandbox();
    try {
      const bin = fakeStat(home);
      const result = runScript(
        PREPARE_ISOLATION_SCRIPT,
        [SCRIPT_ARGV0, '~/.local/share/wsl-web-shell'],
        home,
        { pathPrefix: bin },
      );
      expect(result.status).toBe(68);
      expect(result.stderr).toMatch(/filesystem|unsupported|DrvFS|ACL/i);
      expect(existsSync(join(home, '.local'))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('fails closed without creating directories when the filesystem cannot be identified', () => {
    const home = sandbox();
    try {
      const bin = fakeStat(home, 'failure');
      const result = runScript(
        PREPARE_ISOLATION_SCRIPT,
        [SCRIPT_ARGV0, '~/.local/share/wsl-web-shell'],
        home,
        { pathPrefix: bin },
      );
      expect(result.status).toBe(68);
      expect(result.stderr).toMatch(/filesystem|unsupported|unverified/i);
      expect(existsSync(join(home, '.local'))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('rechecks the filesystem at the launch boundary and refuses before exec', () => {
    const home = sandbox();
    try {
      const prepared = runScript(
        PREPARE_ISOLATION_SCRIPT,
        [SCRIPT_ARGV0, '~/.local/share/wsl-web-shell'],
        home,
      );
      expect(prepared.status).toBe(0);
      const stub = join(home, 'dsh-stub');
      const marker = join(home, 'backend-started');
      writeFileSync(stub, `#!/bin/sh\n: > "${marker}"\n`);
      chmodSync(stub, 0o755);
      const bin = fakeStat(home);
      const started = runScript(
        START_WRAPPER_SCRIPT,
        [stub, '127.0.0.1', '3080', '~/.local/share/wsl-web-shell', '-', '~'],
        home,
        { pathPrefix: bin },
      );
      expect(started.status).toBe(68);
      expect(started.stderr).toMatch(/filesystem|unsupported|DrvFS|ACL/i);
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('R2 REWORK P2-1 explicit microphone consent', () => {
  function permissionContext(overrides: Record<string, unknown> = {}) {
    return {
      permission: 'media',
      details: {
        isMainFrame: true,
        requestingUrl: `${ORIGIN}/`,
        securityOrigin: ORIGIN,
        mediaTypes: ['audio'],
      },
      activeOrigin: ORIGIN,
      fromBackendContents: true,
      windowVisible: true,
      requestingOrigin: ORIGIN,
      userConsent: false,
      ...overrides,
    };
  }

  it('does not grant the microphone merely because the window is visible', () => {
    expect(decidePermission(permissionContext({ userConsent: false }) as never)).toBe(false);
    expect(decidePermission(permissionContext({ userConsent: true }) as never)).toBe(true);
  });

  it('wires an explicit user-visible dialog with a deny default and no automatic media callback', () => {
    const windows = readFileSync(new URL('../src/main/electron/windows.ts', import.meta.url), 'utf8');
    expect(windows).toContain('dialog.showMessageBox(parent, {');
    expect(windows).toContain("buttons: ['Allow microphone', 'Deny']");
    expect(windows).toContain('defaultId: 1');
    expect(windows).toContain('cancelId: 1');
    expect(windows).toContain('if (response.response !== 0)');
    expect(windows).toContain('origin !== base.activeOrigin');
    expect(windows).toContain('this.microphoneGrant = null');
    expect(windows).toContain("if (permission !== 'media' || alreadyGranted)");
    expect(windows).not.toContain('userConsent: true');
    expect(windows).not.toContain('userConsent: this.isMainVisible()');
    expect(windows).not.toContain('windowVisible: this.isMainVisible(),\n    });');
  });
});
