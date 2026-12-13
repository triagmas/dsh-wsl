/**
 * A live external `dsh web` whose session cookie expired (issue #58).
 *
 * The owner's incident: the backend kept running, but this profile's stored
 * session was rejected with 401. The app reported "Port 3080 is already in use by
 * a service this app does not own" — a collision it could never clear, because
 * nothing else held the port and the app refuses to signal a backend it did not
 * start. Restarting the unit did not help: only a token exchange mints a cookie,
 * and the app never sees a token it did not spawn itself.
 *
 * Required behaviour: name the real cause (`session-expired`), keep the terminal
 * state retryable, start nothing, and let the owner paste the URL `dsh web`
 * printed so the app can exchange it and attach without touching the service.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Supervisor } from '../src/main/core/supervisor.js';
import { BACKEND_PID, PORT, backendProbe, createHarness, lastStatus } from './helpers.js';

const EXTERNAL_PID = 9191;
const TOKEN_URL = `http://127.0.0.1:${PORT}/?token=abcdef0123456789abcdef`;

/** A port held by a verified `dsh web` that rejects this profile's session. */
function externalHarness(session: { status: number }) {
  return createHarness({
    config: { port: PORT, maxRestartAttempts: 2 },
    portState: 'occupied',
    wsl: {
      portOwner: EXTERNAL_PID,
      probe: (pid) => (pid === EXTERNAL_PID ? backendProbe({ port: PORT }) : null),
    },
    web: {
      health: () => session.status,
      bootstrapStatus: 200,
    },
  });
}

describe('issue #58: an expired session on an external backend', () => {
  it('names the expired session instead of a port collision and stays retryable', async () => {
    const harness = externalHarness({ status: 401 });

    await expect(new Supervisor(harness.deps).start()).rejects.toMatchObject({ code: 'session-expired' });

    const supervisor = new Supervisor(harness.deps);
    await expect(supervisor.start()).rejects.toMatchObject({ code: 'session-expired' });
    expect(supervisor.state).toBe('ERROR');
    const status = lastStatus(harness.statuses);
    expect(status.message).toBeTruthy();
    expect(status.detail ?? '').not.toContain('already in use');
    expect(status.detail ?? '').toContain('session');
    expect(status.canRetry).toBe(true);
    expect(status.authRequired).toBe(true);
    // Nothing was started or signalled: the listener belongs to the owner's unit.
    expect(harness.wsl.starts).toHaveLength(0);
    expect(harness.wsl.signals).toHaveLength(0);
  });

  it('attaches after the owner pastes the URL dsh web printed', async () => {
    const session = { status: 401 };
    const harness = externalHarness(session);
    const supervisor = new Supervisor(harness.deps);
    await expect(supervisor.start()).rejects.toMatchObject({ code: 'session-expired' });
    expect(supervisor.state).toBe('ERROR');

    // The token exchange mints the cookie; from then on the backend answers 200.
    session.status = 200;
    await supervisor.authorizeExternal(TOKEN_URL);

    expect(harness.web.bootstraps).toEqual([TOKEN_URL]);
    expect(supervisor.state).toBe('READY');
    expect(lastStatus(harness.statuses).externalBackend).toBe(true);
    // The sign-in affordance disappears once the session works again.
    expect(lastStatus(harness.statuses).authRequired).toBe(false);
    // Still the owner's process: no app-owned backend and no signal.
    expect(harness.wsl.starts).toHaveLength(0);
    expect(harness.wsl.signals).toHaveLength(0);
  });

  it('refuses a URL that is not the fixed loopback origin', async () => {
    const harness = externalHarness({ status: 401 });
    const supervisor = new Supervisor(harness.deps);
    await expect(supervisor.start()).rejects.toMatchObject({ code: 'session-expired' });

    for (const bad of [
      'https://dsh.example.com/?token=abcdef0123456789abcdef',
      `http://127.0.0.1:9999/?token=abcdef0123456789abcdef`,
      `http://127.0.0.1:${PORT}/?token=`,
      `http://127.0.0.1:${PORT}/deep?token=abcdef0123456789abcdef`,
      'not a url',
    ]) {
      await expect(supervisor.authorizeExternal(bad)).rejects.toBeTruthy();
    }
    expect(harness.web.bootstraps).toEqual([]);
    expect(supervisor.state).toBe('ERROR');
  });

  it('does not treat a foreign listener as an expired session', async () => {
    const harness = createHarness({
      config: { port: PORT, maxRestartAttempts: 1 },
      portState: 'occupied',
      wsl: {
        portOwner: EXTERNAL_PID,
        // Something else holds the port; the command line is not our launch.
        probe: (pid) =>
          pid === EXTERNAL_PID
            ? backendProbe({ port: PORT, cmdline: '/usr/bin/python3 -m http.server 3080' })
            : null,
      },
      web: { health: () => 401 },
    });
    const supervisor = new Supervisor(harness.deps);

    await expect(supervisor.start()).rejects.toMatchObject({ code: 'port-collision' });
    expect(lastStatus(harness.statuses).detail ?? '').toContain('already in use');
  });

  it('keeps the failure terminal and does not lose the recorded expectation', async () => {
    const harness = externalHarness({ status: 401 });
    const supervisor = new Supervisor(harness.deps);
    await expect(supervisor.start()).rejects.toMatchObject({ code: 'session-expired' });

    // Retry without a fresh cookie lands in the same honest state, not a splash
    // and not a collision with a backend that is in fact the owner's.
    await expect(supervisor.retry()).rejects.toMatchObject({ code: 'session-expired' });
    expect(supervisor.state).toBe('ERROR');
    expect(harness.external.read()).not.toBeNull();
    expect(harness.wsl.starts).toHaveLength(0);
    expect(BACKEND_PID).toBeGreaterThan(0);
  });
});

describe('issue #58: the sign-in affordance is wired end to end', () => {
  const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

  it('only offers the form for an expired session, never for a collision', () => {
    const html = read('src/splash/index.html');
    expect(html).toContain('id="authorize"');
    expect(html).toContain('id="token-url"');
    // The owner pastes the whole `dsh web:` line, which `type="url"` refuses to
    // submit; the field is plain text and the main process validates it.
    expect(html).toContain('type="text"');
    expect(html).toContain('inputmode="url"');
    expect(html).not.toContain('type="url"');
    const js = read('src/splash/splash.js');
    expect(js).toContain('status.authRequired');
    expect(js).toContain('authorizeExternal');
    // No token handling in the renderer: it only forwards the string.
    expect(js).not.toMatch(/token=/);
  });

  it('passes the URL to the main process through the guarded channel', () => {
    expect(read('src/preload/splash.ts')).toContain("invoke('shell:authorize-external'");
    const main = read('src/main/index.ts');
    expect(main).toContain("guard('shell:authorize-external'");
    // A renderer string never reaches the supervisor unchecked.
    expect(main).toContain("typeof tokenUrl !== 'string'");
    expect(main).toContain('tokenUrl.length > 2048');
  });
});
