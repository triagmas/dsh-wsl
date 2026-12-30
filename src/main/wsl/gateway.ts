/** Real `wsl.exe` gateway used by the Electron main process. */
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type {
  WslGateway,
  KeepaliveSession,
  ServerHandle,
  StartServerRequest,
  ExitInfo,
  InspectSharedRequest,
} from '../core/supervisor.js';
import { parseSharedDshReport } from '../core/dsh-locate.js';
import { ShellError } from '../core/supervisor.js';
import {
  encodeHelperRequest,
  HELPER_MODE_ENV,
  HELPER_REQUEST_ENV,
  HELPER_STOP_COMMAND,
  HELPER_USER_DATA_ENV,
  type HelperRequest,
} from './detached-helper.js';
import type { Logger } from '../core/logger.js';
import type { ProcessProbeOutcome, SignalOutcome } from './output.js';
import { parseDshVersion } from '../core/versions.js';
import { describeError } from '../core/diagnostics.js';
import { redactSecrets } from '../backend/urls.js';
import {
  BoundedByteBuffer,
  BoundedTextTail,
  decodeWslOutput,
  LineBuffer,
  parseDistroList,
  parsePidMarker,
  parseProcessProbe,
  parseRuntimeProbe,
  stripAnsi,
} from './output.js';
import {
  WSL_EXE,
  buildDistroProbeArgs,
  buildDshPathCheckArgs,
  buildDshVersionArgs,
  buildListDistrosArgs,
  buildPrepareIsolationArgs,
  buildFindKeepaliveArgs,
  buildFindPortOwnerArgs,
  buildKeepaliveArgs,
  buildKeepaliveProbeArgs,
  KEEPALIVE_PID_MARKER,
  buildProbeProcessArgs,
  buildResolveRuntimeArgs,
  buildSignalArgs,
  buildStartServerArgs,
  PROCESS_GONE_EXIT,
  SIGNAL_GONE_EXIT,
  SIGNAL_MISMATCH_EXIT,
  SIGNAL_FOREIGN_EXIT,
} from './args.js';
import { buildInspectArgs } from './inspect.js';
import {
  buildProbeManagedArgs,
  buildReadStartupLineArgs,
  parseManagedReport,
  parseStartupLineReport,
  type ManagedBackend,
} from './managed.js';

/**
 * Exit statuses the launch wrapper can return before `exec`: its own
 * validation failures (64-68, including unsafe existing profile permissions)
 * plus shell execution failures (126/127). Only these, when observed before any
 * PID marker, count as explicit startup failure evidence. Any other launcher
 * close (for example a disconnect or a close caused by `stop()`) is not proof
 * that the Linux backend never started.
 */
const WRAPPER_STARTUP_FAILURE_CODES = new Set([64, 65, 66, 67, 68, 126, 127]);

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
}

export interface DetachedLauncherConfig {
  /** GUI Electron executable used for the detached helper. */
  execPath?: string;
  /** Arguments before the helper payload (app root in dev, empty when packaged). */
  argsPrefix?: string[];
  /** The app's userData directory, so a helper never touches another profile. */
  userData?: string;
}

export interface WslGatewayOptions {
  log: Logger;
  wslExe?: string;
  spawnImpl?: typeof spawn;
  /**
   * GUI helper used to own app-owned `wsl.exe` children across Tray Quit.
   * Production passes the current Electron executable and its app path.
   */
  detachedLauncher?: DetachedLauncherConfig;
  /**
   * How long a killed WSL command gets to report its own exit; tests lower it so
   * the timeout path does not wait the production grace period.
   */
  timeouts?: {
    terminationGraceMs?: number;
    /** How long a keepalive must stay alive before it is reported as working. */
    keepaliveAliveMs?: number;
  };
}

/** Budget for reading the cgroup of the backend the app is attached to. */
const MANAGED_TIMEOUT_MS = 30_000;

/** Bounded process-output and backend-capture limits (R2 / P2-4). */
const MAX_COMMAND_CAPTURE_BYTES = 256 * 1024;
const MAX_ERROR_HINT_CHARS = 800;
const MAX_COLLECTED_LINES = 2000;
const MAX_COLLECTED_CHARS = 512 * 1024;
const MAX_STDERR_TAIL_CHARS = 4000;
const LINE_FEED_SLICE = 16 * 1024;

/** Redact first, then cap a UI hint to its newest `max` characters. */
function capHint(text: string, max = MAX_ERROR_HINT_CHARS): string | null {
  const redacted = redactSecrets(text).trim();
  if (redacted === '') return null;
  if (redacted.length <= max) return redacted;
  return `…${redacted.slice(-(max - 1))}`;
}

/**
 * Choose the stream an error hint should describe. If that stream's bounded
 * byte capture dropped earlier bytes, its first retained line can start in the
 * middle of a secret or command line whose identifying prefix is gone. Fail
 * closed on that fragment by dropping through the first newline before any
 * hint is built; complete lines after it are still redacted and reported.
 */
function safeCommandHintSource(result: CommandResult): { text: string; truncated: boolean } {
  if (result.stderr !== '') {
    return { text: result.stderr, truncated: result.stderrTruncated === true };
  }
  return { text: result.stdout, truncated: result.stdoutTruncated === true };
}

function boundedCommandText(result: CommandResult): string {
  const source = safeCommandHintSource(result);
  if (!source.truncated) return source.text;
  const newline = source.text.indexOf('\n');
  return newline < 0 ? '' : source.text.slice(newline + 1);
}

function lastLinesHint(result: CommandResult, max = MAX_ERROR_HINT_CHARS): string | null {
  return capHint(boundedCommandText(result).split(/\r?\n/).slice(-2).join(' '), max);
}

function wholeHint(result: CommandResult): string | null {
  return capHint(boundedCommandText(result));
}

function lastLineHint(result: CommandResult, max = MAX_ERROR_HINT_CHARS): string | null {
  const text = boundedCommandText(result).trim();
  if (text === '') return null;
  return capHint(text.split('\n').pop() ?? '', max);
}

/**
 * How long to wait for a killed WSL command to report its own exit.
 *
 * A timeout is not proof that the Linux side is gone, so the app keeps waiting
 * for `close` instead of assuming the process stopped.
 */
const TERMINATION_GRACE_MS = 15_000;

/**
 * How long a new keepalive must survive before it counts as started.
 *
 * `exit` arrives asynchronously, so returning the pid immediately would let the
 * supervisor log "the distribution is kept open" for a session that is already
 * gone.
 */
const KEEPALIVE_ALIVE_MS = 750;

/** Did the child survive its first moments, or exit (or fail to start) instead? */
function staysAlive(child: ChildProcess, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(false);
      return;
    }
    const onExit = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      resolve(true);
    }, ms);
    child.once('exit', onExit);
  });
}

export function createWslGateway(options: WslGatewayOptions): WslGateway {
  const wslExe = options.wslExe ?? WSL_EXE;
  const spawnImpl = options.spawnImpl ?? spawn;
  const terminationGraceMs = options.timeouts?.terminationGraceMs ?? TERMINATION_GRACE_MS;
  const keepaliveAliveMs = options.timeouts?.keepaliveAliveMs ?? KEEPALIVE_ALIVE_MS;
  const helperExecPath = options.detachedLauncher?.execPath ?? process.execPath;
  const helperArgsPrefix = options.detachedLauncher?.argsPrefix ?? [];
  const helperUserData = options.detachedLauncher?.userData;

  /**
   * Spawn the detached GUI helper that owns one hidden `wsl.exe` child.
   *
   * The helper is a GUI Electron process, so `detached: true` on it cannot open
   * a console. The console child itself is spawned by the helper without
   * `detached` and with `windowsHide`, preserving CREATE_NO_WINDOW.
   */
  const spawnHelper = (request: HelperRequest): ChildProcessWithoutNullStreams => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      WSL_UTF8: '1',
      [HELPER_MODE_ENV]: '1',
      [HELPER_REQUEST_ENV]: encodeHelperRequest(request),
    };
    if (helperUserData !== undefined) env[HELPER_USER_DATA_ENV] = helperUserData;
    return spawnImpl(helperExecPath, helperArgsPrefix, {
      windowsHide: true,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    }) as unknown as ChildProcessWithoutNullStreams;
  };

  const stopHelper = (child: ChildProcessWithoutNullStreams): void => {
    try {
      child.stdin.write(`${HELPER_STOP_COMMAND}\n`);
      child.stdin.end();
    } catch {
      // The helper may already be gone; the fallback kill still applies.
    }
    try {
      child.kill();
    } catch {
      // A failing kill is not proof of exit; the caller only uses this during cleanup.
    }
  };

  const run = (args: string[], timeoutMs: number): Promise<CommandResult> =>
    new Promise((resolve, reject) => {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawnImpl(wslExe, args, {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        }) as unknown as ChildProcessWithoutNullStreams;
      } catch (error) {
        reject(error);
        return;
      }
      const stdoutBuffer = new BoundedByteBuffer(MAX_COMMAND_CAPTURE_BYTES);
      const stderrBuffer = new BoundedByteBuffer(MAX_COMMAND_CAPTURE_BYTES);
      let settled = false;
      let timedOut = false;
      let graceTimer: NodeJS.Timeout | undefined;
      const timer = setTimeout(() => {
        if (settled) return;
        // The budget expired: kill and then wait for the process to report its own
        // exit, so a caller can tell "gone" from "still running" (review R02).
        timedOut = true;
        try {
          child.kill();
        } catch {
          // A failing kill is not an exit either; the grace timer below decides.
        }
        graceTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(
            new ShellError(
              'unexpected',
              'A WSL command timed out and did not confirm its exit.',
              'The distribution may be unresponsive. The process was not confirmed to have stopped.',
            ),
          );
        }, terminationGraceMs);
      }, timeoutMs);

      child.stdout.on('data', (chunk: Buffer) => stdoutBuffer.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => stderrBuffer.push(chunk));
      child.once('error', (error: NodeJS.ErrnoException) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (graceTimer !== undefined) clearTimeout(graceTimer);
        if (error.code === 'ENOENT') {
          reject(
            new ShellError(
              'wsl-missing',
              'Windows Subsystem for Linux (wsl.exe) was not found.',
              'Install WSL with "wsl --install" and restart Windows, then relaunch this app.',
            ),
          );
          return;
        }
        reject(error);
      });
      child.once('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (graceTimer !== undefined) clearTimeout(graceTimer);
        const droppedBytes = stdoutBuffer.droppedBytes + stderrBuffer.droppedBytes;
        if (droppedBytes > 0) {
          options.log.warn(
            `WSL command output truncated: dropped ${droppedBytes} earlier bytes (capture is bounded to ${MAX_COMMAND_CAPTURE_BYTES} bytes per stream)`,
          );
        }
        if (timedOut) {
          reject(
            new ShellError('unexpected', 'A WSL command timed out.', 'The distribution may be unresponsive.'),
          );
          return;
        }
        resolve({
          code,
          stdout: stripAnsi(decodeWslOutput(stdoutBuffer.toBuffer())),
          stderr: stripAnsi(decodeWslOutput(stderrBuffer.toBuffer())),
          stdoutTruncated: stdoutBuffer.droppedBytes > 0,
          stderrTruncated: stderrBuffer.droppedBytes > 0,
        });
      });
    });

  const ensureSuccess = (result: CommandResult, message: string): CommandResult => {
    if (result.code !== 0) {
      const detail = lastLinesHint(result);
      throw new ShellError('unexpected', message, detail);
    }
    return result;
  };

  return {
    async listDistros() {
      const result = await run(buildListDistrosArgs(), 30_000);
      if (result.code !== 0) {
        throw new ShellError(
          'wsl-missing',
          'WSL did not report any distributions.',
          wholeHint(result) ?? 'Run "wsl --install" and try again.',
        );
      }
      return parseDistroList(result.stdout);
    },

    async ensureDistro(distro) {
      try {
        ensureSuccess(await run(buildDistroProbeArgs(distro), 60_000), `Could not start the WSL distribution "${distro}".`);
      } catch (error) {
        if (error instanceof ShellError && error.code === 'unexpected') {
          throw new ShellError(
            'distro-missing',
            `Could not start the WSL distribution "${distro}".`,
            error.hint ?? 'Open the distribution once in Windows Terminal and try again.',
          );
        }
        throw error;
      }
      options.log.info(`wsl distribution ready: ${distro}`);
    },

    async prepareIsolation(distro, root) {
      const result = await run(buildPrepareIsolationArgs(distro, root), 30_000);
      if (result.code !== 0) {
        throw new ShellError(
          'unexpected',
          'The isolated backend environment could not be created inside WSL.',
          lastLinesHint(result) ?? 'Check permissions of the runtime root in Settings.',
        );
      }
      options.log.info(`isolated environment ready: ${result.stdout.trim().split('\n').pop() ?? root}`);
    },

    async resolveRuntime(distro, override, isolationRoot) {
      const result = await run(buildResolveRuntimeArgs(distro, isolationRoot, override), 30_000);
      const probe = parseRuntimeProbe(result.stdout);
      if (probe.nodePath !== null) options.log.info(`node runtime: ${probe.nodePath}`);
      if (probe.legacyRuntimePresent) {
        options.log.info('an older private runtime/bin exists in the isolated root; it is not used any more');
      }

      if (override !== null) {
        const check = await run(buildDshPathCheckArgs(distro, override), 20_000);
        if (check.code === 0) {
          options.log.info(`dsh (configured): ${override}`);
          return {
            dshPath: override,
            nodePath: probe.nodePath,
            canonicalRoot: probe.rootPath,
            source: 'custom',
            legacyRuntimePresent: probe.legacyRuntimePresent,
          };
        }
        throw new ShellError(
          'dsh-missing',
          `The configured DeepSeek Harness path is not executable: ${override}`,
          'Update the path in Settings, or clear it to use the installation your WSL terminal uses.',
        );
      }

      if (probe.dshPath === null) {
        throw new ShellError(
          'dsh-missing',
          'DeepSeek Harness CLI (dsh) was not found inside the WSL distribution.',
          'Install it in that distribution the usual way (for example "npm install -g @deepseek-ai/dsh"), or set its absolute path in Settings. DSH WSL runs the installation that already exists and never installs a private copy.',
        );
      }
      const check = await run(buildDshPathCheckArgs(distro, probe.dshPath), 20_000);
      if (check.code !== 0) {
        throw new ShellError('dsh-missing', 'The detected DeepSeek Harness CLI is not executable.', 'Set the executable path in Settings.');
      }
      options.log.info(`dsh resolved: ${probe.dshPath} (source=${probe.source ?? 'unknown'})`);
      if (probe.rootPath !== null) options.log.info(`isolated data root (canonical): ${probe.rootPath}`);
      return {
        dshPath: probe.dshPath,
        nodePath: probe.nodePath,
        canonicalRoot: probe.rootPath,
        source: probe.source,
        legacyRuntimePresent: probe.legacyRuntimePresent,
      };
    },

    startServer(request: StartServerRequest): ServerHandle {
      const argv = buildStartServerArgs(request);
      options.log.info(`starting backend: ${argv.slice(0, 4).join(' ')} (port=${request.port})`);
      const child = spawnHelper({ kind: 'launcher', wslExe, argv });

      // Node also emits `error` for an already-spawned child (for example a
      // failed kill). Only a child that never got a PID is a confirmed spawn
      // failure; a post-spawn error must leave the launcher lifecycle to the
      // real close event and never mark cleanup as proven.
      const spawned = typeof child.pid === 'number';
      const collected: string[] = [];
      let collectedChars = 0;
      let droppedLines = 0;
      let droppedChars = 0;
      let warnedOverflow = false;
      const listeners = new Set<(line: string) => void>();
      const stdoutBuffer = new LineBuffer();
      const stderrBuffer = new LineBuffer();
      const stderrTail = new BoundedTextTail(MAX_STDERR_TAIL_CHARS, 'stderr');
      let resolvePid: (pid: number | null) => void = () => undefined;
      const pidPromise = new Promise<number | null>((resolve) => {
        resolvePid = resolve;
      });
      let pidSettled = false;

      const noteTruncated = (reason: string): void => {
        if (warnedOverflow) return;
        warnedOverflow = true;
        options.log.warn(`backend output truncated (${reason}); bounds applied`);
      };

      const emit = (line: string): void => {
        if (line === '') return;
        if (line.includes('[truncated ')) noteTruncated('line length');
        collected.push(line);
        collectedChars += line.length + 1;
        while (collected.length > MAX_COLLECTED_LINES || collectedChars > MAX_COLLECTED_CHARS) {
          const removed = collected.shift();
          if (removed === undefined) break;
          collectedChars -= removed.length + 1;
          droppedLines += 1;
          droppedChars += removed.length + 1;
        }
        if (droppedLines > 0) noteTruncated('collected line count/size');
        if (!pidSettled) {
          const marker = parsePidMarker(line);
          if (marker !== null) {
            pidSettled = true;
            resolvePid(marker);
          }
        }
        for (const listener of listeners) listener(line);
      };

      const feed = (buffer: LineBuffer, chunk: string, render: (line: string) => string): void => {
        for (let offset = 0; offset < chunk.length; offset += LINE_FEED_SLICE) {
          for (const line of buffer.push(chunk.slice(offset, offset + LINE_FEED_SLICE))) emit(render(line));
        }
      };

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        feed(stdoutBuffer, chunk, (line) => stripAnsi(line));
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderrTail.push(chunk);
        feed(stderrBuffer, chunk, (line) => `[stderr] ${stripAnsi(line)}`);
      });

      // The child `close` event reports the Windows `wsl.exe` launcher's
      // lifecycle, including a close caused by `stop()` killing it. It is not a
      // Linux PID probe: proof about the backend comes only from `probeProcess`.
      const exited = new Promise<ExitInfo>((resolve) => {
        // Keep this listener attached: a child can report more than one
        // non-fatal error (for example a failed kill) while it is still alive.
        child.on('error', (error: NodeJS.ErrnoException) => {
          if (spawned) {
            options.log.error(`backend child error after spawn: ${error.code ?? error.message}`);
            // The child may still be running and can still announce a PID or
            // close later; this error is not proof of a failed launch.
            return;
          }
          if (pidSettled) {
            options.log.error(`backend spawn failed: ${error.code ?? error.message}`);
            return;
          }
          pidSettled = true;
          resolvePid(null);
          options.log.error(`backend spawn failed: ${error.code ?? error.message}`);
          resolve({ code: null, signal: null, startupFailed: true });
        });
        child.once('close', (code, signal) => {
          // Flush buffered output first so a PID marker in the final partial
          // line is still recognised before the missing-marker path runs.
          for (const line of stdoutBuffer.flush()) emit(stripAnsi(line));
          for (const line of stderrBuffer.flush()) emit(`[stderr] ${stripAnsi(line)}`);
          if (stderrTail.droppedChars > 0) noteTruncated('stderr tail');
          const startupFailed =
            !pidSettled && code !== null && WRAPPER_STARTUP_FAILURE_CODES.has(code);
          if (!pidSettled) {
            pidSettled = true;
            resolvePid(null);
          }
          resolve({
            code: code ?? null,
            signal: signal ?? null,
            ...(startupFailed ? { startupFailed: true } : {}),
          });
        });
      });

      // Keep the helper out of the parent's event loop. It stays alive after
      // Tray Quit because it was spawned detached; parent exit closes the pipes
      // and the helper keeps draining the hidden WSL child.
      child.unref();

      return {
        pid: pidPromise,
        lines: () => {
          const lines = [...collected];
          if (droppedLines > 0) {
            lines.unshift(
              `[output truncated: dropped ${droppedLines} earlier lines (${droppedChars} chars)]`,
            );
          }
          return lines;
        },
        onLine(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        exited,
        async stop() {
          // Ask the helper to terminate its hidden WSL launcher. The Linux
          // backend process is not proven exited by this call or by the
          // launcher's later close event.
          if (child.exitCode !== null || child.signalCode !== null) return;
          try {
            child.stdin.write(`${HELPER_STOP_COMMAND}\n`);
            child.stdin.end();
          } catch {
            // Fall through to the bounded wait and kill fallback below.
          }
          let timedOut = false;
          let timer: NodeJS.Timeout | undefined;
          try {
            await Promise.race([
              exited,
              new Promise<void>((resolve) => {
                timer = setTimeout(() => {
                  timedOut = true;
                  resolve();
                }, 3_000);
                timer.unref?.();
              }),
            ]);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
          if (timedOut) {
            try {
              child.kill();
            } catch {
              // Best effort only; the launcher close is still awaited by the caller.
            }
          }
        },
        stderrTail: () => stderrTail.toString(),
      };
    },

    async probeManagedBackend(request: { distro: string; pid: number }): Promise<ManagedBackend> {
      const result = await run(buildProbeManagedArgs(request), MANAGED_TIMEOUT_MS);
      const managed = parseManagedReport(`${result.stdout}\n${result.stderr}`);
      if (result.code !== 0) {
        options.log.warn(`the backend manager could not be identified (code=${result.code ?? 'null'})`);
        // Not identifying the manager is not the same as "no manager": treat it as
        // one more obstacle the owner has to remove by hand (`scope: 'none'`).
        return managed;
      }
      if (managed.scope === 'none') {
        options.log.info('the attached backend was not started by a systemd unit');
      } else {
        options.log.info(`the attached backend belongs to ${managed.unit} (${managed.scope} scope)`);
      }
      return managed;
    },

    async readManagedStartupLine(request: {
      distro: string;
      scope: 'system' | 'user';
      unit: string;
      invocationId: string;
    }): Promise<string | null> {
      const result = await run(buildReadStartupLineArgs(request), MANAGED_TIMEOUT_MS);
      const line = parseStartupLineReport(`${result.stdout}\n${result.stderr}`);
      if (result.code !== 0) {
        options.log.warn(`the launch line of ${request.unit} could not be read (code=${result.code ?? 'null'})`);
        return null;
      }
      // The line itself carries the launch token: never log it, only whether it
      // was found.
      if (line === null) {
        options.log.info(`no launch line was found in the journal of ${request.unit}`);
        return null;
      }
      options.log.info(`read the launch line of ${request.unit} from its journal`);
      return line;
    },

    async inspectSharedDsh(request: InspectSharedRequest) {
      const result = await run(
        buildInspectArgs({
          distro: request.distro,
          appRoot: request.appRoot,
          dshPath: request.dshPath,
          nodePath: request.nodePath,
          ownPid: request.ownPid,
        }),
        45_000,
      );
      const report = parseSharedDshReport(`${result.stdout}\n${result.stderr}`);
      if (result.code !== 0) {
        options.log.warn(`DeepSeek Harness inspection failed (code=${result.code ?? 'null'})`);
      }
      if (report.installation !== null) {
        options.log.info(
          `dsh installation: ${report.installation.path} (${report.installation.version ?? 'unknown'}, ` +
            `${report.installation.manager}, prefix=${report.installation.prefix ?? 'unknown'}, ` +
            `writable=${report.installation.writable ? 'yes' : 'no'})`,
        );
      }
      return report;
    },

    async dshVersion(distro: string, dshPath: string, nodePath: string | null = null): Promise<string | null> {
      const result = await run(buildDshVersionArgs(distro, dshPath, nodePath), 15_000);
      if (result.code !== 0) {
        options.log.warn(`dsh --version did not report a version (code=${result.code ?? 'null'})`);
        // One stderr line is enough to tell a missing runtime from a bad CLI.
        const tail = lastLineHint(result, 300);
        if (tail !== null) {
          options.log.debug(`dsh --version output: ${tail}`);
        }
        return null;
      }
      const parsed = parseDshVersion(`${result.stdout}\n${result.stderr}`);
      if (parsed === null) options.log.warn('dsh --version output was not recognised');
      return parsed;
    },

    async probeProcess(distro: string, pid: number): Promise<ProcessProbeOutcome> {
      try {
        const result = await run(buildProbeProcessArgs(distro, pid), 10_000);
        if (result.code === PROCESS_GONE_EXIT) return { status: 'gone' };
        if (result.code !== 0) {
          options.log.warn(`process probe for pid ${pid} failed (code=${result.code ?? 'null'})`);
          return { status: 'unknown', reason: `process probe exited with code ${result.code ?? 'null'}` };
        }
        const probe = parseProcessProbe(result.stdout);
        if (probe === null) {
          options.log.warn(`process probe for pid ${pid} produced an unrecognised report`);
          return { status: 'unknown', reason: 'process probe output was not recognised' };
        }
        return { status: 'present', probe };
      } catch (error) {
        options.log.warn(`process probe for pid ${pid} failed: ${describeError(error)}`);
        return { status: 'unknown', reason: describeError(error) };
      }
    },

    async findPortOwner(distro: string, port: number, nodePath: string | null): Promise<number | null> {
      if (nodePath === null) return null;
      let args: string[];
      try {
        args = buildFindPortOwnerArgs(distro, nodePath, port);
      } catch {
        // An unusable node path is not a listener fact; the caller keeps its
        // normal collision handling.
        return null;
      }
      const result = await run(args, 10_000);
      if (result.code !== 0) return null;
      const pid = Number(result.stdout.trim());
      return Number.isInteger(pid) && pid > 1 ? pid : null;
    },

    async ensureKeepalive(distro: string, nodePath: string | null): Promise<KeepaliveSession | null> {
      if (nodePath !== null) {
        try {
          const found = await run(buildFindKeepaliveArgs(distro, nodePath), 10_000);
          const pid = Number(found.stdout.trim());
          if (found.code === 0 && Number.isInteger(pid) && pid > 1) {
            options.log.debug(`distribution keepalive already running (linuxPid=${pid})`);
            return { linuxPid: pid, windowsPid: null };
          }
        } catch {
          // An unusable runtime must not stop the keepalive: the session below
          // is the part that matters, and a duplicate one is harmless.
        }
      }
      let child: ChildProcessWithoutNullStreams | null = null;
      try {
        const argv = buildKeepaliveArgs(distro);
        const helper = spawnHelper({ kind: 'keepalive', wslExe, argv });
        child = helper;
        const pid = helper.pid ?? null;
        if (pid === null) {
          options.log.warn('could not hold the distribution open: helper reported no process id');
          return null;
        }
        // A failed creation (a missing helper or wsl.exe, for example) arrives
        // as an asynchronous `error` event. Without a listener Node treats it as
        // an uncaught exception, and the app's fatal handler would exit over a
        // best-effort keepalive.
        helper.on('error', (error: unknown) => {
          options.log.warn(`could not hold the distribution open: ${describeError(error)}`);
        });
        const linuxPid = await new Promise<number | null>((resolve) => {
          let buffer = '';
          let settled = false;
          const finish = (value: number | null): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            helper.stdout.off('data', onData);
            helper.off('close', onClose);
            resolve(value);
          };
          const onData = (chunk: Buffer | string): void => {
            buffer += chunk.toString();
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? '';
            for (const line of lines) {
              const cleaned = stripAnsi(line).trim();
              const match = /^(\S+) (\d+)$/.exec(cleaned);
              if (match !== null && match[1] === KEEPALIVE_PID_MARKER) {
                const found = Number(match[2]);
                if (Number.isInteger(found) && found > 1 && found <= 4_194_304) {
                  finish(found);
                  return;
                }
              }
            }
          };
          const onClose = (): void => finish(null);
          const timer = setTimeout(() => finish(null), keepaliveAliveMs);
          helper.stdout.on('data', onData);
          helper.once('close', onClose);
        });
        if (linuxPid === null) {
          stopHelper(child);
          options.log.warn('the distribution keepalive did not announce its Linux process; reaped its helper');
          return null;
        }
        if (!(await staysAlive(child, keepaliveAliveMs))) {
          stopHelper(child);
          options.log.warn('the distribution keepalive exited immediately; the backend may be powered off');
          return null;
        }
        // Keep draining any late output so a broken parent pipe can never block
        // the keepalive's hidden WSL client.
        child.stdout.resume();
        child.stderr.resume();
        child.on('exit', (code, signal) => {
          options.log.warn(
            `the distribution keepalive exited (linuxPid=${linuxPid}, code=${code ?? 'null'}, signal=${signal ?? 'null'}); ` +
              'WSL2 powers a distribution off about ten seconds after its last client exits',
          );
        });
        child.unref();
        options.log.info(
          `holding the WSL distribution open while its backend runs outside the app (linuxPid=${linuxPid}, windowsPid=${pid})`,
        );
        return { linuxPid, windowsPid: pid };
      } catch (error) {
        if (child !== null) stopHelper(child);
        options.log.warn(`could not hold the distribution open: ${describeError(error)}`);
        return null;
      }
    },

    async isKeepaliveAlive(distro: string, nodePath: string | null, linuxPid: number): Promise<boolean> {
      if (nodePath === null) return false;
      try {
        const result = await run(buildKeepaliveProbeArgs(distro, nodePath, linuxPid), 10_000);
        return result.code === 0 && Number(result.stdout.trim()) === linuxPid;
      } catch (error) {
        options.log.debug(`keepalive probe failed: ${describeError(error)}`);
        return false;
      }
    },

    async signal(distro, pid, signal, identity): Promise<SignalOutcome> {
      try {
        const result = await run(buildSignalArgs(distro, pid, signal, identity), 10_000);
        switch (result.code) {
          case 0:
            return { status: 'delivered' };
          case SIGNAL_GONE_EXIT:
            return { status: 'gone' };
          case SIGNAL_MISMATCH_EXIT:
          case SIGNAL_FOREIGN_EXIT:
            options.log.warn(`signal ${signal} to pid ${pid} was withheld: process identity did not match`);
            return { status: 'mismatch' };
          default:
            options.log.warn(`signal ${signal} to pid ${pid} was not delivered (code=${result.code ?? 'null'})`);
            return { status: 'error', message: `signal ${signal} to pid ${pid} failed (code=${result.code ?? 'null'})` };
        }
      } catch (error) {
        options.log.warn(`signal ${signal} to pid ${pid} failed: ${describeError(error)}`);
        return { status: 'error', message: describeError(error) };
      }
    },
  };
}
