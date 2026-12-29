/**
 * Which DeepSeek Harness installation is really running (issue #17).
 *
 * DSH WSL no longer ships or prefers a private copy of `dsh`: the app must launch
 * the same executable an ordinary WSL terminal would launch. This module turns
 * the read-only inspection report into a typed description: which package manager
 * owns it, which prefix, whether that prefix is writable without elevated rights
 * and what version it reports — the facts the manual update window shows.
 *
 * Pure module: no fs, no Electron, no process spawning.
 */
import { isQuotablePath } from './safe-path.js';

/** Where the launcher found the executable. */
export type DshSource = 'login-shell' | 'path' | 'fallback' | 'custom';

/** How the installation is managed. Only `npm` can be updated by this app. */
export type InstallManager = 'npm' | 'pnpm' | 'unknown';

export interface DshInstallation {
  /** Executable path the launcher runs (may be a shim/symlink). */
  path: string;
  /** `readlink -f` result: the file the package manager really owns. */
  realPath: string;
  /** True when `path` is a symlink or a generated shim. */
  symlink: boolean;
  /** Version reported by the executable, `null` when unparseable. */  version: string | null;
  manager: InstallManager;
  /** Global prefix reported by the package manager, `null` when unknown. */
  prefix: string | null;
  /** Package directory inside the prefix, `null` when not an npm layout. */
  packageDir: string | null;
  /** True when the prefix can be written without sudo/UAC. */
  writable: boolean;
  /**
   * Absolute path of the package manager binary that reported this installation
   * (npm or pnpm), `null` when it could not be identified safely.
   */
  managerPath: string | null;
  source: DshSource;
  /** Number of processes running from this installation that the app does not own. */
  foreignProcesses: number;
  /**
   * Their pids. A count cannot separate "another session the owner is using"
   * from "the managed backend that is about to be stopped", so the plan needs the
   * list to know whether the only holder is the one it may stop itself.
   */
  foreignPids: number[];
  /**
   * Real path a **login shell** resolves for `dsh`, `null` when the distribution
   * has no login shell or it resolves nothing.
   *
   * The product promise is that DSH WSL runs the executable an ordinary terminal
   * runs. The inspection records both sides, so the plan can refuse an
   * installation the terminal would not actually use and the post-update check
   * can prove that both resolve to the same file.
   */
  loginShellRealPath: string | null;
  /** Version that login-shell executable reports, `null` when unknown. */
  loginShellVersion: string | null;
}

/** Marker the inspection script prints before every `key=value` line. */
export const INSPECT_MARKER = '__dsh_wsl_inspect__';

// Commas are needed for the pid list (`foreignpids=194,500`), and spaces are
// allowed in installation paths (quoted in commands, validated by isQuotablePath).
// Every other value is still validated on its own where it is used.
const SAFE_MARKER_VALUE = /^[\w./@+, -]*$/;

const EXACT_VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[0-9A-Za-z][0-9A-Za-z.-]{0,31})?$/;

function asPath(value: string): string | null {
  return isQuotablePath(value) ? value : null;
}

function asVersion(value: string): string | null {
  return EXACT_VERSION.test(value) ? value : null;
}

function asCount(value: string): number {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function asManager(value: string): InstallManager {
  return value === 'npm' || value === 'pnpm' ? value : 'unknown';
}

function asSource(value: string): DshSource {
  return value === 'login-shell' || value === 'path' || value === 'custom' ? value : 'fallback';
}

export interface SharedDshReport {
  /** False when the distribution has no `dsh` at all. */
  found: boolean;
  installation: DshInstallation | null;
  /** The legacy private `<root>/runtime/bin/dsh` still exists on disk. */
  legacyRuntimePresent: boolean;
}

/**
 * Parse the inspection report.
 *
 * Unknown or malformed values never become a usable path: a report the app
 * cannot fully trust resolves to `found: false`, so the caller refuses to update
 * instead of guessing which file to overwrite.
 */
export function parseSharedDshReport(text: string): SharedDshReport {
  const fields = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\0/g, '').trim();
    if (!line.startsWith(`${INSPECT_MARKER} `)) continue;
    const body = line.slice(INSPECT_MARKER.length + 1);
    const index = body.indexOf('=');
    if (index <= 0) continue;
    const key = body.slice(0, index);
    const value = body.slice(index + 1).trim();
    if (!/^[a-z]+$/.test(key) || !SAFE_MARKER_VALUE.test(value)) continue;
    fields.set(key, value);
  }

  const legacyRuntimePresent = fields.get('legacy') === 'yes';
  if (fields.get('found') !== 'yes') return { found: false, installation: null, legacyRuntimePresent };

  const path = asPath(fields.get('path') ?? '');
  const realPath = asPath(fields.get('real') ?? '');
  if (path === null || realPath === null) return { found: false, installation: null, legacyRuntimePresent };

  const prefix = asPath(fields.get('prefix') ?? '');
  const packageDir = asPath(fields.get('package') ?? '');
  const managerPath = asPath(fields.get('managerbin') ?? '');
  const version = asVersion(fields.get('version') ?? '');
  const loginShellRealPath = asPath(fields.get('loginreal') ?? '');
  const loginShellVersion = asVersion(fields.get('loginversion') ?? '');

  return {
    found: true,
    legacyRuntimePresent,
    installation: {
      path,
      realPath,
      symlink: fields.get('link') === 'yes',
      version,
      manager: asManager(fields.get('manager') ?? ''),
      prefix,
      packageDir,
      writable: fields.get('writable') === 'yes',
      managerPath,
      source: asSource(fields.get('source') ?? ''),
      foreignProcesses: asCount(fields.get('foreign') ?? '0'),
      foreignPids: asPids(fields.get('foreignpids') ?? ''),
      loginShellRealPath,
      loginShellVersion,
    },
  };
}

/** A comma separated pid list; anything that is not a plain pid is dropped. */
function asPids(value: string): number[] {
  const pids: number[] = [];
  for (const part of value.split(',')) {
    const trimmed = part.trim();
    if (!/^[0-9]{1,10}$/.test(trimmed)) continue;
    const pid = Number(trimmed);
    if (Number.isSafeInteger(pid) && pid > 0 && !pids.includes(pid)) pids.push(pid);
  }
  return pids;
}

/** Human-readable installation scope for the UI, derived from the npm prefix. */
export function describeInstallScope(prefix: string | null): string {
  if (prefix === null) return 'unknown';
  if (prefix === '/usr/local' || prefix === '/usr') return `system-wide (${prefix})`;
  if (prefix.startsWith('/opt/')) return `system-wide (${prefix})`;
  return `user (${prefix})`;
}
