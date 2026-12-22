/**
 * notify on Windows when a DSH turn finishes while the window is out
 * of sight.
 *
 * The WebUI has no notification of its own, so the shell watches the chat's own
 * running marker (`data-chat-running`) in an isolated preload and decides here,
 * without Electron, when that deserves a toast. The state machine is small but
 * the edge cases are the whole point: flicker between two render passes, the
 * user coming back before the settle delay, switching to another session while a
 * turn is running, page reloads, and one notification per finished turn.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TURN_SETTLE_MS,
  TurnWatcher,
  parseTurnSnapshot,
} from '../src/main/core/turn-notify.js';

function harness(options: { settleMs?: number } = {}) {
  const events: string[] = [];
  let watching = false;
  const watcher = new TurnWatcher({
    notify: () => events.push('notify'),
    userIsWatching: () => watching,
    settleMs: options.settleMs ?? TURN_SETTLE_MS,
    debug: (message) => events.push(`debug:${message}`),
  });
  return {
    events,
    watcher,
    watch(value: boolean) {
      watching = value;
    },
    notifications: () => events.filter((event) => event === 'notify').length,
  };
}

describe('turn watcher', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('notifies once when a running turn stops, after the settle delay', () => {
    const h = harness();
    h.watcher.observe({ running: false, session: 's1' });
    h.watcher.observe({ running: true, session: 's1' });
    h.watcher.observe({ running: false, session: 's1' });

    vi.advanceTimersByTime(TURN_SETTLE_MS - 1);
    expect(h.notifications()).toBe(0);
    vi.advanceTimersByTime(1);
    expect(h.notifications()).toBe(1);
  });

  it('never notifies when nothing was running', () => {
    const h = harness();
    h.watcher.observe({ running: false, session: 's1' });
    h.watcher.observe({ running: false, session: 's1' });
    vi.advanceTimersByTime(TURN_SETTLE_MS * 4);
    expect(h.notifications()).toBe(0);
  });

  it('does not notify when the user is looking at the window', () => {
    const h = harness();
    h.watch(true);
    h.watcher.observe({ running: true, session: 's1' });
    h.watcher.observe({ running: false, session: 's1' });
    vi.advanceTimersByTime(TURN_SETTLE_MS + 10);
    expect(h.notifications()).toBe(0);
  });

  it('skips the toast if the user returns before the settle delay ends', () => {
    const h = harness();
    h.watcher.observe({ running: true, session: 's1' });
    h.watcher.observe({ running: false, session: 's1' });
    vi.advanceTimersByTime(TURN_SETTLE_MS - 50);
    h.watch(true);
    vi.advanceTimersByTime(100);
    expect(h.notifications()).toBe(0);
  });

  it('absorbs a flicker where the marker disappears and returns', () => {
    const h = harness();
    h.watcher.observe({ running: true, session: 's1' });
    h.watcher.observe({ running: false, session: 's1' });
    vi.advanceTimersByTime(TURN_SETTLE_MS - 100);
    h.watcher.observe({ running: true, session: 's1' });
    vi.advanceTimersByTime(TURN_SETTLE_MS * 3);
    expect(h.notifications()).toBe(0);

    h.watcher.observe({ running: false, session: 's1' });
    vi.advanceTimersByTime(TURN_SETTLE_MS);
    expect(h.notifications()).toBe(1);
  });

  it('repeated idle snapshots do not postpone or repeat the notification', () => {
    const h = harness();
    h.watcher.observe({ running: true, session: 's1' });
    h.watcher.observe({ running: false, session: 's1' });
    vi.advanceTimersByTime(TURN_SETTLE_MS - 100);
    h.watcher.observe({ running: false, session: 's1' });
    vi.advanceTimersByTime(100);
    expect(h.notifications()).toBe(1);

    h.watcher.observe({ running: false, session: 's1' });
    vi.advanceTimersByTime(TURN_SETTLE_MS * 5);
    expect(h.notifications()).toBe(1);
  });

  it('treats switching to another session as a reset, not a finished turn', () => {
    const h = harness();
    h.watcher.observe({ running: true, session: 's1' });
    // The user opens another conversation: the running marker is gone from the
    // view, but no turn finished.
    h.watcher.observe({ running: false, session: 's2' });
    vi.advanceTimersByTime(TURN_SETTLE_MS * 3);
    expect(h.notifications()).toBe(0);

    // A turn in the new session that really finishes still notifies.
    h.watcher.observe({ running: true, session: 's2' });
    h.watcher.observe({ running: false, session: 's2' });
    vi.advanceTimersByTime(TURN_SETTLE_MS);
    expect(h.notifications()).toBe(1);
  });

  it('keeps watching when the page reports the same session with a running marker right after load', () => {
    const h = harness();
    // Page just attached while a turn is already running (session id arrives a
    // moment after the marker or together with it).
    h.watcher.observe({ running: true, session: null });
    h.watcher.observe({ running: true, session: 's1' });
    h.watcher.observe({ running: false, session: 's1' });
    vi.advanceTimersByTime(TURN_SETTLE_MS);
    expect(h.notifications()).toBe(1);
  });

  it('reset forgets the turn quietly (reload, backend switch, teardown)', () => {
    const h = harness();
    h.watcher.observe({ running: true, session: 's1' });
    h.watcher.observe({ running: false, session: 's1' });
    vi.advanceTimersByTime(100);
    h.watcher.reset();
    vi.advanceTimersByTime(TURN_SETTLE_MS * 3);
    expect(h.notifications()).toBe(0);

    // After the reset the app starts from a clean state again.
    h.watcher.observe({ running: true, session: 's1' });
    h.watcher.observe({ running: false, session: 's1' });
    vi.advanceTimersByTime(TURN_SETTLE_MS);
    expect(h.notifications()).toBe(1);
  });
});

describe('turn snapshot parsing', () => {
  it('accepts what the preload sends and rejects everything else', () => {
    expect(parseTurnSnapshot({ running: true, session: 'abc-123' })).toEqual({
      running: true,
      session: 'abc-123',
    });
    expect(parseTurnSnapshot({ running: false, session: null })).toEqual({
      running: false,
      session: null,
    });
    for (const bad of [
      null,
      undefined,
      42,
      'running',
      [],
      {},
      { running: true },
      { running: true, session: 7 },
      { running: 'true', session: 'a' },
      { running: false, session: 'x'.repeat(201) },
      { running: false, session: 'bad\u0000session' },
    ]) {
      expect(parseTurnSnapshot(bad)).toBeNull();
    }
  });
});
