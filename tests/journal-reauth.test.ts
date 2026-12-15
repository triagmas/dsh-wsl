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
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseTokenUrl } from '../src/main/backend/urls.js';
import { Supervisor } from '../src/main/core/supervisor.js';
import { READ_STARTUP_LINE_SCRIPT, parseStartupLineReport } from '../src/main/wsl/managed.js';
import { BACKEND_PID, PORT, backendProbe, createHarness, lastStatus } from './helpers.js';

const EXTERNAL_PID = 9191;
const TOKEN = 'abcdef0123456789abcdef';
const TOKEN_URL = `http://127.0.0.1:${PORT}/?token=${TOKEN}`;
const STARTUP_LINE = `dsh web: ${TOKEN_URL}`;
const JOURNAL_LINE = `Dec 15 07:24:12 SeibonPC dsh[664]: ${STARTUP_LINE}`;
const INVOCATION = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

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
    const ref: { harness?: ReturnType<typeof createHarness> } = {};
    const harness = createHarness({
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
          const web = ref.harness?.web;
          return web !== undefined && web.bootstraps.length > 0 ? 200 : session.status;
        },
      },
    });
    ref.harness = harness;
    harness.wsl.managed = { scope: 'system', unit: 'dsh-web.service', user: 'triag', invocationId: INVOCATION };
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
      { distro: 'Ubuntu', scope: 'system', unit: 'dsh-web.service', invocationId: INVOCATION },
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
    failing.wsl.managed = { scope: 'system', unit: 'dsh-web.service', user: 'triag', invocationId: INVOCATION };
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

const SH_FOR_SCRIPT = existsSync('/bin/sh') ? '/bin/sh' : null;

describe('issue #58: the journal lookup is bound to one systemd invocation', () => {
  const SH = existsSync('/bin/sh') ? '/bin/sh' : null;
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  const CURRENT = '0f0e0d0c0b0a09080706050403020100';
  const OLD = '1112131415161718191a1b1c1d1e1f20';
  const oldLine = 'dsh web: http://127.0.0.1:3080/?token=old-token-0123456789abcdef';
  const curLine = 'dsh web: http://127.0.0.1:3080/?token=cur-token-0123456789abcdef';

  function sandbox(): { dir: string; bin: string } {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-readline-'));
    roots.push(dir);
    const bin = join(dir, 'bin');
    // Only the tools the script calls; `journalctl` is the fake below.
    for (const tool of ['grep', 'tail']) {
      for (const base of ['/usr/bin', '/bin']) {
        if (existsSync(join(base, tool))) {
          mkdirSync(bin, { recursive: true });
          symlinkSync(join(base, tool), join(bin, tool));
          break;
        }
      }
    }
    mkdirSync(bin, { recursive: true });
    // Emulate journald: a row is visible only under its own invocation id, and
    // an unfiltered lookup sees the older launch too.
    writeFileSync(
      join(bin, 'journalctl'),
      `#!/bin/sh
inv=""
for a in "$@"; do
  case "$a" in
    _SYSTEMD_INVOCATION_ID=*) inv="\${a#_SYSTEMD_INVOCATION_ID=}" ;;
  esac
done
case "$inv" in
  '') printf '%s\\n' '${oldLine}' ;;
  ${CURRENT}) ;;
  ${OLD}) printf '%s\\n' '${oldLine}' ;;
esac
exit 0
`,
    );
    chmodSync(join(bin, 'journalctl'), 0o755);
    return { dir, bin };
  }

  function run(bin: string, invocation: string): { status: number | null; out: string } {
    const result = spawnSync(SH as string, ['-c', READ_STARTUP_LINE_SCRIPT, 'system', 'dsh-web.service', invocation], {
      env: { PATH: bin },
      encoding: 'utf8',
      timeout: 15_000,
    });
    return { status: result.status, out: `${result.stdout ?? ''}${result.stderr ?? ''}` };
  }

  it.skipIf(SH_FOR_SCRIPT === null || process.platform === 'win32')('ignores an older launch line when the current invocation has none', () => {
    const { bin } = sandbox();
    const current = run(bin, CURRENT);
    expect(current.status).toBe(0);
    // The fake journal would hand out the old launch line to an unfiltered read;
    // the current invocation has printed nothing yet, so the result must be empty.
    expect(parseStartupLineReport(current.out)).toBeNull();
    expect(current.out).toContain('line=');

    // The same fake journal does answer for the invocation that printed it.
    const old = run(bin, OLD);
    expect(parseStartupLineReport(old.out)).toBe(oldLine);
    expect(curLine).not.toBe(oldLine);
  });

  it.skipIf(SH_FOR_SCRIPT === null || process.platform === 'win32')('rejects a malformed invocation id before reading any journal', () => {
    const { bin } = sandbox();
    for (const bad of ['', 'abc', 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz']) {
      const result = run(bin, bad);
      expect(result.status).toBe(64);
      expect(result.out).toBe('');
    }
  });

  it('does not read the journal when the backend carries no invocation id', async () => {
    const ref: { harness?: ReturnType<typeof createHarness> } = {};
    const h = createHarness({
      config: { port: PORT, maxRestartAttempts: 1 },
      portState: 'occupied',
      wsl: {
        portOwner: EXTERNAL_PID,
        probe: (pid) => (pid === EXTERNAL_PID ? backendProbe({ port: PORT }) : null),
      },
      web: {
        health: () => {
          const web = ref.harness?.web;
          return web !== undefined && web.bootstraps.length > 0 ? 200 : 401;
        },
      },
    });
    ref.harness = h;
    h.wsl.managed = { scope: 'system', unit: 'dsh-web.service', user: 'triag' };
    h.wsl.startupLine = STARTUP_LINE;
    const supervisor = new Supervisor(h.deps);
    await expect(supervisor.start()).rejects.toMatchObject({ code: 'session-expired' });
    expect(h.wsl.startupLineRequests).toHaveLength(0);
    expect(h.web.bootstraps).toEqual([]);
  });
});
