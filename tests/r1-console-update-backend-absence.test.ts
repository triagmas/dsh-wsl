/**
 * R1 / P1-1 + P1-3: a persisted backend record is ownership proof even before a
 * live process is confirmed. An unresolved probe for that record must keep the
 * record, block console Run and refuse the serialized suspend. Only a proven
 * absent backend may offer the console with no backend.
 */
import { describe, expect, it } from 'vitest';
import { Supervisor } from '../src/main/core/supervisor.js';
import type { OwnedServerRecord } from '../src/main/core/ownership.js';
import { createMemoryRegistry } from '../src/main/core/registry.js';
import type { DshInstallation } from '../src/main/core/dsh-locate.js';
import { buildManualUpdatePlan } from '../src/main/core/manual-update.js';
import { planRunsInConsole } from '../src/main/core/update-console.js';
import {
  buildUpdateTargetSnapshot,
  type UpdateBackendIdentity,
  type UpdateTargetSnapshot,
} from '../src/main/core/update-target.js';
import { UpdateSession, type UpdateProbeData } from '../src/main/core/update-session.js';
import { PORT, backendProbe, createHarness } from './helpers.js';

const TARGET = '0.2.2';
const FALLBACK_PORT = 3081;
const RECORDED_PID = 9001;

const record: OwnedServerRecord = {
  presetId: 'deepseek-harness',
  distro: 'Ubuntu',
  port: PORT,
  pid: RECORDED_PID,
  startTime: '777',
  workspace: '~',
  startedAt: '2026-01-01T00:00:00.000Z',
  appVersion: '0.0.0-test',
};

function installation(): DshInstallation {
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
  };
}

const INSTALL = `"/usr/bin/npm" install -g --prefix "/home/dev/.npm-global" @deepseek-ai/dsh@${TARGET}`;

async function captureUpdate(
  supervisor: Supervisor,
  config: ReturnType<typeof createHarness>['config'],
  inst = installation(),
): Promise<{
  identity: UpdateBackendIdentity;
  snapshot: UpdateTargetSnapshot;
  probeData: UpdateProbeData;
  plan: ReturnType<typeof buildManualUpdatePlan>;
}> {
  const identity = supervisor.backendIdentity();
  const plan = buildManualUpdatePlan({
    installation: inst,
    target: TARGET,
    backend: identity.kind,
    unit: identity.unit,
  });
  const snapshot = buildUpdateTargetSnapshot({
    distro: config.distro,
    config,
    installation: inst,
    target: TARGET,
    plan,
    backend: { ...identity },
    nodePath: '/usr/bin/node',
  });
  const probeData: UpdateProbeData = {
    installed: plan.installed,
    target: TARGET,
    distro: config.distro,
    dshPath: inst.path,
    installManager: inst.manager,
    installScope: 'user (/home/dev/.npm-global)',
    commands: [...plan.commands],
    description: plan.description,
    state: plan.state,
    runAvailable: planRunsInConsole(plan),
  };
  return { identity, snapshot, probeData, plan };
}

function windowSession(supervisor: Supervisor, captured: Awaited<ReturnType<typeof captureUpdate>>) {
  const calls = { console: 0, suspend: 0 };
  const session = new UpdateSession({
    capture: async () => ({ snapshot: captured.snapshot, probe: captured.probeData }),
    prepareRun: () => ({ script: 'echo fixture-update', logPath: '/tmp/update-fixture.log' }),
    suspend: async (snapshot) => {
      calls.suspend += 1;
      await supervisor.suspendForUpdate(snapshot.backend);
    },
    resume: () => supervisor.resumeAfterUpdate(),
    runConsole: async () => {
      calls.console += 1;
      return { code: 0 };
    },
    inspectAfter: async () => TARGET,
    backendState: () => supervisor.state,
    log: () => undefined,
  });
  return { session, calls };
}

/** A cold start whose saved fallback-port backend cannot be probed. */
async function unresolvedColdStart() {
  const persisted: OwnedServerRecord = { ...record, port: FALLBACK_PORT };
  const registry = createMemoryRegistry(persisted);
  const harness = createHarness({
    config: { port: PORT },
    registry,
    portState: 'free',
    wsl: {
      probe: (pid) =>
        pid === RECORDED_PID ? { status: 'unknown', reason: 'probe timed out' } : backendProbe(),
    },
  });
  const supervisor = new Supervisor(harness.deps);
  await expect(supervisor.start()).rejects.toThrow(/recorded backend could not be checked|left running/i);
  expect(supervisor.state).toBe('ERROR');
  expect(registry.read()).toEqual(persisted);
  expect(harness.wsl.starts).toHaveLength(0);
  expect(harness.wsl.signals).toHaveLength(0);
  return { persisted, registry, harness, supervisor };
}

describe('R1 console update with an unresolved persisted backend', () => {
  it('reports unconfirmed ownership and blocks the console after cold ERROR', async () => {
    const { harness, registry, persisted, supervisor } = await unresolvedColdStart();
    const captured = await captureUpdate(supervisor, harness.config);

    expect(captured.identity).toMatchObject({
      kind: 'unconfirmed',
      distro: 'Ubuntu',
      pid: RECORDED_PID,
      startTime: '777',
      port: FALLBACK_PORT,
      unit: null,
    });
    expect(captured.snapshot.backend).toMatchObject({
      kind: 'unconfirmed',
      distro: 'Ubuntu',
      pid: RECORDED_PID,
      startTime: '777',
      port: FALLBACK_PORT,
      unit: null,
    });
    expect(captured.plan.state).toBe('pending');
    expect(captured.plan.commands).toEqual([INSTALL]);
    expect(captured.plan.runInConsole).toBe(false);
    expect(captured.plan.description).toMatch(/saved backend could not be confirmed/i);
    expect(captured.plan.description).toContain('WSL terminal');
    expect(captured.plan.description).not.toContain('No backend is running');
    expect(captured.probeData.runAvailable).toBe(false);

    const { session, calls } = windowSession(supervisor, captured);
    const probe = await session.probe(false);
    expect(probe.runAvailable).toBe(false);
    expect(probe.commands).toEqual([INSTALL]);

    await expect(
      session.run({ confirmationId: probe.confirmationId, commands: probe.commands }),
    ).rejects.toThrow(/cannot run in one console/i);

    expect(calls.console).toBe(0);
    expect(calls.suspend).toBe(0);
    expect(supervisor.state).toBe('ERROR');
    expect(registry.read()).toEqual(persisted);
    expect(harness.wsl.starts).toHaveLength(0);
    expect(harness.wsl.signals).toHaveLength(0);
  });

  it('refuses the serialized suspend for unconfirmed and legacy no-backend snapshots', async () => {
    const { harness, registry, persisted, supervisor } = await unresolvedColdStart();
    const captured = await captureUpdate(supervisor, harness.config);
    const statusesBefore = harness.statuses.length;
    const portProbes = harness.probeCalls.length;
    const refusal = /saved backend could not be confirmed|changed after the update window|could not be checked/i;
    const legacyNone: UpdateBackendIdentity = {
      kind: 'none',
      distro: 'Ubuntu',
      pid: null,
      startTime: null,
      port: PORT,
      unit: null,
    };

    await expect(supervisor.suspendForUpdate(captured.snapshot.backend)).rejects.toThrow(refusal);
    await expect(supervisor.suspendForUpdate(legacyNone)).rejects.toThrow(refusal);
    await expect(supervisor.suspendForUpdate()).rejects.toThrow(refusal);

    expect(supervisor.state).toBe('ERROR');
    expect(registry.read()).toEqual(persisted);
    expect(harness.wsl.starts).toHaveLength(0);
    expect(harness.wsl.signals).toHaveLength(0);
    expect(harness.statuses.length).toBe(statusesBefore);
    expect(harness.probeCalls.slice(portProbes)).toEqual([]);
  });
});

describe('R1 persisted record revalidation race', () => {
  function replacements(persisted: OwnedServerRecord): { label: string; record: OwnedServerRecord | null }[] {
    return [
      {
        label: 'same pid and distro, new start time and port',
        record: { ...persisted, port: FALLBACK_PORT + 1, startTime: '888' },
      },
      {
        label: 'different pid',
        record: { ...persisted, port: FALLBACK_PORT + 1, pid: RECORDED_PID + 1, startTime: '888' },
      },
      { label: 'record removed', record: null },
    ];
  }

  function replaceRegistry(
    registry: ReturnType<typeof createMemoryRegistry>,
    replacement: OwnedServerRecord | null,
  ): void {
    if (replacement === null) registry.clear();
    else registry.write(replacement);
  }

  it('fails closed during cold startup when the record changes while being probed', async () => {
    for (const variant of replacements({ ...record, port: FALLBACK_PORT })) {
      const persisted: OwnedServerRecord = { ...record, port: FALLBACK_PORT };
      const registry = createMemoryRegistry(persisted);
      const harness = createHarness({
        config: { port: PORT },
        registry,
        portState: 'free',
        wsl: {
          probe: (pid) => {
            if (pid === persisted.pid) {
              replaceRegistry(registry, variant.record);
              return null;
            }
            return backendProbe();
          },
        },
      });
      const supervisor = new Supervisor(harness.deps);

      await expect(supervisor.start(), variant.label).rejects.toThrow(
        /record changed while it was being checked|not replaced/i,
      );
      expect(supervisor.state, variant.label).toBe('ERROR');
      // A replacement record is never cleared, and no absent verdict lets a
      // replacement backend start while a new record exists.
      expect(registry.read(), variant.label).toEqual(variant.record);
      expect(harness.wsl.starts, variant.label).toHaveLength(0);
      expect(harness.wsl.signals, variant.label).toHaveLength(0);
    }
  });

  it('fails closed at the serialized update boundary when the record changes while being probed', async () => {
    const legacyNone: UpdateBackendIdentity = {
      kind: 'none',
      distro: 'Ubuntu',
      pid: null,
      startTime: null,
      port: PORT,
      unit: null,
    };
    for (const variant of replacements({ ...record, port: FALLBACK_PORT })) {
      const persisted: OwnedServerRecord = { ...record, port: FALLBACK_PORT };
      const registry = createMemoryRegistry(persisted);
      const harness = createHarness({
        config: { port: PORT },
        registry,
        portState: 'free',
        wsl: {
          probe: (pid) => {
            if (pid === persisted.pid) {
              replaceRegistry(registry, variant.record);
              return null;
            }
            return backendProbe();
          },
        },
      });
      const supervisor = new Supervisor(harness.deps);

      await expect(supervisor.suspendForUpdate(legacyNone), variant.label).rejects.toThrow(
        /saved backend could not be confirmed|changed after the update window|could not be checked/i,
      );
      expect(supervisor.state, variant.label).toBe('CHECKING');
      expect(registry.read(), variant.label).toEqual(variant.record);
      expect(harness.wsl.starts, variant.label).toHaveLength(0);
      expect(harness.wsl.signals, variant.label).toHaveLength(0);
      expect(harness.probeCalls, variant.label).toEqual([]);
    }
  });
});

describe('R1 no-backend boundary rechecks persisted proof after the port probe', () => {
  it('fails closed when a saved backend record appears while the port is being probed', async () => {
    const registry = createMemoryRegistry();
    const lateRecord: OwnedServerRecord = { ...record, port: FALLBACK_PORT, pid: RECORDED_PID + 1 };
    let probes = 0;
    const harness = createHarness({
      config: { port: PORT },
      registry,
      portState: () => {
        probes += 1;
        registry.write(lateRecord);
        return 'free';
      },
    });
    const supervisor = new Supervisor(harness.deps);
    const snapshot = supervisor.backendIdentity();
    expect(snapshot.kind).toBe('none');

    await expect(supervisor.suspendForUpdate(snapshot)).rejects.toThrow(
      /changed after the update window|saved backend could not be confirmed/i,
    );

    expect(probes).toBe(1);
    expect(registry.read()).toEqual(lateRecord);
    expect(supervisor.state).toBe('CHECKING');
    expect(harness.wsl.starts).toHaveLength(0);
    expect(harness.wsl.signals).toHaveLength(0);
    expect(harness.wsl.servers).toHaveLength(0);
  });
});

describe('R1 console update after a persisted backend is proven absent', () => {
  it('offers and runs the console for a proven no-backend target', async () => {
    const persisted: OwnedServerRecord = { ...record, port: FALLBACK_PORT };
    const registry = createMemoryRegistry(persisted);
    const harness = createHarness({
      config: { port: PORT },
      registry,
      portState: 'free',
      wsl: {
        probe: (pid) => (pid === RECORDED_PID ? null : backendProbe()),
        failResolve: 'dsh-missing',
      },
    });
    const supervisor = new Supervisor(harness.deps);

    await expect(supervisor.start()).rejects.toThrow(/dsh missing/i);
    expect(supervisor.state).toBe('ERROR');
    // The definite gone probe is the only thing that cleared the saved record.
    expect(registry.read()).toBeNull();
    expect(harness.wsl.starts).toHaveLength(0);
    expect(harness.wsl.signals).toHaveLength(0);

    const captured = await captureUpdate(supervisor, harness.config);
    expect(captured.identity).toMatchObject({
      kind: 'none',
      distro: 'Ubuntu',
      pid: null,
      startTime: null,
      port: PORT,
      unit: null,
    });
    expect(captured.plan.state).toBe('pending');
    expect(captured.plan.commands).toEqual([INSTALL]);
    expect(captured.plan.description).toContain('No backend is running');
    expect(captured.plan.runInConsole).toBe(true);
    expect(captured.probeData.runAvailable).toBe(true);

    const { session, calls } = windowSession(supervisor, captured);
    const probe = await session.probe(false);
    expect(probe.runAvailable).toBe(true);
    const result = await session.run({ confirmationId: probe.confirmationId, commands: probe.commands });

    expect(result.code).toBe(0);
    expect(result.success).toBe(true);
    expect(result.installed).toBe(TARGET);
    expect(calls.console).toBe(1);
    expect(calls.suspend).toBe(1);
    expect(harness.wsl.starts).toHaveLength(0);
    expect(harness.wsl.signals).toHaveLength(0);
    expect(registry.read()).toBeNull();
  });
});
