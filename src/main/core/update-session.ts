/**
 * R1 / P1-1: the update session gate.
 *
 * One object serializes the update flow: the window gets a confirmation id with
 * its probe, a run must carry that id and command list, settings saves and
 * supervisor operations are held off while it runs, and any change to the full
 * target snapshot between the probe and the run refuses the run before the
 * supervisor is paused or anything is stopped/run.
 *
 * Pure orchestration: all side effects arrive through injected callbacks, so the
 * whole race surface is unit-testable without Electron, WSL or a console.
 */
import type { UpdateProbe, UpdateRunRequest, UpdateRunResult } from '../../shared/types.js';
import { asCommandList, buildUpdateResult, sameCommands } from './update-console.js';
import { buildUpdateProbe, diffUpdateTarget, updateTargetId } from './update-target.js';
import type { UpdateProbeData, UpdateTargetSnapshot } from './update-target.js';

export type { UpdateProbeData } from './update-target.js';
export type { UpdateRunRequest } from '../../shared/types.js';

const CONFIRMATION_ID = /^[a-f0-9]{64}$/;

/** Validate the IPC payload: only an id plus the rendered command list. */
export function asUpdateRunRequest(value: unknown): UpdateRunRequest | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const confirmationId = record.confirmationId;
  if (typeof confirmationId !== 'string' || !CONFIRMATION_ID.test(confirmationId)) return null;
  const commands = asCommandList(record.commands);
  if (commands === null) return null;
  return { confirmationId, commands };
}

export interface UpdateConsoleArtifact {
  script: string;
  logPath: string;
}

export interface UpdateSessionDeps {
  /** Read-only capture of the current full target; `force` bypasses version cache. */
  capture(force: boolean): Promise<{ snapshot: UpdateTargetSnapshot; probe: UpdateProbeData }>;
  /** Build the console script from the snapshot's commands and launch values only. */
  prepareRun(snapshot: UpdateTargetSnapshot): UpdateConsoleArtifact | null;
  /** Pause the supervisor and stop its backend, verifying the snapshot identity. */
  suspend(snapshot: UpdateTargetSnapshot): Promise<void>;
  /** Resume the supervisor after the run, whatever the outcome. */
  resume(): Promise<void>;
  /** Run the visible console script; resolves with its exit code. */
  runConsole(snapshot: UpdateTargetSnapshot, script: string): Promise<{ code: number | null }>;
  /** Read the version of the exact executable in the snapshot (or `null`). */
  inspectAfter(snapshot: UpdateTargetSnapshot): Promise<string | null>;
  /** Supervisor lifecycle state after the run, for the result message. */
  backendState(): string | null;
  log?(message: string): void;
}

export class UpdateSession {
  private presented: UpdateTargetSnapshot | null = null;
  private running = false;
  private externalOps = 0;
  private idleWaiters: (() => void)[] = [];

  constructor(private readonly deps: UpdateSessionDeps) {}

  /** Capture a probe and remember the snapshot the owner is looking at. */
  async probe(force: boolean): Promise<UpdateProbe> {
    const captured = await this.deps.capture(force);
    if (!this.running) this.presented = captured.snapshot;
    return buildUpdateProbe(captured.snapshot, captured.probe);
  }

  /**
   * Run a confirmed snapshot, or reject before any side effect.
   *
   * The order matters: payload and confirmation are checked first, then any
   * settings save already in flight is allowed to finish, then the live target is
   * re-captured and compared field by field. Only an identical target reaches
   * `suspend`; only a successful suspend reaches the console.
   */
  async run(value: unknown): Promise<UpdateRunResult> {
    if (this.running) throw new Error('A console update is already running.');
    this.running = true;
    try {
      const request = asUpdateRunRequest(value);
      if (request === null) throw new Error('the window did not send a usable update request');
      const confirmed = this.presented;
      if (confirmed === null || request.confirmationId !== updateTargetId(confirmed)) {
        throw new Error('the update window is out of date; check it again');
      }
      if (!sameCommands(request.commands, confirmed.commands)) {
        throw new Error('the update window is out of date; check it again');
      }
      const installation = confirmed.installation;
      if (
        !confirmed.runInConsole ||
        confirmed.commands.length === 0 ||
        installation === null ||
        confirmed.dshPath === null ||
        confirmed.targetVersion === null
      ) {
        throw new Error('these commands cannot run in one console');
      }

      // A settings save that started before this click is not a race: let it
      // finish, then re-capture and compare the target it produced.
      await this.waitExternalIdle();
      const current = await this.deps.capture(false);
      const difference = diffUpdateTarget(confirmed, current.snapshot);
      if (difference !== null) {
        this.presented = null;
        throw new Error(`the update window is out of date (${difference ?? 'target changed'}); check it again`);
      }
      this.presented = null;

      const artifact = this.deps.prepareRun(confirmed);
      if (artifact === null) throw new Error('the update script could not be built');
      this.deps.log?.(`console update: ${confirmed.commands.length} command(s), log ${artifact.logPath}`);

      let code: number | null = null;
      let suspendAttempted = false;
      try {
        suspendAttempted = true;
        await this.deps.suspend(confirmed);
        ({ code } = await this.deps.runConsole(confirmed, artifact.script));
      } finally {
        if (suspendAttempted) {
          try {
            await this.deps.resume();
          } catch (error) {
            this.deps.log?.(`the supervisor did not resume after the console update: ${describe(error)}`);
          }
        }
      }

      const after = await this.deps.inspectAfter(confirmed);
      const result = buildUpdateResult({
        code,
        logPath: artifact.logPath,
        before: confirmed.installedVersion,
        after,
        target: confirmed.targetVersion,
        installation,
        // Only the supervisor knows whether the backend is actually back.
        backend: this.deps.backendState(),
      });
      this.deps.log?.(
        `console update finished: code=${code ?? 'null'} success=${result.success} installed=${result.installed ?? 'unknown'} backend=${this.deps.backendState() ?? 'unknown'}`,
      );
      return result;
    } finally {
      this.running = false;
    }
  }

  /**
   * Serialize a settings save against the update run.
   *
   * A save started before the run finishes first and the run then sees the new
   * config; a save requested during the run is refused outright.
   */
  async withSettings<T>(operation: () => Promise<T>): Promise<T> {
    if (this.running) throw new Error('An update is running; settings cannot be changed until it finishes.');
    return await this.withExternalOp(operation);
  }

  /** Serialize a supervisor operation (restart/retry/authorize) against the run. */
  async withSupervisorOp<T>(operation: () => Promise<T>): Promise<T> {
    if (this.running) throw new Error('An update is running; backend operations are blocked until it finishes.');
    return await this.withExternalOp(operation);
  }

  private async withExternalOp<T>(operation: () => Promise<T>): Promise<T> {
    this.externalOps += 1;
    try {
      return await operation();
    } finally {
      this.externalOps -= 1;
      if (this.externalOps === 0) {
        for (const wake of this.idleWaiters.splice(0)) wake();
      }
    }
  }

  private async waitExternalIdle(): Promise<void> {
    while (this.externalOps > 0) {
      await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
    }
  }
}

function describe(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}
