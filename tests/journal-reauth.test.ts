/**
 * Issue #58 follow-up: automatic sign-in against a unit-started backend.
 *
 * The first fix asked the owner to paste the URL printed by `dsh web`. That line
 * lives in the unit's journal, and copying it is exactly the manual step a
 * background service should not need: the app already knows the unit from the
 * attached process (read-only cgroup lookup) and can read its last launch line
 * from the journal (read-only `journalctl`, no `sudo`, no signal). Exchanging it
 * mints the cookie again and the normal attach follows.
 *
 * The paste field stays as the fallback (a backend started by hand has no unit),
 * and it must accept the whole journal line, prefix included.
 */
import { describe, expect, it } from 'vitest';
import { parseTokenUrl } from '../src/main/backend/urls.js';
import { Supervisor } from '../src/main/core/supervisor.js';
import { BACKEND_PID, PORT, backendProbe, createHarness, lastStatus } from './helpers.js';

const EXTERNAL_PID = 9191;
const TOKEN = 'abcdef0123456789abcdef';
const TOKEN_URL = `http://127.0.0.1:${PORT}/?token=${TOKEN}`;
const STARTUP_LINE = `dsh web: ${TOKEN_URL}`;
const JOURNAL_LINE = `Dec 15 07:24:12 SeibonPC dsh[664]: ${STARTUP_LINE}`;

describe('issue #58: reading the launch line from a unit journal', () => {
  it('accepts a journal-prefixed line as well as the bare dsh web line and URL', () => {
    for (const input of [JOURNAL_LINE, STARTUP_LINE, TOKEN_URL]) {
      const parsed = parseTokenUrl(input, { port: PORT });
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.tokenUrl).toBe(TOKEN_URL);
    }
    // A journal line for another host/port stays rejected.
    expect(parseTokenUrl('Dec 15 07:24:12 host dsh[1]: dsh web: http://127.0.0.1:9999/?token=x'.replace('x', TOKEN), { port: PORT }).ok).toBe(false);
  });

  function unitHarness(startupLine: string | null, session: { status: number }) {
    let harness: ReturnType<typeof createHarness> | undefined;
    harness = createHarness({
      config: { port: PORT, maxRestartAttempts: 2 },
      portState: 'occupied',
      wsl: {
        portOwner: EXTERNAL_PID,
        probe: (pid) => (pid === EXTERNAL_PID ? backendProbe({ port: PORT }) : null),
      },
      web: {
        bootstrapStatus: 200,
        health: () => {
          // Only a cookie minted by the exchange makes the backend answer 200.
          return harness !== undefined && harness.web.bootstraps.length > 0 ? 200 : session.status;
        },
      },
    });
    harness.wsl.managed = { scope: 'system', unit: 'dsh-web.service', user: 'triag' };
    harness.wsl.startupLine = startupLine;
    return harness;
  }

  it('attaches automatically when the unit journal has the launch line', async () => {
    const harness = unitHarness(STARTUP_LINE, { status: 401 });
    const supervisor = new Supervisor(harness.deps);

    await supervisor.start();

    expect(supervisor.state).toBe('READY');
    expect(harness.web.bootstraps).toEqual([TOKEN_URL]);
    expect(harness.wsl.startupLineRequests).toEqual([
      { distro: 'Ubuntu', scope: 'system', unit: 'dsh-web.service' },
    ]);
    expect(lastStatus(harness.statuses).externalBackend).toBe(true);
    expect(lastStatus(harness.statuses).authRequired).toBe(false);
    // Still the owner's process: nothing started, nothing signalled.
    expect(harness.wsl.starts).toHaveLength(0);
    expect(harness.wsl.signals).toHaveLength(0);
  });

  it('falls back to the sign-in form when the journal cannot be read', async () => {
    const harness = unitHarness(null, { status: 401 });
    const supervisor = new Supervisor(harness.deps);

    await expect(supervisor.start()).rejects.toMatchObject({ code: 'session-expired' });
    expect(harness.web.bootstraps).toEqual([]);
    expect(lastStatus(harness.statuses).authRequired).toBe(true);
    // It looked once, not on every poll tick.
    expect(harness.wsl.startupLineRequests.length).toBeLessThanOrEqual(1);
  });

  it('falls back to the sign-in form when the journal token is no longer accepted', async () => {
    // The fake rejects the exchange (401) and health stays 401.
    const failing = createHarness({
      config: { port: PORT, maxRestartAttempts: 2 },
      portState: 'occupied',
      wsl: {
        portOwner: EXTERNAL_PID,
        probe: (pid) => (pid === EXTERNAL_PID ? backendProbe({ port: PORT }) : null),
      },
      web: { bootstrapStatus: 401, health: () => 401 },
    });
    failing.wsl.managed = { scope: 'system', unit: 'dsh-web.service', user: 'triag' };
    failing.wsl.startupLine = STARTUP_LINE;
    const supervisor = new Supervisor(failing.deps);

    await expect(supervisor.start()).rejects.toMatchObject({ code: 'session-expired' });
    expect(supervisor.state).toBe('ERROR');
    expect(lastStatus(failing.statuses).authRequired).toBe(true);
    expect(failing.wsl.starts).toHaveLength(0);
    expect(failing.wsl.signals).toHaveLength(0);
  });

  it('does not try the journal when the backend has no unit behind it', async () => {
    const harness = unitHarness(STARTUP_LINE, { status: 401 });
    harness.wsl.managed = { scope: 'none', unit: null, user: 'triag' };
    const supervisor = new Supervisor(harness.deps);

    await expect(supervisor.start()).rejects.toMatchObject({ code: 'session-expired' });
    expect(harness.wsl.startupLineRequests).toHaveLength(0);
    expect(harness.web.bootstraps).toEqual([]);
    expect(BACKEND_PID).toBeGreaterThan(0);
  });
});
