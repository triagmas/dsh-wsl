/**
 * R1 / P1-3: stopping an owned backend is fail-closed.
 *
 * A probe timeout, an ambiguous probe, a failed signal or a KILL the process
 * ignored must never be treated as "gone": the record and the live process stay
 * in place, nothing is signalled by guesswork and no replacement backend is
 * started on top of a still-running one.
 */
import { describe, expect, it } from 'vitest';
import { ShellError, Supervisor } from '../src/main/core/supervisor.js';
import { createMemoryRegistry } from '../src/main/core/registry.js';
import type { OwnedServerRecord } from '../src/main/core/ownership.js';
import { BACKEND_PID, BACKEND_START_TIME, createHarness, backendProbe, lastStatus } from './helpers.js';

const record: OwnedServerRecord = {
  presetId: 'deepseek-harness',
  distro: 'Ubuntu',
  port: 3080,
  pid: BACKEND_PID,
  startTime: BACKEND_START_TIME,
  workspace: '~',
  startedAt: '2026-01-01T00:00:00.000Z',
  appVersion: '0.0.0-test',
};

describe('P1-3 fail-closed stop', () => {
  it('preserves ownership and signals nothing when the stop probe times out', async () => {
    let failing = false;
    const registry = createMemoryRegistry();
    const harness = createHarness({
      registry,
      wsl: {
        probe: () => {
          if (failing) throw new ShellError('unexpected', 'A WSL command timed out.', 'See the log for details.');
          return backendProbe();
        },
      },
    });
    const supervisor = new Supervisor(harness.deps);
    await supervisor.start();
    failing = true;

    await expect(supervisor.restart()).resolves.toBeUndefined();

    expect(supervisor.state).toBe('ERROR');
    expect(registry.read()).not.toBeNull();
    expect(registry.read()?.pid).toBe(BACKEND_PID);
    expect(harness.wsl.signals).toHaveLength(0);
    expect(harness.wsl.starts).toHaveLength(1);
    const status = lastStatus(harness.statuses);
    expect(status.state).toBe('ERROR');
    expect(`${status.message} ${status.detail ?? ''}`).toMatch(/could not be (checked|stopped safely)/i);
  });

  it('keeps the record and does not throw from shutdown when the stop probe is unavailable', async () => {
    let failing = false;
    const registry = createMemoryRegistry();
    const harness = createHarness({
      registry,
      wsl: {
        probe: () => {
          if (failing) throw new ShellError('unexpected', 'A WSL command timed out.', 'See the log for details.');
          return backendProbe();
        },
      },
    });
    const supervisor = new Supervisor(harness.deps);
    await supervisor.start();
    failing = true;

    await expect(supervisor.shutdown()).resolves.toBeUndefined();

    expect(registry.read()).toEqual(expect.objectContaining({ pid: BACKEND_PID, startTime: BACKEND_START_TIME }));
    expect(harness.wsl.signals).toHaveLength(0);
    expect(harness.wsl.starts).toHaveLength(1);
  });

  it('preserves the record and does not replace a backend when the TERM signal fails', async () => {
    const registry = createMemoryRegistry();
    const harness = createHarness({
      registry,
      wsl: { probe: () => backendProbe() },
    });
    harness.wsl.signalHook = () => {
      throw new Error('wsl.exe could not deliver the signal');
    };
    const supervisor = new Supervisor(harness.deps);
    await supervisor.start();

    await expect(supervisor.restart()).resolves.toBeUndefined();

    expect(supervisor.state).toBe('ERROR');
    expect(registry.read()).not.toBeNull();
    expect(registry.read()?.pid).toBe(BACKEND_PID);
    expect(harness.wsl.signals.map((s) => s.signal)).toEqual(['TERM']);
    expect(harness.wsl.starts).toHaveLength(1);
    expect(lastStatus(harness.statuses).detail ?? '').toMatch(/could not be stopped safely/i);
  });

  it('preserves the record and reports failure when SIGKILL does not remove the process', async () => {
    const registry = createMemoryRegistry();
    const harness = createHarness({
      registry,
      wsl: { probe: () => backendProbe() },
    });
    harness.deps.stopGraceMs = 5;
    const supervisor = new Supervisor(harness.deps);
    await supervisor.start();

    await expect(supervisor.restart()).resolves.toBeUndefined();

    expect(supervisor.state).toBe('ERROR');
    expect(registry.read()).not.toBeNull();
    expect(registry.read()?.pid).toBe(BACKEND_PID);
    // TERM was delivered, then KILL; no replacement backend was spawned.
    expect(harness.wsl.signals.map((s) => s.signal)).toEqual(['TERM', 'KILL']);
    expect(harness.wsl.starts).toHaveLength(1);
    expect(lastStatus(harness.statuses).detail ?? '').toMatch(/could not be stopped safely/i);
  });

  it('never escalates to SIGKILL when the PID start time no longer matches', async () => {
    const registry = createMemoryRegistry();
    let recycled = false;
    const harness = createHarness({
      registry,
      wsl: { probe: () => backendProbe({ startTime: recycled ? '1' : BACKEND_START_TIME }) },
    });
    harness.deps.stopGraceMs = 20;
    const supervisor = new Supervisor(harness.deps);
    await supervisor.start();
    recycled = true;

    await supervisor.restart();

    // A recycled PID is gone as a proof target and must never be signalled.
    expect(harness.wsl.signals).toHaveLength(0);
    // With the proof dropped, a new backend may start and records its own proof.
    expect(harness.wsl.starts).toHaveLength(2);
    expect(registry.read()?.startTime).toBe('1');
  });

  it('never signals a foreign process and clears only the matching record', async () => {
    const registry = createMemoryRegistry();
    let foreign = false;
    const harness = createHarness({
      registry,
      wsl: {
        probe: () => {
          if (foreign) {
            return { startTime: BACKEND_START_TIME, cmdline: '/usr/bin/python3 -m http.server 3080', argv: ['/usr/bin/python3', '-m', 'http.server', '3080'] };
          }
          return backendProbe();
        },
      },
    });
    const supervisor = new Supervisor(harness.deps);
    await supervisor.start();
    foreign = true;

    await supervisor.shutdown();

    expect(harness.wsl.signals).toHaveLength(0);
    expect(registry.read()).toBeNull();
  });

  it('clears only the registry record that names the stopped pid', async () => {
    const registry = createMemoryRegistry();
    const harness = createHarness({ registry });
    const supervisor = new Supervisor(harness.deps);
    await supervisor.start();

    // A different record was written meanwhile: stopping our pid must not erase it.
    const other = { ...record, pid: 9999, startTime: '123456' };
    registry.write(other);
    await supervisor.shutdown();

    expect(registry.read()).toEqual(other);
  });

  it('recovery with an ambiguous stop goes terminal without starting a replacement', async () => {
    let probeMode: 'alive' | 'throw' = 'alive';
    const registry = createMemoryRegistry(record);
    const harness = createHarness({
      registry,
      portState: 'occupied',
      wsl: {
        probe: () => {
          if (probeMode === 'throw') throw new ShellError('unexpected', 'A WSL command timed out.', 'See the log for details.');
          return backendProbe();
        },
      },
    });
    const supervisor = new Supervisor(harness.deps);
    await supervisor.start();
    probeMode = 'throw';

    // The recorded backend was already live; recovery is triggered by health loss.
    await (supervisor as unknown as { handleLoss(reason: string): Promise<void> }).handleLoss('health-check-failed');

    expect(supervisor.state).toBe('ERROR');
    expect(registry.read()).not.toBeNull();
    expect(harness.wsl.starts).toHaveLength(0);
    expect(harness.wsl.signals).toHaveLength(0);
    const status = lastStatus(harness.statuses);
    expect(`${status.message} ${status.detail ?? ''}`).toMatch(/could not be checked/i);
  });

  it('preserves a persisted fallback record and starts nothing when cold boot cannot probe it', async () => {
    const fallback = { ...record, port: 3081, pid: 9001, startTime: '777' };
    const registry = createMemoryRegistry(fallback);
    const harness = createHarness({
      registry,
      portState: 'free',
      wsl: {
        probe: () => {
          throw new ShellError('unexpected', 'A WSL command timed out.', 'See the log for details.');
        },
      },
    });
    const supervisor = new Supervisor(harness.deps);

    await expect(supervisor.start()).rejects.toThrow(/could not be (checked|stopped safely)|not replaced/i);

    expect(supervisor.state).toBe('ERROR');
    expect(harness.wsl.starts).toHaveLength(0);
    expect(harness.wsl.signals).toHaveLength(0);
    expect(registry.read()).toEqual(fallback);

    // Retry repeats the same fail-closed decision instead of replacing the proof.
    await expect(supervisor.retry()).rejects.toThrow(/could not be (checked|stopped safely)|not replaced/i);
    expect(supervisor.state).toBe('ERROR');
    expect(harness.wsl.starts).toHaveLength(0);
    expect(harness.wsl.signals).toHaveLength(0);
    expect(registry.read()).toEqual(fallback);
  });

  it('fails closed for a persisted owned record on any port and configured port', async () => {
    const cases: { recordPort: number; configPort: number }[] = [
      { recordPort: 3080, configPort: 3080 },
      { recordPort: 3081, configPort: 3080 },
      { recordPort: 3084, configPort: 3080 },
      { recordPort: 3081, configPort: 3090 },
    ];
    for (const testCase of cases) {
      const persisted = { ...record, port: testCase.recordPort, pid: 9001, startTime: '777' };
      const registry = createMemoryRegistry(persisted);
      const harness = createHarness({
        registry,
        config: { port: testCase.configPort },
        portState: 'free',
        wsl: {
          probe: () => {
            throw new ShellError('unexpected', 'A WSL command timed out.', 'See the log for details.');
          },
        },
      });
      const supervisor = new Supervisor(harness.deps);

      await expect(supervisor.start(), JSON.stringify(testCase)).rejects.toThrow(/could not be (checked|stopped safely)|not replaced/i);
      expect(supervisor.state, JSON.stringify(testCase)).toBe('ERROR');
      expect(harness.wsl.starts, JSON.stringify(testCase)).toHaveLength(0);
      expect(harness.wsl.signals, JSON.stringify(testCase)).toHaveLength(0);
      expect(registry.read(), JSON.stringify(testCase)).toEqual(persisted);
    }
  });

  it('does not replace a missing recorded start time with a later present probe', async () => {
    let probes = 0;
    const harness = createHarness({
      wsl: {
        probe: () => {
          probes += 1;
          if (probes === 1) {
            // The launch verification sees a non-owned command line and fails
            // before the start time can be recorded (half-start state).
            return backendProbe({
              cmdline: '/usr/bin/python3 -m http.server 3080',
              argv: ['/usr/bin/python3', '-m', 'http.server', '3080'],
            });
          }
          return backendProbe();
        },
      },
    });
    const supervisor = new Supervisor(harness.deps);

    await expect(supervisor.start()).rejects.toThrow(/could not be (checked|stopped safely)|left running/i);

    expect(supervisor.state).toBe('ERROR');
    expect(harness.wsl.starts).toHaveLength(1);
    expect(harness.wsl.signals).toHaveLength(0);
    // The launcher handle is kept; no TERM/KILL was derived from the later probe.
    expect(harness.wsl.servers[0]?.stopCalls).toBe(0);

    // Retry fails closed as well: no signal and no replacement backend.
    await expect(supervisor.retry()).rejects.toThrow(/could not be (checked|stopped safely)|left running/i);
    expect(harness.wsl.starts).toHaveLength(1);
    expect(harness.wsl.signals).toHaveLength(0);
  });

  it('keeps a persisted backend fail-closed when a repeated present probe turns unknown', async () => {
    for (const recordPort of [3080, 3081]) {
      const persisted = { ...record, port: recordPort, pid: 9001, startTime: '777' };
      const registry = createMemoryRegistry(persisted);
      let recordedProbes = 0;
      let expectOccupied = false;
      const harness = createHarness({
        registry,
        portState: () => {
          if (expectOccupied) {
            expectOccupied = false;
            return 'occupied';
          }
          return 'free';
        },
        wsl: {
          probe: (pid) => {
            if (pid !== 9001) return backendProbe();
            recordedProbes += 1;
            if (recordedProbes % 2 === 1) {
              // The first check confirms the persisted record; the repeat check
              // during the same bring-up is inconclusive, while the port probe
              // between them saw a listener (present -> unknown).
              expectOccupied = true;
              return backendProbe({ port: recordPort, startTime: '777' });
            }
            throw new ShellError('unexpected', 'A WSL command timed out.', 'See the log for details.');
          },
        },
      });
      const supervisor = new Supervisor(harness.deps);
      const label = `record port ${recordPort}`;

      await expect(supervisor.start(), label).rejects.toThrow(/could not be (checked|stopped safely)|left running|not replaced/i);
      expect(supervisor.state, label).toBe('ERROR');
      expect(harness.wsl.starts, label).toHaveLength(0);
      expect(harness.wsl.signals, label).toHaveLength(0);
      expect(registry.read(), label).toEqual(persisted);

      // Repeated Retry repeats the same present -> unknown pair: the original
      // record stays and no replacement backend is spawned.
      await expect(supervisor.retry(), `retry ${label}`).rejects.toThrow(/could not be (checked|stopped safely)|left running|not replaced/i);
      expect(supervisor.state, `retry ${label}`).toBe('ERROR');
      expect(harness.wsl.starts, `retry ${label}`).toHaveLength(0);
      expect(harness.wsl.signals, `retry ${label}`).toHaveLength(0);
      expect(registry.read(), `retry ${label}`).toEqual(persisted);
    }
  });

  it('clears a failed launch that exits before stop with explicit startup-failure evidence', async () => {
    const harness = createHarness({
      wsl: {
        pid: null,
        exitBeforeReady: {
          code: 65,
          stderr: 'wsl-web-shell: workspace directory not found',
          startupFailed: true,
        },
      },
    });
    const supervisor = new Supervisor(harness.deps);

    await expect(supervisor.start()).rejects.toThrow(/exited|process id/i);
    expect(supervisor.state).toBe('ERROR');
    expect(harness.wsl.starts).toHaveLength(1);
    expect(harness.wsl.servers[0]?.stopCalls).toBe(1);

    // The wrapper failed before it could reach `exec`, and the launcher said so
    // explicitly; a fresh Retry may start again.
    await expect(supervisor.retry()).rejects.toThrow(/exited|process id/i);
    expect(harness.wsl.starts).toHaveLength(2);
  });

  it('keeps a pre-stop launcher exit fail-closed when no PID was ever observed', async () => {
    const harness = createHarness({
      wsl: {
        pid: null,
        pidPromise: new Promise<number | null>(() => undefined),
        exitBeforeReady: { code: null, stderr: 'wsl.exe: launcher disconnected' },
        probe: () => backendProbe(),
      },
    });
    const supervisor = new Supervisor(harness.deps);

    await expect(supervisor.start()).rejects.toThrow(/could not be (checked|stopped safely)|left running/i);
    expect(supervisor.state).toBe('ERROR');
    expect(harness.wsl.starts).toHaveLength(1);
    expect(harness.wsl.signals).toHaveLength(0);
    expect(harness.wsl.servers[0]?.stopCalls).toBeGreaterThanOrEqual(1);

    // A launcher disconnect without explicit startup-failure evidence is not a
    // Linux probe: the backend may have started while its PID was unobserved.
    await expect(supervisor.retry()).rejects.toThrow(/could not be (checked|stopped safely)|left running/i);
    expect(supervisor.state).toBe('ERROR');
    expect(harness.wsl.starts).toHaveLength(1);
    expect(harness.wsl.signals).toHaveLength(0);
  });

  it('probes a PID announced while the launch was already failing instead of clearing by launcher state', async () => {
    const harness = createHarness({
      wsl: {
        exitBeforeReady: { code: 1, stderr: 'launcher disconnected after exec' },
        // The backend appears alive if it is probed; missing recorded start time
        // must keep it fail-closed and unsignalled.
        probe: () => backendProbe(),
      },
    });
    const supervisor = new Supervisor(harness.deps);

    await expect(supervisor.start()).rejects.toThrow(/could not be (checked|stopped safely)|left running/i);
    expect(supervisor.state).toBe('ERROR');
    expect(harness.wsl.starts).toHaveLength(1);
    expect(harness.wsl.signals).toHaveLength(0);

    await expect(supervisor.retry()).rejects.toThrow(/could not be (checked|stopped safely)|left running/i);
    expect(supervisor.state).toBe('ERROR');
    expect(harness.wsl.starts).toHaveLength(1);
    expect(harness.wsl.signals).toHaveLength(0);
  });

  it('does not treat a Windows launcher close after stop as Linux exit proof when no pid was observed', async () => {
    const harness = createHarness({
      wsl: { pid: null, exitOnStop: { code: null, signal: null } },
    });
    const supervisor = new Supervisor(harness.deps);

    await expect(supervisor.start()).rejects.toThrow(/could not be (checked|stopped safely)|process id/i);
    expect(supervisor.state).toBe('ERROR');
    expect(harness.wsl.starts).toHaveLength(1);
    expect(harness.wsl.signals).toHaveLength(0);
    expect(harness.wsl.servers[0]?.stopCalls).toBeGreaterThanOrEqual(1);

    // The close observed during stop() is the Windows launcher closing, not a
    // Linux PID probe: Retry must not start a replacement beside it.
    await expect(supervisor.retry()).rejects.toThrow(/could not be (checked|stopped safely)|left running|process id/i);
    expect(supervisor.state).toBe('ERROR');
    expect(harness.wsl.starts).toHaveLength(1);
    expect(harness.wsl.signals).toHaveLength(0);
    expect(harness.wsl.servers[0]?.stopCalls).toBeGreaterThanOrEqual(2);
  });

  it('does not treat a launcher stop without a verified pid as completed cleanup', async () => {
    const harness = createHarness({ wsl: { pid: null } });
    const supervisor = new Supervisor(harness.deps);

    await expect(supervisor.start()).rejects.toThrow(/could not be (checked|stopped safely)|process id/i);

    expect(supervisor.state).toBe('ERROR');
    expect(harness.wsl.starts).toHaveLength(1);
    expect(harness.wsl.signals).toHaveLength(0);
    // The handle was asked to stop as a best effort, but that is not proof of
    // process exit: no cleanup was reported and no replacement was started.
    expect(harness.wsl.servers[0]?.stopCalls).toBeGreaterThanOrEqual(1);

    await expect(supervisor.retry()).rejects.toThrow(/could not be (checked|stopped safely)|left running/i);
    expect(harness.wsl.starts).toHaveLength(1);
    expect(harness.wsl.signals).toHaveLength(0);
  });

});
