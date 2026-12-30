/**
 * The keepalive must never open a console window, and its process identities
 * must stay in their proper domains.
 *
 * The Windows helper is a detached GUI Electron process (no console subsystem),
 * while the `wsl.exe` child it owns is spawned hidden without `detached`.
 * `detached: true` directly on the console program maps to DETACHED_PROCESS,
 * which defeats CREATE_NO_WINDOW and lets the default terminal open a visible
 * window. Closing that window killed the only client holding the distribution
 * open; WSL2 powered the distro off with the backend inside it (2026-11-14).
 */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createWslGateway } from '../src/main/wsl/gateway.js';
import { buildKeepaliveArgs } from '../src/main/wsl/args.js';
import {
  decodeHelperRequest,
  HELPER_REQUEST_ENV,
  type HelperRequest,
} from '../src/main/wsl/detached-helper.js';
import type { Logger } from '../src/main/core/logger.js';

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  readonly pid: number;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  unrefCalls = 0;
  killCalls = 0;
  constructor(pid = 4242) {
    super();
    this.pid = pid;
  }
  unref(): void {
    this.unrefCalls += 1;
  }
  kill(): boolean {
    this.killCalls += 1;
    return true;
  }
}

function logger(): Logger {
  const noop = (): void => undefined;
  return { info: noop, warn: noop, error: noop, debug: noop } as unknown as Logger;
}

describe('distribution keepalive', () => {
  it('arms the keepalive through a detached GUI helper and reports both PID domains', async () => {
    const calls: Array<{ exe: string; args: string[]; options: Record<string, unknown> }> = [];
    const child = new FakeChild(9100);
    const gateway = createWslGateway({
      log: logger(),
      wslExe: 'wsl.exe',
      detachedLauncher: { execPath: 'electron.exe', argsPrefix: [] },
      timeouts: { keepaliveAliveMs: 10 },
      spawnImpl: ((exe: string, args: string[], options: Record<string, unknown>) => {
        calls.push({ exe, args, options });
        return child;
      }) as never,
    });

    child.stdout.write('__dsh_keepalive_pid__ 4242\n');
    const session = await gateway.ensureKeepalive('Ubuntu', null);

    expect(session).toEqual({ linuxPid: 4242, windowsPid: 9100 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.exe).toBe('electron.exe');
    expect(calls[0]?.options.detached).toBe(true);
    expect(calls[0]?.options.windowsHide).toBe(true);
    const request: HelperRequest | null = decodeHelperRequest(
      (calls[0]?.options.env as Record<string, string>)[HELPER_REQUEST_ENV],
    );
    expect(request?.kind).toBe('keepalive');
    expect(request?.argv).toEqual(buildKeepaliveArgs('Ubuntu'));
    expect(child.unrefCalls).toBe(1);
  });

  it('does not report a keepalive that exited immediately', async () => {
    const child = new FakeChild();
    const spawned = new Promise<void>((resolve) => {
      // Exit on the next tick, after the gateway has attached its listeners.
      setTimeout(() => {
        child.exitCode = 1;
        child.emit('close', 1, null);
        resolve();
      }, 1);
    });
    const gateway = createWslGateway({
      log: logger(),
      wslExe: 'wsl.exe',
      detachedLauncher: { execPath: 'electron.exe', argsPrefix: [] },
      timeouts: { keepaliveAliveMs: 30 },
      spawnImpl: (() => child) as never,
    });

    const session = await gateway.ensureKeepalive('Ubuntu', null);
    await spawned;

    expect(session).toBeNull();
  });
});
