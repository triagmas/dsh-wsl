/**
 * Path values that may cross a command line or a marker report.
 *
 * Launcher binaries (`isValidRuntimeBinary` in `isolation.ts`) keep their
 * stricter, space-free charset: they are passed to a shell wrapper as an argv
 * slot. Installation paths are different — a user can install Node.js under a
 * directory with a space — and they are always quoted when a command is built.
 * This validator allows spaces while still rejecting every shell metacharacter,
 * quote, control character, `..` and ambiguous segment.
 */

const SAFE_QUOTABLE_PATH = /^\/[A-Za-z0-9_./@+ -]+$/;

export const QUOTABLE_PATH_MAX = 4096;

/** Absolute POSIX path safe to quote into a command or marker line. */
export function isQuotablePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 2 || value.length > QUOTABLE_PATH_MAX) return false;
  if (!SAFE_QUOTABLE_PATH.test(value)) return false;
  if (value.includes('//')) return false;
  if (value.endsWith('/')) return false;
  const segments = value.split('/').slice(1);
  if (segments.length === 0) return false;
  return segments.every(
    (segment) => segment !== '' && segment !== '.' && segment !== '..' && segment === segment.trim(),
  );
}

/** True when `child` is `root` itself or lives strictly below it. */
export function isPathWithin(child: string, root: string): boolean {
  return child === root || child.startsWith(`${root}/`);
}
