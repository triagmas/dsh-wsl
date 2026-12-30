/**
 * Detached GUI helper for app-owned `wsl.exe` children.
 *
 * A normal child of Electron is terminated when Electron exits (Electron's job
 * object kills the tree). The R1/R3 lifecycle requires the app-owned backend
 * and its keepalive to outlive Tray Quit so the next launch can adopt the exact
 * same Linux process. Spawning `wsl.exe` itself with `detached: true` would fix
 * the lifetime but set DETACHED_PROCESS on a console program, which defeats
 * CREATE_NO_WINDOW and can open a visible terminal window.
 *
 * This helper is a second Electron main process: a GUI-subsystem executable,
 * so spawning it detached cannot open a console. It owns the real `wsl.exe`
 * child hidden (without `detached`), relays output while the app's pipes are
 * open, and keeps draining them after Tray Quit. `STOP` on stdin is the only
 * command that terminates the child.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

export const HELPER_MODE_ENV = 'DSH_WSL_HELPER';
export const HELPER_REQUEST_ENV = 'DSH_WSL_HELPER_REQUEST';
export const HELPER_USER_DATA_ENV = 'DSH_WSL_HELPER_USER_DATA';
export const HELPER_STOP_COMMAND = 'STOP';

export type HelperRequestKind = 'launcher' | 'keepalive';

export interface HelperRequest {
  kind: HelperRequestKind;
  wslExe: string;
  argv: string[];
}

/** Encode a helper request for the parent-to-helper environment. */
export function encodeHelperRequest(request: HelperRequest): string {
  return Buffer.from(JSON.stringify(request), 'utf8').toString('base64');
}

/** Decode and strictly validate a helper request. */
export function decodeHelperRequest(text: string | undefined): HelperRequest | null {
  if (text === undefined || text === '') return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(text, 'base64').toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    if (record.kind !== 'launcher' && record.kind !== 'keepalive') return null;
    if (typeof record.wslExe !== 'string' || record.wslExe.trim() === '') return null;
    if (!Array.isArray(record.argv) || record.argv.length > 64) return null;
    if (!record.argv.every((argument) => typeof argument === 'string' && argument.length <= 64 * 1024)) {
      return null;
    }
    return { kind: record.kind, wslExe: record.wslExe, argv: [...record.argv] };
  } catch {
    return null;
  }
}

/** Remove helper-only variables before a helper starts `wsl.exe`. */
export function buildWslChildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source, WSL_UTF8: '1' };
  delete env[HELPER_MODE_ENV];
  delete env[HELPER_REQUEST_ENV];
  delete env[HELPER_USER_DATA_ENV];
  return env;
}

export interface DetachedHelperOptions {
  spawnImpl?: typeof spawn;
  stdin?: Readable;
  stdout?: Writable;
  stderr?: Writable;
  exit?: (code: number) => void;
  env?: NodeJS.ProcessEnv;
}

function writeLine(stream: Writable, text: string): void {
  try {
    stream.write(text);
  } catch {
    // The parent may already be gone; a diagnostic failure is not fatal.
  }
}

/**
 * Run one detached helper until its `wsl.exe` child closes.
 *
 * Output is relayed byte-for-byte while the parent is connected. Once the
 * parent exits (EOF on stdin or a broken output pipe) the child keeps running
 * and continues to be drained; only an explicit `STOP` command kills it.
 */
export function runDetachedHelper(request: HelperRequest, options: DetachedHelperOptions = {}): void {
  const spawnImpl = options.spawnImpl ?? spawn;
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const exit = options.exit ?? ((code: number) => process.exit(code));

  const stdoutBroken = { value: false };
  const stderrBroken = { value: false };
  const onStdoutError = (): void => {
    stdoutBroken.value = true;
  };
  const onStderrError = (): void => {
    stderrBroken.value = true;
  };
  try {
    stdout.on('error', onStdoutError);
  } catch {
    // Non-stream test doubles do not need error handlers.
  }
  try {
    stderr.on('error', onStderrError);
  } catch {
    // Same for a stderr double.
  }

  let closed = false;
  let stopping = false;
  let child: ChildProcess;
  try {
    child = spawnImpl(request.wslExe, request.argv, {
      // Never `detached` here: this is the console-subsystem `wsl.exe`, and
      // DETACHED_PROCESS would let the default terminal open a visible window.
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildWslChildEnv(options.env ?? process.env),
    });
  } catch (error) {
    writeLine(stderr, `detached helper could not start the WSL launcher: ${String(error)}\n`);
    exit(127);
    return;
  }

  const spawned = typeof child.pid === 'number';
  const relay = (
    stream: NodeJS.ReadableStream | null | undefined,
    target: Writable,
    broken: { value: boolean },
  ): void => {
    if (stream === null || stream === undefined) return;
    stream.on('data', (chunk: Buffer | string) => {
      if (closed || broken.value) return;
      try {
        target.write(chunk);
      } catch {
        broken.value = true;
      }
    });
  };
  relay(child.stdout, stdout, stdoutBroken);
  relay(child.stderr, stderr, stderrBroken);

  const finish = (code: number): void => {
    if (closed) return;
    closed = true;
    stdin.off('data', onStdinData);
    exit(code);
  };

  const stop = (): void => {
    if (stopping || closed) return;
    stopping = true;
    try {
      child.kill();
    } catch {
      // A failing kill is reported by the child's eventual close; do not exit
      // early and pretend the child is gone.
    }
  };

  let commandBuffer = '';
  function onStdinData(chunk: Buffer | string): void {
    if (closed) return;
    commandBuffer += chunk.toString();
    if (commandBuffer.length > 4096) commandBuffer = commandBuffer.slice(-4096);
    let newline = commandBuffer.indexOf('\n');
    while (newline >= 0) {
      const line = commandBuffer.slice(0, newline).replace(/\r$/, '');
      commandBuffer = commandBuffer.slice(newline + 1);
      if (line === HELPER_STOP_COMMAND) stop();
      newline = commandBuffer.indexOf('\n');
    }
  }

  stdin.on('data', onStdinData);
  stdin.on('error', () => {
    // Parent pipe error: same as parent exit, keep the child alive.
  });
  stdin.on('end', () => {
    // Parent closed its end without STOP: that is Tray Quit, not a stop order.
    // The child's own close event ends this helper.
  });
  if (typeof (stdin as { resume?: () => void }).resume === 'function') {
    (stdin as { resume: () => void }).resume();
  }

  child.on('error', (error: NodeJS.ErrnoException) => {
    const message = `detached helper child error: ${error.code ?? error.message}\n`;
    if (!stderrBroken.value) writeLine(stderr, message);
    if (!spawned) finish(127);
  });
  child.once('close', (code: number | null) => {
    // The helper's exit code mirrors `wsl.exe`, which is how the parent keeps
    // its pre-exec startup-failure evidence. A signal-terminated child still
    // ends with a non-zero code.
    finish(code ?? 1);
  });
}
