/**
 * R1 rework / P1-1: the update window must bind the complete attached backend
 * identity (distribution, PID, start time, port, unit and scope) and revalidate
 * it in the serialized pause before the console can launch.
 *
 * All backends here are read-only mock processes/files: nothing touches a real
 * WSL service, systemd unit or DSH installation.
 */
import { describe, expect, it } from 'vitest';
import { Supervisor } from '../src/main/core/supervisor.js';
import type { ProcessProbe, ProcessProbeOutcome } from '../src/main/wsl/output.js';
import type { DshInstallation } from '../src/main/core/dsh-locate.js';
import { buildManualUpdatePlan } from '../src/main/core/manual-update.js';
import {
  buildUpdateProbe,
  buildUpdateTargetSnapshot,
  type UpdateTargetSnapshot,
} from '../src/main/core/update-target.js';
import { UpdateSession, type UpdateProbeData } from '../src/main/core/update-session.js';
import { BACKEND_START_TIME, PORT, backendProbe, createHarness } from './helpers.js';

const EXTERNAL_PID = 4711;
const TARGET = '0.2.2';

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

function attachedHarness(permitted: { probe?: () => ProcessProbe | ProcessProbeOutcome } = {}) {
  const harness = createHarness({
    portState: (port) => (port === PORT ? 'occupied' : 'free'),
    wsl: {
      portOwner: (port) => (port === PORT ? EXTERNAL_PID : null),
      probe: (pid) =>
        pid === EXTERNAL_PID
          ? permitted.probe === undefined
            ? backendProbe({ port: PORT })
            : permitted.probe()
          : null,
    },
    attachWaitMs: 30,
    attachPollMs: 5,
  });
  harness.wsl.managed = { scope: 'system', unit: 'dsh-web.service', user: 'triag' };
  return harness;
}

async function snapshotFor(
  supervisor: Supervisor,
  config: ReturnType<typeof attachedHarness>['config'],
): Promise<UpdateTargetSnapshot> {
  const managed = await supervisor.discoverAttachedUnit();
  const identity = supervisor.backendIdentity();
  const inst = installation();
  const unit =
    managed !== null && managed.scope !== 'none' && managed.unit !== null
      ? { scope: managed.scope, name: managed.unit }
      : null;
  const plan = buildManualUpdatePlan({
    installation: inst,
    target: TARGET,
    backend: 'attached',
    unit,
  });
  return buildUpdateTargetSnapshot({
    distro: config.distro,
    config,
    installation: inst,
    target: TARGET,
    plan,
    // Mirrors the production capture in main/index.ts: the window's backend
    // identity comes from the supervisor's attached state plus its unit probe.
    backend: { ...identity, kind: 'attached', unit },
    nodePath: '/usr/bin/node',
  });
}

function windowSession(
  supervisor: Supervisor,
  snap: UpdateTargetSnapshot,
): { session: UpdateSession; consoleCalls: () => number } {
  let consoleRuns = 0;
  const probeData: UpdateProbeData = {
    installed: snap.installedVersion,
    target: snap.targetVersion,
    distro: snap.distro,
    dshPath: snap.dshPath,
    installManager: snap.manager,
    installScope: 'user (/home/dev/.npm-global)',
    commands: [...snap.commands],
    description: 'description',
    state: 'pending',
    runAvailable: snap.runInConsole,
  };
  const probe = buildUpdateProbe(snap, probeData);
  const session = new UpdateSession({
    // The rendered window is already in memory; production re-captures, but the
    // supervisor pause must independently reject a changed live backend.
    capture: async () => ({ snapshot: snap, probe: probeData }),
    prepareRun: () => ({ script: 'echo fixture-update', logPath: '/tmp/update-fixture.log' }),
    suspend: (snapshot) => supervisor.suspendForUpdate(snapshot.backend),
    resume: () => supervisor.resumeAfterUpdate(),
    runConsole: async () => {
      consoleRuns += 1;
      return { code: 0 };
    },
    inspectAfter: async () => TARGET,
    backendState: () => supervisor.state,
    log: () => undefined,
  });
  // Confirm the snapshot is the one the owner received.
  expect(probe.commands).toEqual([...snap.commands]);
  return { session, consoleCalls: () => consoleRuns };
}

async function attach(): Promise<{
  harness: ReturnType<typeof attachedHarness>;
  supervisor: Supervisor;
  snap: UpdateTargetSnapshot;
}> {
  const harness = attachedHarness();
  const supervisor = new Supervisor(harness.deps);
  await supervisor.start();
  expect(supervisor.state).toBe('READY');
  expect(supervisor.getStatus().externalBackend).toBe(true);
  const snap = await snapshotFor(supervisor, harness.config);
  return { harness, supervisor, snap };
}

describe('R1 P1-1 attached backend identity before update', () => {
  it('captures distro, pid, start time, port, unit and scope for an attached backend', async () => {
    const { supervisor, snap } = await attach();
    expect(snap.backend).toMatchObject({
      kind: 'attached',
      distro: 'Ubuntu',
      pid: EXTERNAL_PID,
      startTime: BACKEND_START_TIME,
      port: PORT,
      unit: { scope: 'system', name: 'dsh-web.service' },
    });
    expect(snap.runInConsole).toBe(true);
    expect(supervisor.state).toBe('READY');
  });

  it('runs the console once when the attached identity stays unchanged', async () => {
    const { harness, supervisor, snap } = await attach();
    const { session, consoleCalls } = windowSession(supervisor, snap);
    const probe = await session.probe(false);
    const result = await session.run({ confirmationId: probe.confirmationId, commands: probe.commands });

    expect(result.code).toBe(0);
    expect(consoleCalls()).toBe(1);
    // The owner's process is never signalled or replaced by the pause.
    expect(harness.wsl.signals).toEqual([]);
    expect(supervisor.state).toBe('READY');
    expect(harness.wsl.managed).toEqual({ scope: 'system', unit: 'dsh-web.service', user: 'triag' });
  });

  it('refuses the console and leaves the unit alone when its scope/unit changed after the window was filled', async () => {
    const { harness, supervisor, snap } = await attach();
    const { session, consoleCalls } = windowSession(supervisor, snap);
    const probe = await session.probe(false);
    harness.wsl.managed = { scope: 'user', unit: 'other.service', user: 'triag' };

    await expect(
      session.run({ confirmationId: probe.confirmationId, commands: probe.commands }),
    ).rejects.toThrow(/changed after the update window|out of date/i);

    expect(consoleCalls()).toBe(0);
    expect(harness.wsl.signals).toEqual([]);
    expect(harness.wsl.starts).toEqual([]);
    expect(supervisor.state).toBe('READY');
  });

  it('refuses the console when the attached start time no longer matches', async () => {
    const { harness, supervisor, snap } = await attach();
    const { session, consoleCalls } = windowSession(supervisor, snap);
    const probe = await session.probe(false);
    // Same PID, recycled identity: the process is alive on the port but is not
    // the launch the owner confirmed.
    harness.wsl.options.probe = (pid) =>
      pid === EXTERNAL_PID ? backendProbe({ port: PORT, startTime: '999999' }) : null;

    await expect(
      session.run({ confirmationId: probe.confirmationId, commands: probe.commands }),
    ).rejects.toThrow(/changed after the update window|out of date/i);
    expect(consoleCalls()).toBe(0);
    expect(harness.wsl.signals).toEqual([]);
    expect(supervisor.state).toBe('READY');
  });

  it('refuses the console when the backend identity cannot be checked at pause', async () => {
    const { harness, supervisor, snap } = await attach();
    const { session, consoleCalls } = windowSession(supervisor, snap);
    const probe = await session.probe(false);
    harness.wsl.options.probe = (pid) =>
      pid === EXTERNAL_PID ? { status: 'unknown', reason: 'probe timed out' } : null;

    await expect(
      session.run({ confirmationId: probe.confirmationId, commands: probe.commands }),
    ).rejects.toThrow(/changed after the update window|out of date/i);
    expect(consoleCalls()).toBe(0);
    expect(harness.wsl.signals).toEqual([]);
    expect(supervisor.state).toBe('READY');
  });

  it('refuses the console when the distribution changed between the snapshot and pause', async () => {
    const { harness, supervisor, snap } = await attach();
    const { session, consoleCalls } = windowSession(supervisor, snap);
    const probe = await session.probe(false);
    harness.config.distro = 'Debian';

    await expect(
      session.run({ confirmationId: probe.confirmationId, commands: probe.commands }),
    ).rejects.toThrow(/changed after the update window|out of date/i);
    expect(consoleCalls()).toBe(0);
    expect(harness.wsl.signals).toEqual([]);
    expect(supervisor.state).toBe('READY');
  });
});
