/**
 * R1 / P1-1: the immutable target a console update was confirmed against.
 *
 * The update window renders one probe and the owner confirms that view. Holding
 * only the command strings is not enough: the same install line can target a
 * different distribution, manager prefix, executable, backend process or launch
 * environment. Every fact the run depends on is captured here, frozen, and
 * identified by a SHA-256 digest of its canonical form.
 *
 * Pure module: no fs, no Electron, no process spawning.
 */
import { createHash } from 'node:crypto';
import type { UpdateProbe } from '../../shared/types.js';
import type { AppConfig } from '../../shared/types.js';
import type { DshInstallation, SharedDshReport } from './dsh-locate.js';
import type { ManualUpdatePlan } from './manual-update.js';

export interface UpdateBackendIdentity {
  /**
   * `unconfirmed` means a saved app-owned record exists for this target, but
   * its process could not be verified yet. It names the recorded process so a
   * stale window cannot silently become "no backend"; it never authorizes a
   * pause or a console run.
   */
  kind: 'owned' | 'attached' | 'unconfirmed' | 'none';
  /** Distribution the backend runs in. */
  distro: string;
  pid: number | null;
  /** `/proc/<pid>/stat` field 22 at launch/attach time. */
  startTime: string | null;
  /** Port the backend serves on (may be a fallback port). */
  port: number;
  unit: { scope: 'system' | 'user'; name: string } | null;
}

export interface UpdateLaunchParameters {
  port: number;
  workspace: string;
  configuredDshPath: string | null;
  nodePath: string | null;
  isolateEnvironment: boolean;
  runtimeRoot: string;
  presetId: AppConfig['presetId'];
}

export interface UpdateTargetSnapshot {
  readonly distro: string;
  readonly dshPath: string | null;
  readonly dshRealPath: string | null;
  readonly manager: DshInstallation['manager'];
  readonly managerPath: string | null;
  readonly prefix: string | null;
  readonly packageDir: string | null;
  readonly writable: boolean;
  readonly installedVersion: string | null;
  readonly targetVersion: string | null;
  readonly backend: Readonly<UpdateBackendIdentity>;
  readonly commands: readonly string[];
  readonly runInConsole: boolean;
  readonly launch: Readonly<UpdateLaunchParameters>;
  /** Frozen copy of the provenance used to build commands and rollback. */
  readonly installation: Readonly<DshInstallation> | null;
}

export interface UpdateTargetInput {
  distro: string;
  config: AppConfig;
  installation: DshInstallation | null;
  target: string | null;
  plan: ManualUpdatePlan;
  backend: UpdateBackendIdentity;
  nodePath: string | null;
}

export type UpdateProbeData = Omit<UpdateProbe, 'confirmationId'>;

function freezeCopy<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const item of value) freezeCopy(item);
    return Object.freeze(value) as T;
  }
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value as Record<string, unknown>)) freezeCopy(child);
    return Object.freeze(value) as T;
  }
  return value;
}

function cloneInstallation(installation: DshInstallation | null): DshInstallation | null {
  if (installation === null) return null;
  return {
    ...installation,
    foreignPids: [...installation.foreignPids],
  };
}

export function buildUpdateTargetSnapshot(input: UpdateTargetInput): UpdateTargetSnapshot {
  const installation = cloneInstallation(input.installation);
  const snapshot: UpdateTargetSnapshot = {
    distro: input.distro,
    dshPath: installation?.path ?? null,
    dshRealPath: installation?.realPath ?? null,
    manager: installation?.manager ?? 'unknown',
    managerPath: installation?.managerPath ?? null,
    prefix: installation?.prefix ?? null,
    packageDir: installation?.packageDir ?? null,
    writable: installation?.writable ?? false,
    installedVersion: installation?.version ?? null,
    targetVersion: input.target,
    backend: {
      kind: input.backend.kind,
      distro: input.backend.distro,
      pid: input.backend.pid,
      startTime: input.backend.startTime,
      port: input.backend.port,
      unit: input.backend.unit === null ? null : { ...input.backend.unit },
    },
    commands: [...input.plan.commands],
    runInConsole: input.plan.runInConsole,
    launch: {
      port: input.config.port,
      workspace: input.config.workspace,
      configuredDshPath: input.config.dshPath,
      nodePath: input.nodePath,
      isolateEnvironment: input.config.isolateEnvironment,
      runtimeRoot: input.config.runtimeRoot,
      presetId: input.config.presetId,
    },
    installation,
  };
  return freezeCopy(snapshot);
}

/** Canonical JSON with sorted object keys; arrays keep their order. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonical(item));
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      result[key] = canonical((value as Record<string, unknown>)[key]);
    }
    return result;
  }
  return value;
}

/** The confirmation identity: SHA-256 of the complete canonical snapshot. */
export function updateTargetId(snapshot: UpdateTargetSnapshot): string {
  return createHash('sha256').update(JSON.stringify(canonical(snapshot))).digest('hex');
}

function diffValue(left: unknown, right: unknown, path: string): string | null {
  if (Object.is(left, right)) return null;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') {
    return path;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return path;
    const length = Math.max(left.length, right.length);
    for (let index = 0; index < length; index += 1) {
      const difference = diffValue(left[index], right[index], `${path}[${index}]`);
      if (difference !== null) return difference;
    }
    return null;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = [...new Set([...Object.keys(leftRecord), ...Object.keys(rightRecord)])].sort();
  for (const key of keys) {
    const difference = diffValue(leftRecord[key], rightRecord[key], path === '' ? key : `${path}.${key}`);
    if (difference !== null) return difference;
  }
  return null;
}

/** First differing field path, or `null` when both snapshots are identical. */
export function diffUpdateTarget(left: UpdateTargetSnapshot, right: UpdateTargetSnapshot): string | null {
  return diffValue(left, right, '');
}

/** Attach the snapshot identity to the probe shown to the owner. */
export function buildUpdateProbe(snapshot: UpdateTargetSnapshot, data: UpdateProbeData): UpdateProbe {
  return { ...data, confirmationId: updateTargetId(snapshot) };
}

/**
 * The updated version, but only when the report describes the exact executable
 * this snapshot inspected. A different `dsh` that happens to be first on PATH
 * must never make a failed update look successful.
 */
export function updatedVersionFromReport(snapshot: UpdateTargetSnapshot, report: SharedDshReport): string | null {
  if (!report.found || report.installation === null) return null;
  if (snapshot.dshPath === null || snapshot.dshRealPath === null) return null;
  const installation = report.installation;
  if (installation.path !== snapshot.dshPath) return null;
  if (installation.realPath !== snapshot.dshRealPath) return null;
  return installation.version;
}
