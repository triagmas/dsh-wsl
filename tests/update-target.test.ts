/**
 * R1 / P1-1: the update confirmation is bound to the complete target snapshot.
 *
 * The window shows one immutable snapshot; the run request carries its id and
 * command list. The main process refuses anything that changed since the window
 * was filled, before the supervisor is paused or anything is stopped or run.
 */
import { describe, expect, it } from 'vitest';
import type { DshInstallation } from '../src/main/core/dsh-locate.js';
import { buildManualUpdatePlan, type ManualUpdatePlan } from '../src/main/core/manual-update.js';
import type { AppConfig, UpdateProbe, UpdateRunResult } from '../src/shared/types.js';
import { DEFAULT_CONFIG } from '../src/shared/types.js';
import {
  buildUpdateProbe,
  buildUpdateTargetSnapshot,
  diffUpdateTarget,
  updateTargetId,
  updatedVersionFromReport,
  type UpdateBackendIdentity,
  type UpdateTargetSnapshot,
} from '../src/main/core/update-target.js';
import {
  UpdateSession,
  asUpdateRunRequest,
  type UpdateConsoleArtifact,
  type UpdateProbeData,
  type UpdateSessionDeps,
} from '../src/main/core/update-session.js';

function installation(overrides: Partial<DshInstallation> = {}): DshInstallation {
  return {
    path: '/home/dev/.npm-global/bin/dsh',
    realPath: '/home/dev/.npm-global/lib/node_modules/@deepseek-ai/dsh/bin/dsh.js',
    symlink: true,
    version: '0.2.1',
    manager: 'npm',
    prefix: '/home/dev/.npm-global',
    packageDir: '/home/dev/.npm-global/lib/node_modules/@deepseek-ai/dsh',
    writable: true,
    managerPath: '/usr/bin/npm',
    source: 'login-shell',
    foreignProcesses: 0,
    foreignPids: [],
    loginShellRealPath: '/home/dev/.npm-global/lib/node_modules/@deepseek-ai/dsh/bin/dsh.js',
    loginShellVersion: '0.2.1',
    ...overrides,
  };
}

function backend(overrides: Partial<UpdateBackendIdentity> = {}): UpdateBackendIdentity {
  return {
    kind: 'owned',
    distro: 'Ubuntu',
    pid: 4242,
    startTime: '918273',
    port: 3080,
    unit: null,
    ...overrides,
  };
}

function config(overrides: Partial<AppConfig> = {}): AppConfig {
  return { ...DEFAULT_CONFIG, ...overrides };
}

function snapshot(overrides: {
  distro?: string;
  inst?: DshInstallation;
  plan?: ManualUpdatePlan;
  target?: string | null;
  backend?: UpdateBackendIdentity;
  cfg?: AppConfig;
  nodePath?: string | null;
} = {}): UpdateTargetSnapshot {
  const inst = 'inst' in overrides ? (overrides.inst ?? null) : installation();
  const target = overrides.target === undefined ? '0.2.2' : overrides.target;
  const plan = overrides.plan ?? buildManualUpdatePlan({
    installation: inst,
    target,
    backend: overrides.backend?.kind ?? 'owned',
    unit: overrides.backend?.unit ?? null,
  });
  return buildUpdateTargetSnapshot({
    distro: overrides.distro ?? 'Ubuntu',
    config: overrides.cfg ?? config(),
    installation: inst,
    target,
    plan,
    backend: overrides.backend ?? backend(),
    nodePath: overrides.nodePath === undefined ? '/usr/bin/node' : overrides.nodePath,
  });
}

function probeData(snap: UpdateTargetSnapshot): UpdateProbeData {
  return {
    installed: snap.installedVersion,
    target: snap.targetVersion,
    distro: snap.distro,
    dshPath: snap.dshPath,
    installManager: snap.manager,
    installScope: 'user (/home/dev/.npm-global)',
    commands: [...snap.commands],
    description: 'description',
    state: snap.runInConsole ? 'pending' : 'unknown',
    runAvailable: snap.runInConsole,
  };
}

describe('update target snapshot', () => {
  it('captures the complete immutable target and gives it a stable id', () => {
    const snap = snapshot();
    expect(Object.isFrozen(snap)).toBe(true);
    expect(Object.isFrozen(snap.backend)).toBe(true);
    expect(Object.isFrozen(snap.launch)).toBe(true);
    expect(Object.isFrozen(snap.commands)).toBe(true);
    expect(Object.isFrozen(snap.installation)).toBe(true);
    expect(snap.distro).toBe('Ubuntu');
    expect(snap.dshPath).toBe('/home/dev/.npm-global/bin/dsh');
    expect(snap.dshRealPath).toBe('/home/dev/.npm-global/lib/node_modules/@deepseek-ai/dsh/bin/dsh.js');
    expect(snap.manager).toBe('npm');
    expect(snap.managerPath).toBe('/usr/bin/npm');
    expect(snap.prefix).toBe('/home/dev/.npm-global');
    expect(snap.packageDir).toBe('/home/dev/.npm-global/lib/node_modules/@deepseek-ai/dsh');
    expect(snap.installedVersion).toBe('0.2.1');
    expect(snap.targetVersion).toBe('0.2.2');
    expect(snap.backend).toEqual({ kind: 'owned', distro: 'Ubuntu', pid: 4242, startTime: '918273', port: 3080, unit: null });
    expect(snap.launch).toEqual({
      port: 3080,
      workspace: '~',
      configuredDshPath: null,
      nodePath: '/usr/bin/node',
      isolateEnvironment: true,
      runtimeRoot: DEFAULT_CONFIG.runtimeRoot,
      presetId: DEFAULT_CONFIG.presetId,
    });
    expect(snap.commands).toHaveLength(1);
    expect(snap.runInConsole).toBe(true);
    expect(updateTargetId(snap)).toMatch(/^[a-f0-9]{64}$/);
    expect(updateTargetId(snap)).toBe(updateTargetId(snapshot()));
    expect(diffUpdateTarget(snap, snapshot())).toBeNull();
  });

  it('keeps console Run unavailable for an install that only a privileged context could prove', async () => {
    const snap = snapshot({ inst: installation({ writable: false }) });
    expect(snap.runInConsole).toBe(false);
    expect(snap.commands[0]).toContain('sudo env "PATH=$PATH"');
    const { session, state } = fakeSession(snap);
    const probe = await session.probe(false);
    expect(probe.runAvailable).toBe(false);
    await expect(session.run({ confirmationId: probe.confirmationId, commands: probe.commands })).rejects.toThrow(/cannot run in one console/);
    expect(state.suspendCalls).toBe(0);
    expect(state.prepareCalls).toBe(0);
    expect(state.consoleCalls).toHaveLength(0);
  });

  it('builds a probe bound to the snapshot id', () => {
    const snap = snapshot();
    const probe = buildUpdateProbe(snap, probeData(snap));
    expect(probe.confirmationId).toBe(updateTargetId(snap));
    expect(probe.commands).toEqual([...snap.commands]);
  });

  it('does not treat identical command lists of different distributions as interchangeable', () => {
    const a = snapshot({ distro: 'Ubuntu' });
    const b = snapshot({ distro: 'Debian' });
    // The commands are byte-for-byte identical; only the full snapshot differs.
    expect(a.commands).toEqual(b.commands);
    expect(diffUpdateTarget(a, b)).toBe('distro');
    expect(updateTargetId(a)).not.toBe(updateTargetId(b));
  });

  it('rejects a change in every identity field', () => {
    const base = snapshot();
    const mutations: { name: string; apply: (copy: Mutable<UpdateTargetSnapshot>) => void }[] = [
      { name: 'distro', apply: (c) => { c.distro = 'Debian'; } },
      { name: 'dshPath', apply: (c) => { c.dshPath = '/usr/local/bin/dsh'; } },
      { name: 'dshRealPath', apply: (c) => { c.dshRealPath = '/usr/local/lib/node_modules/@deepseek-ai/dsh/bin/dsh.js'; } },
      { name: 'manager', apply: (c) => { c.manager = 'pnpm'; } },
      { name: 'managerPath', apply: (c) => { c.managerPath = '/usr/local/bin/npm'; } },
      { name: 'prefix', apply: (c) => { c.prefix = '/usr/local'; } },
      { name: 'packageDir', apply: (c) => { c.packageDir = '/usr/local/lib/node_modules/@deepseek-ai/dsh'; } },
      { name: 'writable', apply: (c) => { c.writable = false; } },
      { name: 'installedVersion', apply: (c) => { c.installedVersion = '0.2.0'; } },
      { name: 'targetVersion', apply: (c) => { c.targetVersion = '0.2.3'; } },
      { name: 'backend.kind', apply: (c) => { c.backend.kind = 'attached'; } },
      { name: 'backend.distro', apply: (c) => { c.backend.distro = 'Debian'; } },
      { name: 'backend.pid', apply: (c) => { c.backend.pid = 5000; } },
      { name: 'backend.startTime', apply: (c) => { c.backend.startTime = '1'; } },
      { name: 'backend.port', apply: (c) => { c.backend.port = 3081; } },
      { name: 'backend.unit', apply: (c) => { c.backend.unit = { scope: 'system', name: 'dsh.service' }; } },
      { name: 'commands', apply: (c) => { (c.commands as string[])[0] = 'other command'; } },
      { name: 'runInConsole', apply: (c) => { c.runInConsole = false; } },
      { name: 'launch.port', apply: (c) => { c.launch.port = 3081; } },
      { name: 'launch.workspace', apply: (c) => { c.launch.workspace = '~/work'; } },
      { name: 'launch.configuredDshPath', apply: (c) => { c.launch.configuredDshPath = '/opt/dsh'; } },
      { name: 'launch.nodePath', apply: (c) => { c.launch.nodePath = '/usr/local/bin/node'; } },
      { name: 'launch.isolateEnvironment', apply: (c) => { c.launch.isolateEnvironment = false; } },
      { name: 'launch.runtimeRoot', apply: (c) => { c.launch.runtimeRoot = '~/.local/share/other'; } },
      { name: 'launch.presetId', apply: (c) => { c.launch.presetId = 'other-preset' as AppConfig['presetId']; } },
    ];
    for (const mutation of mutations) {
      const copy = structuredClone(base) as Mutable<UpdateTargetSnapshot>;
      mutation.apply(copy);
      const difference = diffUpdateTarget(base, copy);
      expect(difference, mutation.name).not.toBeNull();
      expect(difference, mutation.name).toContain(mutation.name.split('.')[0] ?? mutation.name);
      expect(updateTargetId(copy), mutation.name).not.toBe(updateTargetId(base));
    }
  });

  it('accepts the updated version only from the exact executable it inspected', () => {
    const snap = snapshot();
    const sameReport = {
      found: true,
      legacyRuntimePresent: false,
      installation: installation({ version: '0.2.2' }),
    };
    expect(updatedVersionFromReport(snap, sameReport)).toBe('0.2.2');
    const differentExecutable = {
      found: true,
      legacyRuntimePresent: false,
      installation: installation({ path: '/usr/local/bin/dsh', version: '0.2.2' }),
    };
    expect(updatedVersionFromReport(snap, differentExecutable)).toBeNull();
    const differentReal = {
      found: true,
      legacyRuntimePresent: false,
      installation: installation({ realPath: '/home/dev/other/bin/dsh.js', version: '0.2.2' }),
    };
    expect(updatedVersionFromReport(snap, differentReal)).toBeNull();
    expect(updatedVersionFromReport(snap, { found: false, legacyRuntimePresent: false, installation: null })).toBeNull();
  });
});

type Mutable<T> = { -readonly [K in keyof T]: T[K] extends object ? (T[K] extends readonly unknown[] ? T[K] : Mutable<T[K]>) : T[K] };

describe('update run request validation', () => {
  it('accepts only a well-formed id and command list', () => {
    const id = 'a'.repeat(64);
    expect(asUpdateRunRequest({ confirmationId: id, commands: ['echo ok'] })).toEqual({ confirmationId: id, commands: ['echo ok'] });
    expect(asUpdateRunRequest(null)).toBeNull();
    expect(asUpdateRunRequest({ confirmationId: 'short', commands: ['echo ok'] })).toBeNull();
    expect(asUpdateRunRequest({ confirmationId: id, commands: [] })).toBeNull();
    expect(asUpdateRunRequest({ confirmationId: id, commands: ['echo a\nrm -rf /'] })).toBeNull();
    expect(asUpdateRunRequest({ confirmationId: id, commands: 'echo ok' })).toBeNull();
  });
});

interface FakeSession {
  snap: UpdateTargetSnapshot;
  probe: UpdateProbeData;
  suspendCalls: number;
  resumeCalls: number;
  consoleCalls: { snapshot: UpdateTargetSnapshot; script: string }[];
  inspectAfterCalls: number;
  backendState: string | null;
  prepareCalls: number;
  setSnap(next: UpdateTargetSnapshot): void;
  captureDelay?: () => Promise<void>;
  suspendImpl?: (snap: UpdateTargetSnapshot) => Promise<void>;
  consoleImpl?: (snap: UpdateTargetSnapshot, script: string) => Promise<{ code: number | null }>;
}

function fakeSession(initial: UpdateTargetSnapshot = snapshot()): { session: UpdateSession; state: FakeSession; deps: UpdateSessionDeps } {
  const state: FakeSession = {
    snap: initial,
    probe: probeData(initial),
    suspendCalls: 0,
    resumeCalls: 0,
    consoleCalls: [],
    inspectAfterCalls: 0,
    backendState: 'READY',
    prepareCalls: 0,
    setSnap(next: UpdateTargetSnapshot) {
      state.snap = next;
      state.probe = probeData(next);
    },
  };
  const deps: UpdateSessionDeps = {
    capture: async (): Promise<{ snapshot: UpdateTargetSnapshot; probe: UpdateProbeData }> => {
      if (state.captureDelay !== undefined) await state.captureDelay();
      return { snapshot: state.snap, probe: state.probe };
    },
    prepareRun: (snap): UpdateConsoleArtifact | null => {
      state.prepareCalls += 1;
      if (!snap.runInConsole || snap.commands.length === 0) return null;
      return { script: `script:${snap.commands.join(';')}:${snap.launch.nodePath ?? '-'}`, logPath: '~/.local/share/wsl-web-shell/update-test.log' };
    },
    suspend: async (snap): Promise<void> => {
      state.suspendCalls += 1;
      if (state.suspendImpl !== undefined) await state.suspendImpl(snap);
    },
    resume: async (): Promise<void> => {
      state.resumeCalls += 1;
    },
    runConsole: async (snap, script): Promise<{ code: number | null }> => {
      state.consoleCalls.push({ snapshot: snap, script });
      if (state.consoleImpl !== undefined) return await state.consoleImpl(snap, script);
      return { code: 0 };
    },
    inspectAfter: async (): Promise<string | null> => {
      state.inspectAfterCalls += 1;
      return state.snap.targetVersion;
    },
    backendState: (): string | null => state.backendState,
    log: () => undefined,
  };
  // The logger writes nowhere: this is a pure orchestration test.
  return { session: new UpdateSession(deps), state, deps };
}

describe('UpdateSession confirmation and serialization', () => {
  it('runs a stable confirmed target exactly once', async () => {
    const { session, state } = fakeSession();
    const probe: UpdateProbe = await session.probe(false);
    expect(probe.confirmationId).toMatch(/^[a-f0-9]{64}$/);
    const result: UpdateRunResult = await session.run({ confirmationId: probe.confirmationId, commands: probe.commands });
    expect(state.suspendCalls).toBe(1);
    expect(state.consoleCalls).toHaveLength(1);
    expect(state.consoleCalls[0]?.snapshot).toBe(state.snap);
    expect(state.consoleCalls[0]?.script).toContain('/usr/bin/node');
    expect(state.resumeCalls).toBe(1);
    expect(result.success).toBe(true);
    expect(result.installed).toBe('0.2.2');
    expect(result.code).toBe(0);
  });

  it('rejects a stale snapshot before suspend, stop or run', async () => {
    const { session, state } = fakeSession();
    const probe = await session.probe(false);
    // Someone changed the distribution after the window was filled: even though
    // the command list is identical, the target is not.
    state.setSnap(snapshot({ distro: 'Debian' }));
    await expect(session.run({ confirmationId: probe.confirmationId, commands: probe.commands })).rejects.toThrow(/out of date/);
    expect(state.suspendCalls).toBe(0);
    expect(state.prepareCalls).toBe(0);
    expect(state.consoleCalls).toHaveLength(0);
    expect(state.resumeCalls).toBe(0);
  });

  it('rejects a stale snapshot for every identity change with no side effects', async () => {
    const initial = snapshot();
    const cases: { name: string; next: UpdateTargetSnapshot }[] = [
      { name: 'distro', next: snapshot({ distro: 'Debian' }) },
      { name: 'backend pid', next: snapshot({ backend: backend({ pid: 5000 }) }) },
      { name: 'backend startTime', next: snapshot({ backend: backend({ startTime: '1' }) }) },
      { name: 'unit', next: snapshot({ backend: backend({ kind: 'attached', pid: 5000, unit: { scope: 'system', name: 'dsh-web.service' } }) }) },
      { name: 'target', next: snapshot({ target: '0.2.3' }) },
      { name: 'node path', next: snapshot({ nodePath: '/opt/node/bin/node' }) },
      { name: 'workspace', next: snapshot({ cfg: config({ workspace: '~/work' }) }) },
    ];
    for (const testCase of cases) {
      const { session, state } = fakeSession(initial);
      const probe = await session.probe(false);
      state.setSnap(testCase.next);
      await expect(session.run({ confirmationId: probe.confirmationId, commands: probe.commands }), testCase.name).rejects.toThrow(/out of date/);
      expect(state.suspendCalls, testCase.name).toBe(0);
      expect(state.prepareCalls, testCase.name).toBe(0);
      expect(state.consoleCalls, testCase.name).toHaveLength(0);
    }
  });

  it('rejects a forged command list even with a valid confirmation id', async () => {
    const { session, state } = fakeSession();
    const probe = await session.probe(false);
    await expect(session.run({ confirmationId: probe.confirmationId, commands: ['sudo rm -rf /'] })).rejects.toThrow(/out of date/);
    expect(state.suspendCalls).toBe(0);
    expect(state.consoleCalls).toHaveLength(0);
  });

  it('waits for a settings save started before the run, then rejects the stale snapshot', async () => {
    const first = snapshot({ cfg: config({ distro: 'Ubuntu' }) });
    const changed = snapshot({ distro: 'Debian', cfg: config({ distro: 'Debian' }) });
    const { session, state } = fakeSession(first);
    const probe = await session.probe(false);
    let releaseSave: () => void = () => undefined;
    const saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    const save = session.withSettings(async () => {
      await saveGate;
      state.setSnap(changed);
      return 'saved';
    });
    const running = session.run({ confirmationId: probe.confirmationId, commands: probe.commands });
    await Promise.resolve();
    // The run must not overtake the save or start any side effect while waiting.
    expect(state.suspendCalls).toBe(0);
    releaseSave();
    await expect(save).resolves.toBe('saved');
    await expect(running).rejects.toThrow(/out of date/);
    expect(state.suspendCalls).toBe(0);
    expect(state.consoleCalls).toHaveLength(0);
  });

  it('blocks settings and supervisor operations while an update is running', async () => {
    const { session, state } = fakeSession();
    const probe = await session.probe(false);
    let releaseConsole: () => void = () => undefined;
    const consoleGate = new Promise<void>((resolve) => {
      releaseConsole = resolve;
    });
    state.consoleImpl = async () => {
      await consoleGate;
      return { code: 0 };
    };
    const running = session.run({ confirmationId: probe.confirmationId, commands: probe.commands });
    await Promise.resolve();
    await Promise.resolve();
    expect(state.suspendCalls).toBe(1);
    await expect(session.withSettings(async () => 'x')).rejects.toThrow(/update is running/i);
    await expect(session.withSupervisorOp(async () => 'x')).rejects.toThrow(/update is running/i);
    await expect(session.run({ confirmationId: probe.confirmationId, commands: probe.commands })).rejects.toThrow(/already running/i);
    releaseConsole();
    await running;
    state.consoleImpl = undefined;
    await expect(session.withSettings(async () => 'ok')).resolves.toBe('ok');
    await expect(session.withSupervisorOp(async () => 'ok')).resolves.toBe('ok');
  });

  it('releases the locks when suspend fails or the console throws', async () => {
    const { session, state } = fakeSession();
    state.suspendImpl = async () => {
      throw new Error('stop not confirmed');
    };
    const probe = await session.probe(false);
    await expect(session.run({ confirmationId: probe.confirmationId, commands: probe.commands })).rejects.toThrow(/stop not confirmed/);
    expect(state.consoleCalls).toHaveLength(0);
    expect(state.resumeCalls).toBe(1);
    // The failed run released the lock.
    await expect(session.withSettings(async () => 'ok')).resolves.toBe('ok');
    // Restore suspend and let the console fail instead.
    state.suspendImpl = undefined;
    state.consoleImpl = async () => {
      throw new Error('console closed');
    };
    const retryProbe = await session.probe(false);
    await expect(session.run({ confirmationId: retryProbe.confirmationId, commands: retryProbe.commands })).rejects.toThrow(/console closed/);
    expect(state.resumeCalls).toBe(2);
    await expect(session.withSettings(async () => 'ok')).resolves.toBe('ok');
  });

  it('after a stale rejection requires a fresh probe before running', async () => {
    const first = snapshot();
    const { session, state } = fakeSession(first);
    const probe = await session.probe(false);
    state.setSnap(snapshot({ distro: 'Debian' }));
    await expect(session.run({ confirmationId: probe.confirmationId, commands: probe.commands })).rejects.toThrow(/out of date/);
    // Same confirmation id and commands must not work after the rejection.
    await expect(session.run({ confirmationId: probe.confirmationId, commands: probe.commands })).rejects.toThrow(/out of date/);
    const fresh = await session.probe(false);
    expect(fresh.confirmationId).not.toBe(probe.confirmationId);
    await session.run({ confirmationId: fresh.confirmationId, commands: fresh.commands });
    expect(state.suspendCalls).toBe(1);
    expect(state.consoleCalls).toHaveLength(1);
  });
});
