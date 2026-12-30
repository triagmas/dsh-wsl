/**
 * Window/tray visibility policy (pure).
 *
 * Two rules matter for a tray application:
 *  - a user-hidden window stays hidden, even when the backend becomes ready;
 *  - the always-on-top splash must never pop over the desktop while the app is
 *    hidden — it is shown only when the user opens the app.
 */
import type { LifecycleState } from '../../shared/types.js';

export interface ReadyVisibilityInput {
  /** Config flag: show the window once the WebUI is ready. */
  openOnLaunch: boolean;
  /** True when the window has already been shown at least once this session. */
  everShown: boolean;
  /** True when the window is visible right now. */
  visible: boolean;
}

export type ReadyVisibility = 'show' | 'keep-hidden';

/** Decide what a READY transition may do to the window. */
export function decideReadyVisibility(input: ReadyVisibilityInput): ReadyVisibility {
  if (input.visible) return 'keep-hidden';
  // First successful start honours the setting; afterwards the user owns it.
  if (!input.everShown && input.openOnLaunch) return 'show';
  return 'keep-hidden';
}

/** State used to decide whether an error/recovery overlay may take focus. */
export interface SplashActivationInput {
  /** True when the main app window is visible on screen. */
  mainVisible: boolean;
  /** True once the main window has been shown at least once this session. */
  everShown: boolean;
}

/**
 * A terminal error or recovery overlay must be visible on the first launch
 * (before any window exists) and whenever the app window is open. Once the user
 * has explicitly hidden the app in the tray, the overlay stays hidden and never
 * steals focus; Tray Open brings it to the front on request.
 */
export function shouldActivateSplash(input: SplashActivationInput): boolean {
  return input.mainVisible || !input.everShown;
}

export type TrayOpenAction = 'overlay' | 'window';

/** Tray "Open": there is nothing loadable while recovering or failed. */
export function decideTrayOpen(state: LifecycleState): TrayOpenAction {
  return state === 'ERROR' || state === 'RECOVERING' || state === 'QUITTING' ? 'overlay' : 'window';
}
