/**
 * Turn-finished notification decision.
 *
 * Pure, Electron-free state machine: the preload observes the chat's running
 * marker, and this class decides when a turn actually finished and deserves a
 * Windows notification. Edge cases it is written for:
 *
 * - the marker can flicker between two render passes, so a stop is announced
 *   only after a short settle delay and a returning marker cancels it;
 * - a focused window means the owner is looking, so no toast is shown;
 * - switching to another conversation removes the marker without finishing a
 *   turn, so a session change is a quiet reset;
 * - page reloads, backend restarts and teardown reset the state without a
 *   notification.
 */
import { parseTurnSnapshot, TURN_STATE_CHANNEL, type TurnSnapshot } from '../../shared/turn.js';

export { parseTurnSnapshot, TURN_STATE_CHANNEL, type TurnSnapshot };

/** Quiet period that absorbs a render flicker before a finished turn is announced. */
export const TURN_SETTLE_MS = 750;

export interface TurnWatcherOptions {
  /** Show the notification; only called when the user is not looking at the app. */
  notify(): void;
  /** True while the main window is visible and focused. */
  userIsWatching(): boolean;
  settleMs?: number;
  debug?: (message: string) => void;
}

export class TurnWatcher {
  private session: string | null = null;
  private running = false;
  private pending: ReturnType<typeof setTimeout> | null = null;
  private readonly settleMs: number;

  constructor(private readonly options: TurnWatcherOptions) {
    this.settleMs = options.settleMs ?? TURN_SETTLE_MS;
  }

  observe(next: TurnSnapshot): void {
    if (next.session !== this.session) {
      this.clearPending();
      const wasRunning = this.running;
      this.session = next.session;
      this.running = next.running;
      if (wasRunning) this.options.debug?.('the visible conversation changed; forgetting the running turn');
      return;
    }
    if (next.running) {
      this.clearPending();
      if (!this.running) this.options.debug?.('turn started');
      this.running = true;
      return;
    }
    if (!this.running || this.pending !== null) return;
    // running -> not running: wait out a render flicker before announcing it.
    this.pending = setTimeout(() => this.settle(), this.settleMs);
  }

  /** Forget the turn state without notifying (page reload, backend switch, teardown). */
  reset(): void {
    this.clearPending();
    this.running = false;
    this.session = null;
  }

  private settle(): void {
    this.pending = null;
    if (!this.running) return;
    this.running = false;
    if (this.options.userIsWatching()) {
      this.options.debug?.('turn finished while the window is focused; no notification');
      return;
    }
    this.options.notify();
  }

  private clearPending(): void {
    if (this.pending === null) return;
    clearTimeout(this.pending);
    this.pending = null;
  }
}
