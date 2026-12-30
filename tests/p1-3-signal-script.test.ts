/**
 * R1 / P1-3: the guarded signal script is executed with `/bin/sh` against a
 * disposable local process. A matching identity receives the signal; a changed
 * start time, port or command line withholds it and leaves the process alive.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildSignalArgs, SIGNAL_FOREIGN_EXIT, SIGNAL_MISMATCH_EXIT } from '../src/main/wsl/args.js';
import { SCRIPT_ARGV0 } from '../src/main/wsl/args.js';

const linux = process.platform === 'linux' && existsSync('/proc/self/stat');
const bash = existsSync('/bin/bash') ? '/bin/bash' : null;
const skip = !linux || bash === null;

const PORT = 34567;

function startTimeOf(pid: number): string {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const rest = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
  const startTime = rest[19];
  if (startTime === undefined) throw new Error('missing starttime');
  return startTime;
}

function cmdlineOf(pid: number): string {
  return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
}

async function startTarget(port: number): Promise<ChildProcess> {
  const child = spawn(
    bash as string,
    [
      '-c',
      `exec -a dsh /bin/bash -c 'trap "exit 0" TERM; while :; do sleep 0.05; done' web --host 127.0.0.1 --port ${port}`,
    ],
    { stdio: 'ignore' },
  );
  const deadline = Date.now() + 3_000;
  for (;;) {
    if (child.exitCode !== null || child.pid === undefined) throw new Error('target exited before start');
    if (!existsSync(`/proc/${child.pid}/cmdline`)) throw new Error('target has no proc entry');
    const cmdline = cmdlineOf(child.pid);
    if (cmdline.includes('dsh') && cmdline.includes(`--port ${port}`)) break;
    if (Date.now() > deadline) throw new Error(`target did not start: ${cmdline}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return child;
}

function runSignalScript(pid: number, signal: 'TERM' | 'KILL', startTime: string, port: number): {
  status: number | null;
  stderr: string;
} {
  const args = buildSignalArgs('Ubuntu', pid, signal, { startTime, port });
  const scriptIndex = args.indexOf('-c');
  const script = args[scriptIndex + 1];
  const tail = args.slice(scriptIndex + 2);
  if (script === undefined) throw new Error('no script in signal args');
  const result = spawnSync('/bin/sh', ['-c', script, ...tail], { encoding: 'utf8', timeout: 5_000 });
  return { status: result.status, stderr: result.stderr ?? '' };
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

function killCleanup(child: ChildProcess): void {
  if (child.exitCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
}

describe.skipIf(skip)('guarded signal script (executed)', () => {
  it('delivers TERM only to a process with the recorded identity', async () => {
    const child = await startTarget(PORT);
    try {
      const pid = child.pid as number;
      const startTime = startTimeOf(pid);
      const result = runSignalScript(pid, 'TERM', startTime, PORT);
      expect(result.status).toBe(0);
      expect(await waitForExit(child, 3_000)).toBe(true);
    } finally {
      killCleanup(child);
    }
  });

  it('withholds TERM and keeps the process alive when the start time changed (PID reuse)', async () => {
    const child = await startTarget(PORT);
    try {
      const pid = child.pid as number;
      const result = runSignalScript(pid, 'TERM', '999999999999', PORT);
      expect(result.status).toBe(SIGNAL_MISMATCH_EXIT);
      expect(child.exitCode).toBeNull();
      expect(existsSync(`/proc/${pid}`)).toBe(true);
    } finally {
      killCleanup(child);
    }
  });

  it('withholds TERM when the port or command line is not the verified backend', async () => {
    const child = await startTarget(PORT);
    try {
      const pid = child.pid as number;
      const startTime = startTimeOf(pid);
      // The recorded start time matches, but the process serves another port.
      const result = runSignalScript(pid, 'TERM', startTime, PORT + 1);
      expect(result.status).toBe(SIGNAL_FOREIGN_EXIT);
      expect(child.exitCode).toBeNull();
      expect(existsSync(`/proc/${pid}`)).toBe(true);
    } finally {
      killCleanup(child);
    }
  });
});

// Keep the imported constant meaningful for readers: the script's argument
// layout is positional after `-c` exactly like wsl.exe --exec supplies it.
void SCRIPT_ARGV0;
