/**
 * R3 rework #1: detached helper lifetime and keepalive PID domains.
 *
 * B1: the app-owned backend must survive Tray Quit. A detached GUI Electron
 * helper owns the hidden `wsl.exe` child, relays its output while the app is
 * connected, and keeps draining it after the parent leaves. The console child
 * itself is never spawned detached (which would open a visible console).
 *
 * B3: keepalive sessions carry distinct Linux and Windows identities. Liveness
 * is checked in the Linux environment for the Linux PID, never by looking up
 * that PID among Windows processes.
 */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createWslGateway } from '../src/main/wsl/gateway.js';
import { createMemoryExternalStore } from '../src/main/core/external.js';
import { Supervisor } from '../src/main/core/supervisor.js';
import { createHarness, PORT, backendProbe } from './helpers.js';
import type { Logger } from '../src/main/core/logger.js';
import {
  buildFindKeepaliveArgs,
  buildKeepaliveArgs,
  buildStartServerArgs,
  KEEPALIVE_PID_MARKER,
  KEEPALIVE_SLEEP_SECONDS,
} from '../src/main/wsl/args.js';
import {
  decodeHelperRequest,
  HELPER_MODE_ENV,
  HELPER_REQUEST_ENV,
  HELPER_USER_DATA_ENV,
  encodeHelperRequest,
  runDetachedHelper,
  type HelperRequest,
} from '../src/main/wsl/detached-helper.js';
import { shouldActivateSplash } from '../src/main/core/visibility.js';

function logger(): Logger {
  const noop = (): void => undefined;
  return { info: noop, warn: noop, error: noop, debug: noop } as unknown as Logger;
}

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killCalls = 0;
  unrefCalls = 0;

  constructor(readonly pid: number | undefined = 2222) {
    super();
  }

  kill(): boolean {
    this.killCalls += 1;
    return true;
  }

  unref(): void {
    this.unrefCalls += 1;
  }
}

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

const launchRequest = {
  distro: 'Ubuntu',
  dshPath: '/usr/local/bin/dsh',
  port: 3080,
  workspace: '~',
  host: '127.0.0.1',
  isolationRoot: '-',
  nodePath: '/usr/bin/node',
} as const;

function capture(): { stream: PassThrough; chunks: string[] } {
  const stream = new PassThrough();
  const chunks: string[] = [];
  stream.on('data', (chunk) => chunks.push(chunk.toString()));
  return { stream, chunks };
}

describe('B1 detached helper process', () => {
  it('starts the backend through a detached GUI helper and transmits the wsl argv', async () => {
    const calls: Array<{ exe: string; args: string[]; options: Record<string, unknown> }> = [];
    const child = new FakeChild(9001);
    const gateway = createWslGateway({
      log: logger(),
      spawnImpl: ((exe: string, args: string[], options: Record<string, unknown>) => {
        calls.push({ exe, args, options });
        return child;
      }) as never,
      detachedLauncher: {
        execPath: 'electron.exe',
        argsPrefix: ['F:\\app-root'],
        userData: 'F:\\profile',
      },
    });
    const handle = gateway.startServer({ ...launchRequest });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.exe).toBe('electron.exe');
    expect(calls[0]?.args).toEqual(['F:\\app-root']);
    expect(calls[0]?.options).toMatchObject({
      detached: true,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const env = calls[0]?.options.env as Record<string, string>;
    expect(env[HELPER_MODE_ENV]).toBe('1');
    expect(env[HELPER_USER_DATA_ENV]).toBe('F:\\profile');
    expect(env.WSL_UTF8).toBe('1');
    const request = decodeHelperRequest(env[HELPER_REQUEST_ENV]);
    expect(request).toMatchObject({ kind: 'launcher' });
    expect(request?.argv).toEqual(buildStartServerArgs({ ...launchRequest }));
    expect(child.unrefCalls).toBe(1);

    child.stdout.write('__dsh_web_shell_pid__ 4242\n');
    expect(await handle.pid).toBe(4242);
    child.emit('close', 0, null);
    expect(await handle.exited).toEqual({ code: 0, signal: null });
  });

  it('forwards STOP to the helper and waits for its launcher to end', async () => {
    const child = new FakeChild();
    const gateway = createWslGateway({
      log: logger(),
      spawnImpl: (() => child) as never,
      detachedLauncher: { execPath: 'electron.exe', argsPrefix: [] },
    });
    const handle = gateway.startServer({ ...launchRequest });
    const sent: string[] = [];
    child.stdin.on('data', (chunk) => sent.push(chunk.toString()));
    const stopped = handle.stop();
    await tick();
    expect(sent.join('')).toContain('STOP\n');
    child.emit('close', 0, null);
    await stopped;
    expect(child.killCalls).toBe(0);
  });

  it('runs the console-bearing wsl.exe hidden without detached and relays its output', async () => {
    const calls: Array<{ exe: string; args: string[]; options: Record<string, unknown> }> = [];
    const child = new FakeChild();
    const out = capture();
    const err = capture();
    const stdin = new PassThrough();
    const exits: number[] = [];
    runDetachedHelper(
      { kind: 'launcher', wslExe: 'wsl.exe', argv: ['-d', 'Ubuntu'] },
      {
        spawnImpl: ((exe: string, args: string[], options: Record<string, unknown>) => {
          calls.push({ exe, args, options });
          return child;
        }) as never,
        stdin,
        stdout: out.stream,
        stderr: err.stream,
        exit: (code) => exits.push(code),
      },
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.exe).toBe('wsl.exe');
    expect(calls[0]?.args).toEqual(['-d', 'Ubuntu']);
    expect(calls[0]?.options).toMatchObject({
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(calls[0]?.options.detached).toBeUndefined();

    child.stdout.write('hello\n');
    child.stderr.write('warning\n');
    await tick();
    expect(out.chunks.join('')).toContain('hello');
    expect(err.chunks.join('')).toContain('warning');

    child.emit('close', 65, null);
    expect(exits).toEqual([65]);
  });

  it('keeps the backend child alive when the parent leaves without STOP', async () => {
    const child = new FakeChild();
    const stdin = new PassThrough();
    const out = capture();
    const exits: number[] = [];
    runDetachedHelper(
      { kind: 'launcher', wslExe: 'wsl.exe', argv: ['-d', 'Ubuntu'] },
      {
        spawnImpl: (() => child) as never,
        stdin,
        stdout: out.stream,
        stderr: capture().stream,
        exit: (code) => exits.push(code),
      },
    );

    stdin.end();
    await tick();
    expect(child.killCalls).toBe(0);
    expect(exits).toEqual([]);

    child.stdout.write('still here\n');
    await tick();
    expect(out.chunks.join('')).toContain('still here');
    expect(child.killCalls).toBe(0);

    child.emit('close', 0, null);
    expect(exits).toEqual([0]);
  });

  it('keeps draining after the parent pipe breaks', async () => {
    const child = new FakeChild();
    const stdin = new PassThrough();
    const broken = {
      writes: 0,
      write(): boolean {
        this.writes += 1;
        throw Object.assign(new Error('EPIPE'), { code: 'EPIPE' });
      },
      on(): unknown {
        return this;
      },
      once(): unknown {
        return this;
      },
    };
    const exits: number[] = [];
    runDetachedHelper(
      { kind: 'launcher', wslExe: 'wsl.exe', argv: ['-d', 'Ubuntu'] },
      {
        spawnImpl: (() => child) as never,
        stdin,
        stdout: broken as never,
        stderr: broken as never,
        exit: (code) => exits.push(code),
      },
    );

    stdin.end();
    child.stdout.write('after-close\n');
    child.stdout.write('after-close-2\n');
    await tick();
    expect(broken.writes).toBeGreaterThan(0);
    expect(exits).toEqual([]);
    expect(child.killCalls).toBe(0);

    child.emit('close', 0, null);
    expect(exits).toEqual([0]);
  });

  it('rejects malformed helper requests instead of running arbitrary commands', () => {
    expect(decodeHelperRequest(undefined)).toBeNull();
    expect(decodeHelperRequest('not-json')).toBeNull();
    expect(decodeHelperRequest(Buffer.from('{}').toString('base64'))).toBeNull();
    expect(
      decodeHelperRequest(
        encodeHelperRequest({ kind: 'launcher', wslExe: 'wsl.exe', argv: ['-d', 'Ubuntu'] }),
      ),
    ).toEqual({ kind: 'launcher', wslExe: 'wsl.exe', argv: ['-d', 'Ubuntu'] });
    const request: HelperRequest = {
      kind: 'keepalive',
      wslExe: 'wsl.exe',
      argv: buildKeepaliveArgs('Ubuntu'),
    };
    expect(decodeHelperRequest(encodeHelperRequest(request))).toEqual(request);
  });
});

describe('B3 keepalive PID domains', () => {
  it('spawns a detached keepalive helper and reports both Linux and Windows identities', async () => {
    const calls: Array<{ exe: string; args: string[]; options: Record<string, unknown> }> = [];
    const child = new FakeChild(9100);
    const gateway = createWslGateway({
      log: logger(),
      spawnImpl: ((exe: string, args: string[], options: Record<string, unknown>) => {
        calls.push({ exe, args, options });
        return child;
      }) as never,
      detachedLauncher: { execPath: 'electron.exe', argsPrefix: [] },
      timeouts: { keepaliveAliveMs: 20 },
    });

    child.stdout.write(`__dsh_keepalive_pid__ 6060\n`);
    const session = await gateway.ensureKeepalive('Ubuntu', null);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.options).toMatchObject({ detached: true, windowsHide: true });
    const request = decodeHelperRequest(
      (calls[0]?.options.env as Record<string, string>)[HELPER_REQUEST_ENV],
    );
    expect(request).toEqual({
      kind: 'keepalive',
      wslExe: request?.wslExe,
      argv: buildKeepaliveArgs('Ubuntu'),
    });
    expect(session).toEqual({ linuxPid: 6060, windowsPid: 9100 });
  });

  it('reuses an existing candidate-owned keepalive without spawning another helper', async () => {
    const calls: string[][] = [];
    const finder = new FakeChild(9300);
    const gateway = createWslGateway({
      log: logger(),
      spawnImpl: ((_exe: string, args: string[]) => {
        calls.push(args);
        queueMicrotask(() => {
          finder.stdout.write('5151');
          finder.emit('close', 0, null);
        });
        return finder;
      }) as never,
      detachedLauncher: { execPath: 'electron.exe', argsPrefix: [] },
    });

    const session = await gateway.ensureKeepalive('Ubuntu', '/usr/bin/node');

    expect(session).toEqual({ linuxPid: 5151, windowsPid: null });
    expect(calls).toEqual([buildFindKeepaliveArgs('Ubuntu', '/usr/bin/node')]);
  });

  it('checks keepalive liveness for the Linux PID inside WSL', async () => {
    const probes: string[][] = [];
    const results = [
      { pid: '5151', code: 0 },
      { pid: '', code: 3 },
    ];
    const gateway = createWslGateway({
      log: logger(),
      spawnImpl: ((_exe: string, args: string[]) => {
        probes.push(args);
        const next = results.shift() ?? { pid: '', code: 3 };
        const child = new FakeChild(9200);
        queueMicrotask(() => {
          if (next.pid !== '') child.stdout.write(next.pid);
          child.emit('close', next.code, null);
        });
        return child;
      }) as never,
    });

    expect(await gateway.isKeepaliveAlive('Ubuntu', '/usr/bin/node', 5151)).toBe(true);
    expect(await gateway.isKeepaliveAlive('Ubuntu', '/usr/bin/node', 5151)).toBe(false);
    expect(probes).toHaveLength(2);
    expect(probes[0]?.at(-2)).toBe(String(KEEPALIVE_SLEEP_SECONDS));
    expect(probes[0]?.at(-1)).toBe('5151');
  });

  it('builds a keepalive marker that cannot be confused with an unmarked sleep', () => {
    const args = buildKeepaliveArgs('Ubuntu');
    const script = args.at(-1) ?? '';
    expect(script).toContain('DSH_WSL_KEEPALIVE=1');
    expect(script).toContain(KEEPALIVE_PID_MARKER);
    expect(script).toContain(`exec sleep ${KEEPALIVE_SLEEP_SECONDS}`);
  });
});

describe('B3 supervisor keepalive liveness', () => {
  const EXTERNAL_PID = 4711;
  const expectation = (port = PORT) => ({ distro: 'Ubuntu', port, recordedAt: '2026-01-01T00:00:00.000Z' });

  function attachHarness(options: Parameters<typeof createHarness>[0] = {}) {
    return createHarness({
      portState: (port) => (port === PORT ? 'occupied' : 'free'),
      wsl: {
        portOwner: (port) => (port === PORT ? EXTERNAL_PID : null),
        probe: (pid) => (pid === EXTERNAL_PID ? backendProbe({ port: PORT }) : null),
        ...options.wsl,
      },
      external: createMemoryExternalStore(expectation()),
      attachWaitMs: 30,
      attachPollMs: 5,
      ...options,
    });
  }

  it('checks the Linux keepalive PID through WSL even when the Windows PID matches a live process', async () => {
    let linuxAlive = false;
    const harness = attachHarness({
      wsl: {
        portOwner: (port) => (port === PORT ? EXTERNAL_PID : null),
        probe: (pid) => (pid === EXTERNAL_PID ? backendProbe({ port: PORT }) : null),
        keepaliveWindowsPid: process.pid,
        keepaliveProbe: () => linuxAlive,
      },
    });
    const supervisor = new Supervisor(harness.deps);
    await supervisor.start();
    expect(harness.wsl.keepaliveProbes).toEqual([]);

    // First session is reported by ensureKeepalive; the check happens on the
    // following tick. The Windows PID equals a live local process, which must
    // not make a dead Linux keepalive look alive.
    await supervisor.healthTick();
    expect(harness.wsl.keepaliveProbes).toEqual([5151]);
    expect(harness.wsl.keepalives).toEqual(['Ubuntu', 'Ubuntu']);

    linuxAlive = true;
    await supervisor.healthTick();
    expect(harness.wsl.keepaliveProbes.at(-1)).toBe(5151);
    expect(harness.wsl.keepalives).toEqual(['Ubuntu', 'Ubuntu']);
  });

  it('keeps a live Linux keepalive even when the Windows helper identity is gone', async () => {
    const harness = attachHarness({
      wsl: {
        portOwner: (port) => (port === PORT ? EXTERNAL_PID : null),
        probe: (pid) => (pid === EXTERNAL_PID ? backendProbe({ port: PORT }) : null),
        keepaliveWindowsPid: 999_999,
        keepaliveProbe: () => true,
      },
    });
    const supervisor = new Supervisor(harness.deps);
    await supervisor.start();
    await supervisor.healthTick();
    await supervisor.healthTick();
    expect(harness.wsl.keepaliveProbes).toEqual([5151, 5151]);
    expect(harness.wsl.keepalives).toEqual(['Ubuntu']);
  });

  it('passes the Linux PID to the injected liveness hook', async () => {
    const seen: number[] = [];
    const harness = attachHarness({
      wsl: {
        portOwner: (port) => (port === PORT ? EXTERNAL_PID : null),
        probe: (pid) => (pid === EXTERNAL_PID ? backendProbe({ port: PORT }) : null),
        keepaliveWindowsPid: 7777,
      },
      keepaliveAlive: (linuxPid) => {
        seen.push(linuxPid);
        return true;
      },
    });
    const supervisor = new Supervisor(harness.deps);
    await supervisor.start();
    await supervisor.healthTick();
    expect(seen).toEqual([5151]);
    expect(harness.wsl.keepalives).toEqual(['Ubuntu']);
  });
});

describe('B4 terminal error overlay visibility', () => {
  it('activates the overlay on first launch and while the app window is open', () => {
    expect(shouldActivateSplash({ mainVisible: false, everShown: false })).toBe(true);
    expect(shouldActivateSplash({ mainVisible: true, everShown: false })).toBe(true);
    expect(shouldActivateSplash({ mainVisible: true, everShown: true })).toBe(true);
  });

  it('never steals focus after the window was explicitly hidden in the tray', () => {
    expect(shouldActivateSplash({ mainVisible: false, everShown: true })).toBe(false);
  });
});
