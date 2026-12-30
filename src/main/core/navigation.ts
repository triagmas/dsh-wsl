/**
 * Navigation / popup / permission policy for the embedded WebUI.
 *
 * The window has no address bar and no tabs: the only loadable document is the
 * configured loopback origin. External HTTPS links may leave to the system
 * browser, but never localhost, LAN or literal IP targets.
 */
import {
  isAllowedNavigation,
  isSameLoopbackOrigin,
  isSafeExternalUrl,
  parseLoopbackOrigin,
} from '../backend/urls.js';

export type NavigationDecision =
  | { action: 'allow' }
  | { action: 'block'; reason: string }
  | { action: 'external'; url: string }
  | { action: 'external-blocked'; reason: string };

export interface NavigationContext {
  url: string;
  origin: string;
  isMainFrame: boolean;
  isUserInitiated: boolean;
}

export function decideNavigation(context: NavigationContext): NavigationDecision {
  if (isAllowedNavigation(context.url, context.origin)) return { action: 'allow' };

  let parsed: URL;
  try {
    parsed = new URL(context.url);
  } catch {
    return { action: 'block', reason: 'malformed-url' };
  }

  if (parsed.protocol === 'https:') {
    if (!context.isUserInitiated) return { action: 'external-blocked', reason: 'not-user-initiated' };
    if (!isSafeExternalUrl(context.url)) return { action: 'external-blocked', reason: 'unsafe-external-target' };
    return { action: 'external', url: context.url };
  }

  return { action: 'block', reason: `unsupported-scheme:${parsed.protocol.replace(':', '')}` };
}

/** `window.open` / target=_blank: popups are always denied, safe links leave. */
export function decideWindowOpen(url: string, origin: string): NavigationDecision {
  if (isAllowedNavigation(url, origin)) return { action: 'block', reason: 'popup-not-allowed' };
  if (isSafeExternalUrl(url)) return { action: 'external', url };
  return { action: 'block', reason: 'popup-not-allowed' };
}

/** Minimum time between two hand-offs to the system browser. */
export const EXTERNAL_HANDOFF_COOLDOWN_MS = 1500;

export interface ExternalHandoffContext {
  /** The app window that asked to open the link is focused (and therefore visible). */
  focused: boolean;
  /** When the previous hand-off happened; 0 means "never". */
  lastHandoffAt: number;
  now: number;
}

export type ExternalHandoffDecision =
  | { action: 'open' }
  | { action: 'block'; reason: 'window-not-focused' | 'too-frequent' };

/**
 * Gate for handing a URL to the system browser.
 *
 * Electron 45 exposes no user-gesture flag on `setWindowOpenHandler` and its
 * `disposition` is 'foreground-tab' both for a clicked `target=_blank` link and
 * for a bare `window.open()` call (verified against the shipped Electron), so a
 * gesture check cannot be spelled out in code. What can be enforced: the request
 * must come from the app window the user is actually looking at, and requests
 * are rate-limited, so remote content cannot silently spray the OS browser.
 */
export function decideExternalHandoff(context: ExternalHandoffContext): ExternalHandoffDecision {
  if (!context.focused) return { action: 'block', reason: 'window-not-focused' };
  if (
    context.lastHandoffAt !== 0 &&
    context.now - context.lastHandoffAt < EXTERNAL_HANDOFF_COOLDOWN_MS
  ) {
    return { action: 'block', reason: 'too-frequent' };
  }
  return { action: 'open' };
}

const ALLOWED_PERMISSIONS = new Set(['fullscreen', 'clipboard-sanitized-write']);

export interface PermissionContext {
  permission: string;
  details: unknown;
  /** Exact active loopback origin, recomputed at request time. */
  activeOrigin: string;
  /** True only for the single trusted backend WebContents. */
  fromBackendContents: boolean;
  windowVisible: boolean;
  /** Electron permission check handler origin, or null for request handler. */
  requestingOrigin: string | null;
}

/** Media kinds from either Electron permission detail shape, without trusting it. */
function requestedMediaKinds(record: Record<string, unknown>): string[] | null {
  let kinds: string[] = [];
  if (record.mediaTypes !== undefined) {
    if (!Array.isArray(record.mediaTypes)) return null;
    if (!record.mediaTypes.every((kind): kind is string => typeof kind === 'string')) return null;
    kinds = record.mediaTypes as string[];
  }
  if (record.mediaType !== undefined) {
    if (typeof record.mediaType !== 'string') return null;
    kinds.push(record.mediaType);
  }
  return kinds;
}

/**
 * Permission requests belong only to the single trusted backend WebContents on
 * the exact active loopback origin, in the main frame. The allowlist stays tiny:
 * fullscreen, sanitized clipboard writes and the microphone (for visible-window
 * voice input). Camera, geolocation, notifications and device access stay denied.
 */
export function decidePermission(context: PermissionContext): boolean {
  if (typeof context !== 'object' || context === null) return false;
  if (context.fromBackendContents !== true) return false;
  if (typeof context.activeOrigin !== 'string') return false;
  const active = parseLoopbackOrigin(context.activeOrigin);
  if (active === null) return false;
  if (typeof context.permission !== 'string') return false;
  if (typeof context.details !== 'object' || context.details === null || Array.isArray(context.details)) {
    return false;
  }
  const details = context.details as Record<string, unknown>;
  if (details.isMainFrame !== true) return false;
  if (typeof details.requestingUrl !== 'string') return false;
  // Only the same exact origin, no credentials and no other host/port/scheme.
  if (!isSameLoopbackOrigin(details.requestingUrl, context.activeOrigin)) return false;
  if (context.requestingOrigin !== null) {
    if (typeof context.requestingOrigin !== 'string' || context.requestingOrigin !== context.activeOrigin) {
      return false;
    }
  }
  if (details.securityOrigin !== undefined) {
    if (typeof details.securityOrigin !== 'string' || details.securityOrigin !== context.activeOrigin) return false;
  }
  if (details.embeddingOrigin !== undefined) {
    if (typeof details.embeddingOrigin !== 'string' || details.embeddingOrigin !== context.activeOrigin) return false;
  }
  if (ALLOWED_PERMISSIONS.has(context.permission)) return true;
  if (context.permission !== 'media') return false;
  // Voice input is microphone-only and only while the app window is visible.
  if (context.windowVisible !== true) return false;
  const kinds = requestedMediaKinds(details);
  if (kinds === null || kinds.length === 0) return false;
  // A camera request or an unknown kind refuses the whole request.
  return kinds.every((kind) => kind === 'audio');
}
