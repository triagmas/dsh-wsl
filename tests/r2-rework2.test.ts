/**
 * R2 REWORK #2: focused negatives for the three remaining Dot findings.
 *
 * P2-2 — only the actual DSH browser-session cookie (generated authority-bound
 * name and signed-shaped payload) counts as session evidence; an unrelated
 * cookie plus a public root 200 is refused without touching the jar.
 * P2-4 — quoted JSON/key-value credentials stay redacted when split across
 * streamed chunks, retained-tail trimming, persisted logs and the UI.
 * P2-1 — pending/waiting microphone consent is bound to the current document
 * generation; forced reload/recovery, navigation, origin change or a destroyed
 * view invalidate stale decisions. Actual Windows handlers run against a
 * mocked Electron module; no audio device, native window or real backend.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWebClient } from '../src/main/electron/web-client.js';
import { BoundedTextTail } from '../src/main/wsl/output.js';
import { sanitizeForDisplay, sanitizeOptional } from '../src/main/core/display.js';
import { createLogger, type Logger } from '../src/main/core/logger.js';
import { Windows } from '../src/main/electron/windows.js';
import { dshSessionCookie } from './dsh-cookie.js';

const ORIGIN = 'http://127.0.0.1:3080';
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

function testLog(): Logger {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
    path: () => '/tmp/r2-rework2.log',
    tail: () => '',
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
  readonly jar = new Map<string, StoredCookie>();
  setCalls = 0;
  readonly cookies = {
    get: async (filter: { url?: string; name?: string }): Promise<StoredCookie[]> =>
      [...this.jar.values()].filter((cookie) => filter.name === undefined || cookie.name === filter.name),
    set: async (details: CookieSetDetails): Promise<void> => {
      this.setCalls += 1;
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
  return createWebClient(() => session as never, testLog());
}

describe('R2 REWORK #2 P2-2 actual DSH session cookie identity', () => {
  it('refuses an unrelated lone strict cookie even when the public root answers 200', async () => {
    const session = new FakeSession();
    session.seed('previous-cookie', 'previous-value');
    const site = await listen((req, res) => {
      if (req.url === TOKEN_PATH) {
        res.writeHead(303, {
          Location: './',
          'Set-Cookie': 'unrelated=value; HttpOnly; Path=/; SameSite=Strict; Max-Age=2592000',
        });
        res.end();
        return;
      }
      // A public root must not turn an unrelated cookie into authentication.
      res.writeHead(200);
      res.end('public');
    });

    const status = await clientFor(session).bootstrapToken(`${site.origin}${TOKEN_PATH}`);

    expect(status).not.toBe(200);
    expect(session.setCalls).toBe(0);
    expect(session.jar.size).toBe(1);
    expect(session.jar.get('previous-cookie')?.value).toBe('previous-value');
    expect(session.jar.has('unrelated')).toBe(false);
  });

  it('accepts a real-contract DSH cookie and refuses the same cookie bound to another authority', async () => {
    let cookie = {} as ReturnType<typeof dshSessionCookie>;
    const site = await listen((req, res) => {
      if (req.url === TOKEN_PATH) {
        res.writeHead(303, { Location: './', 'Set-Cookie': cookie.setCookie });
        res.end();
        return;
      }
      if (req.url === '/' && req.headers.cookie === cookie.pair) {
        res.writeHead(200);
        res.end('authenticated');
        return;
      }
      res.writeHead(401);
      res.end('login required');
    });
    cookie = dshSessionCookie(site.origin);
    const session = new FakeSession();
    expect(await clientFor(session).bootstrapToken(`${site.origin}${TOKEN_PATH}`)).toBe(200);
    expect(session.jar.get(cookie.name)?.value).toBe(cookie.value);

    // The same signed-shaped cookie for another port is not valid here, even
    // if this origin's root happens to be public.
    const other = dshSessionCookie(`http://127.0.0.1:${site.port + 1}`);
    const publicSite = await listen((req, res) => {
      if (req.url === TOKEN_PATH) {
        res.writeHead(303, { Location: './', 'Set-Cookie': other.setCookie });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end('public');
    });
    const wrong = new FakeSession();
    wrong.seed('previous-cookie', 'previous-value');
    expect(await clientFor(wrong).bootstrapToken(`${publicSite.origin}${TOKEN_PATH}`)).not.toBe(200);
    expect(wrong.setCalls).toBe(0);
    expect(wrong.jar.get('previous-cookie')?.value).toBe('previous-value');
    expect(wrong.jar.has(other.name)).toBe(false);
  });

  it('refuses the generated name with a malformed or wrong-authority signed payload', async () => {
    for (const mode of ['payload-authority', 'malformed-value'] as const) {
      let cookie = {} as ReturnType<typeof dshSessionCookie>;
      const site = await listen((req, res) => {
        if (req.url === TOKEN_PATH) {
          res.writeHead(303, { Location: './', 'Set-Cookie': cookie.setCookie });
          res.end();
          return;
        }
        res.writeHead(200);
        res.end('public');
      });
      const candidate = dshSessionCookie(site.origin, {
        payloadAuthority: `127.0.0.1:${site.port + 1}`,
      });
      if (mode === 'malformed-value') {
        candidate.value = 'not-a-signed-dsh-cookie';
        candidate.pair = `${candidate.name}=${candidate.value}`;
        candidate.setCookie = `${candidate.pair}; HttpOnly; Path=/; SameSite=Strict; Max-Age=2592000`;
      }
      cookie = candidate;
      const session = new FakeSession();
      expect(await clientFor(session).bootstrapToken(`${site.origin}${TOKEN_PATH}`)).not.toBe(200);
      expect(session.setCalls).toBe(0);
      expect(session.jar.size).toBe(0);
    }
  });
});

describe('R2 REWORK #2 P2-4 quoted JSON/key-value boundary redaction', () => {
  it('redacts a long quoted JSON credential split across chunks and retained-tail trimming', () => {
    const secret = `synthetic-json-${'q'.repeat(500)}`;
    const tail = new BoundedTextTail(120, 'stderr');
    tail.push(`{"apiKey":"${secret.slice(0, 220)}`);
    tail.push(`${secret.slice(220)}","status":"ok"}`);
    const shown = sanitizeOptional(tail.toString()) ?? '';
    expect(shown).toContain('[redacted]');
    expect(shown).not.toContain(secret.slice(0, 32));
    expect(shown).not.toContain(secret.slice(220, 252));
    expect(shown).not.toContain('q'.repeat(32));

    // A quoted value larger than the 16 KiB processing slice is bounded and
    // still redacted at the slice boundary.
    const huge = `synthetic-json-${'r'.repeat(16 * 1024 + 128)}`;
    const sliced = new BoundedTextTail(4000, 'stderr');
    sliced.push(`{"access_token":"${huge}`);
    sliced.push('"} trailing-line');
    const slicedText = sanitizeOptional(sliced.toString()) ?? '';
    expect(slicedText).toContain('[redacted]');
    expect(slicedText).not.toContain('r'.repeat(32));
    expect(slicedText).not.toContain('synthetic-json-');
  });

  it('redacts truncated or persisted quoted JSON credentials in the persisted log and UI', () => {
    const secret = `synthetic-json-${'s'.repeat(420)}`;
    const root = mkdtempSync(join(tmpdir(), 'wss-r2-rework2-log-'));
    try {
      const filePath = join(root, 'app.log');
      const logger = createLogger(filePath, { console: false });
      // An incomplete quoted JSON value (for example a truncated message) must
      // fail closed instead of keeping the secret prefix.
      logger.error(`request body {"password":"${secret}`);
      const content = readFileSync(filePath, 'utf8');
      expect(content).toContain('[redacted]');
      expect(content).not.toContain(secret.slice(0, 32));
      expect(content).not.toContain('s'.repeat(32));
      expect(logger.tail(5)).not.toContain('s'.repeat(32));

      // A pre-existing raw line in the persisted file is redacted on read too.
      const rawSecret = `synthetic-raw-${'t'.repeat(420)}`;
      writeFileSync(filePath, `{"refresh_token":"${rawSecret}\nnext-line\n`, 'utf8');
      const tail = logger.tail(5);
      expect(tail).toContain('[redacted]');
      expect(tail).not.toContain(rawSecret.slice(0, 32));
      expect(tail).not.toContain('t'.repeat(32));

      const shown = sanitizeForDisplay(`{"token":"${secret}`);
      expect(shown).toContain('[redacted]');
      expect(shown).not.toContain(secret.slice(0, 32));
      expect(shown).not.toContain('s'.repeat(32));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

const electronState = vi.hoisted(() => ({
  showMessageBox: null as
    | ((parent: unknown, options: unknown) => Promise<{ response: number }>)
    | null,
}));

vi.mock('electron', () => {
  class FakeWebContents {
    private destroyed = false;
    private url = 'about:blank';
    private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    readonly ipc = { on: (_channel: string, _listener: (...args: unknown[]) => void) => undefined };

    on(event: string, listener: (...args: unknown[]) => void): this {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
      return this;
    }

    emit(event: string, ...args: unknown[]): void {
      for (const listener of this.listeners.get(event) ?? []) listener(...args);
    }

    isDestroyed(): boolean {
      return this.destroyed;
    }

    getURL(): string {
      return this.url;
    }

    loadURL(url: string): Promise<void> {
      this.url = url;
      return Promise.resolve();
    }

    close(): void {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit('destroyed');
    }

    setWindowOpenHandler(): void {}

    setBounds(): void {}

    send(): void {}
  }

  class FakeWebContentsView {
    readonly webContents = new FakeWebContents();
    setBounds(): void {}
  }

  class FakeBrowserWindow {
    readonly webContents = new FakeWebContents();
    readonly contentView = { children: [] as unknown[] };
    loadFile(): Promise<void> {
      return Promise.resolve();
    }
    isDestroyed(): boolean {
      return false;
    }
    isVisible(): boolean {
      return true;
    }
    isFocused(): boolean {
      return false;
    }
    getContentSize(): [number, number] {
      return [1280, 860];
    }
  }

  return {
    BrowserWindow: FakeBrowserWindow,
    WebContentsView: FakeWebContentsView,
    dialog: {
      showMessageBox: (...args: unknown[]) =>
        electronState.showMessageBox
          ? electronState.showMessageBox(args[0], args[1])
          : Promise.resolve({ response: 1 }),
    },
    screen: { on: () => undefined },
    session: { fromPartition: () => ({}) },
    shell: { openExternal: () => Promise.resolve() },
  };
});

interface DeferredDialog {
  resolve: (value: { response: number }) => void;
  promise: Promise<{ response: number }>;
}

function installDialogQueue(): DeferredDialog[] {
  const dialogs: DeferredDialog[] = [];
  electronState.showMessageBox = () => {
    let resolve!: (value: { response: number }) => void;
    const promise = new Promise<{ response: number }>((res) => {
      resolve = res;
    });
    dialogs.push({ resolve, promise });
    return promise;
  };
  return dialogs;
}

interface FakeView {
  webContents: {
    isDestroyed(): boolean;
    emit(event: string, ...args: unknown[]): void;
    close(): void;
    getURL(): string;
    loadURL(url: string): Promise<void>;
  };
}

interface MainHarness {
  win: Windows;
  contents: FakeView['webContents'];
  origin: { value: string };
}

function makeHarness(initialOrigin = ORIGIN): MainHarness {
  const origin = { value: initialOrigin };
  const win = new Windows({
    rendererDir: '/synthetic/renderer',
    preloadDir: '/synthetic/preload',
    log: testLog(),
    origin: () => origin.value,
    devToolsEnabled: false,
    onRendererGone: () => undefined,
    onExternalLink: () => undefined,
    onVisibilityChanged: () => undefined,
    onTurnFinished: () => undefined,
  });
  const ensure = win as unknown as { ensureBackendView(): FakeView; main: unknown };
  const view = ensure.ensureBackendView();
  const fakeMain = {
    isDestroyed: () => false,
    isVisible: () => true,
    isFocused: () => false,
    getContentSize: () => [1280, 860],
    contentView: {
      children: [] as unknown[],
      addChildView(child: unknown) {
        this.children.push(child);
      },
      removeChildView(child: unknown) {
        const index = this.children.indexOf(child);
        if (index >= 0) this.children.splice(index, 1);
      },
    },
  };
  ensure.main = fakeMain;
  return { win, contents: view.webContents, origin };
}

function audioDetails(origin: string): Record<string, unknown> {
  return {
    isMainFrame: true,
    requestingUrl: `${origin}/`,
    securityOrigin: origin,
    mediaTypes: ['audio'],
  };
}

function requestMicrophone(win: Windows, contents: unknown, origin: string): Promise<boolean> {
  return new Promise((resolve) => {
    const handler = win as unknown as {
      handlePermissionRequest(
        webContents: unknown,
        permission: string,
        details: unknown,
        callback: (granted: boolean) => void,
      ): void;
    };
    handler.handlePermissionRequest(contents, 'media', audioDetails(origin), resolve);
  });
}

describe('R2 REWORK #2 P2-1 microphone consent document generation', () => {
  beforeEach(() => {
    electronState.showMessageBox = null;
  });

  it('allows an unchanged document after explicit Allow and reuses the grant without another prompt', async () => {
    const dialogs = installDialogQueue();
    const { win, contents, origin } = makeHarness();
    const first = requestMicrophone(win, contents, origin.value);
    expect(dialogs).toHaveLength(1);
    dialogs[0]!.resolve({ response: 0 });
    expect(await first).toBe(true);

    const second = await requestMicrophone(win, contents, origin.value);
    expect(second).toBe(true);
    expect(dialogs).toHaveLength(1);
    const check = win as unknown as {
      permissionAllowed(
        webContents: unknown,
        permission: string,
        details: unknown,
        requestingOrigin: string,
      ): boolean;
    };
    expect(check.permissionAllowed(contents, 'media', audioDetails(origin.value), origin.value)).toBe(true);
  });

  it('invalidates pending and waiting Allow decisions across a forced same-origin reload', async () => {
    const dialogs = installDialogQueue();
    const { win, contents, origin } = makeHarness();
    const first = requestMicrophone(win, contents, origin.value);
    const waiting = requestMicrophone(win, contents, origin.value);
    expect(dialogs).toHaveLength(1);

    // Recovery/forced reload starts a new document even on the same origin.
    await win.loadBackend(origin.value, { force: true });
    const afterReload = requestMicrophone(win, contents, origin.value);
    expect(dialogs).toHaveLength(2);

    dialogs[0]!.resolve({ response: 0 });
    expect(await first).toBe(false);
    expect(await waiting).toBe(false);

    dialogs[1]!.resolve({ response: 0 });
    expect(await afterReload).toBe(true);
  });

  it('discards a pending Allow when the active origin changes and prompts afresh', async () => {
    const dialogs = installDialogQueue();
    const { win, contents, origin } = makeHarness();
    const oldDocument = requestMicrophone(win, contents, origin.value);
    origin.value = 'http://127.0.0.1:3081';
    const newDocument = requestMicrophone(win, contents, origin.value);
    expect(dialogs).toHaveLength(2);

    dialogs[0]!.resolve({ response: 0 });
    expect(await oldDocument).toBe(false);
    dialogs[1]!.resolve({ response: 0 });
    expect(await newDocument).toBe(true);
  });

  it('invalidates a pending Allow dialog on main-frame navigation and view destruction', async () => {
    const dialogs = installDialogQueue();
    const { win, contents, origin } = makeHarness();
    const navigating = requestMicrophone(win, contents, origin.value);
    contents.emit('did-start-navigation', {}, `${origin.value}/`, false, true);
    dialogs[0]!.resolve({ response: 0 });
    expect(await navigating).toBe(false);

    const destroyed = requestMicrophone(win, contents, origin.value);
    contents.close();
    dialogs[1]!.resolve({ response: 0 });
    expect(await destroyed).toBe(false);
    expect(electronState.showMessageBox).toBeTruthy();
  });
});
