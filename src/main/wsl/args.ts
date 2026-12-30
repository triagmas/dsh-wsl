/**
 * `wsl.exe` invocation builders.
 *
 * Every argument is a fixed literal or a validated value placed in its own
 * array slot: nothing is concatenated into a shell string. Linux-side script
 * text is a module constant; per-launch values arrive as positional parameters.
 */
import { LOOPBACK_HOST } from '../../shared/types.js';
import {
  ISOLATION_DISABLED,
  isValidIsolationRoot,
  isValidRuntimeBinary,
} from '../core/isolation.js';
import { normalizeWorkspacePath } from '../core/workspace.js';

export const WSL_EXE = 'wsl.exe';

/**
 * Prints the Linux PID that will own the web server, then replaces itself with
 * the server process (same PID), so the PID we record stays valid.
 *
 * `$0` = resolved dsh path, `$1` = host, `$2` = port, `$3` = isolation root
 * (or `-`), `$4` = resolved node binary (or `-`), `$5` = workspace.
 *
 * Isolation here is **data** isolation only (`DSH_HOME`, `DSH_AGENTS_HOME`,
 * caches, temp, workspace). The executable is the one the distribution already
 * has, selected by `RESOLVE_RUNTIME_SCRIPT`; nothing is prepended to `PATH` from
 * an app-private runtime, so `dsh` inside the backend is the same installation
 * an ordinary terminal runs (issue #17).
 *
 * The directory of the resolved Node.js is prepended to `PATH` **regardless of
 * isolation** (issue #24): an npm-installed `dsh` is a `#!/usr/bin/env node`
 * shim, and `wsl.exe --exec /bin/bash` starts with a minimal PATH that has no
 * `~/.local/bin`, so without it the backend dies with exit 127 as soon as the
 * user turns data isolation off.
 *
 * Everything path-related happens here, inside the distribution: `~` expands
 * against the Linux home and the working directory is entered by the shell, so
 * the launch does not depend on `wsl.exe --cd` understanding a tilde-prefixed
 * subpath. Every value is a validated positional argument, never interpolated
 * shell text.
 *
 * Exit codes: 64 malformed argument, 65 unusable workspace, 66 unsafe isolation
 * root, 67 symlinked or missing isolation directory, 68 unsafe private state
 * (wrong owner, mode other than 0700, or a filesystem whose effective privacy
 * cannot be verified on an existing root/managed directory).
 */
const PRIVATE_DIR_CHECK = [
  // Mode 0700 is only meaningful on a filesystem whose ownership/mode
  // enforcement we can trust. DrvFS/ACL, network, FUSE and unknown mounts are
  // refused instead of reporting a profile as private when it may not be.
  'check_private_fs() {',
  'p="$1"; label="$2";',
  'fs=$(stat -f -c %T "$p" 2>/dev/null) || { echo "wsl-web-shell: could not verify the filesystem holding $label; unsupported or unverified storage is refused (DrvFS/ACL cannot be proven private)" >&2; exit 68; };',
  'case "$fs" in ext2/ext3|ext3|ext4|xfs|btrfs|f2fs|tmpfs|zfs|jfs|reiserfs|nilfs2|overlay) ;;',
  '*) echo "wsl-web-shell: $label is on unsupported filesystem $fs; owner-only (mode 700) privacy cannot be verified (DrvFS/ACL/network filesystems are refused)" >&2; exit 68;; esac;',
  '};',
  'check_private_dir() {',
  'p="$1"; label="$2";',
  'if [ -L "$p" ] || [ ! -d "$p" ]; then echo "wsl-web-shell: $label is missing or a symlink" >&2; exit 67; fi;',
  'owner=$(stat -c %u "$p" 2>/dev/null) || { echo "wsl-web-shell: could not verify $label ownership and permissions; owner-only (mode 700) is required" >&2; exit 68; };',
  'mode=$(stat -c %a "$p" 2>/dev/null) || { echo "wsl-web-shell: could not verify $label ownership and permissions; owner-only (mode 700) is required" >&2; exit 68; };',
  'if [ "$owner" != "$(id -u)" ]; then echo "wsl-web-shell: $label is not owned by the current user; owner-only (mode 700) is required" >&2; exit 68; fi;',
  'if [ "$mode" != "700" ]; then echo "wsl-web-shell: $label must be owner-only (mode 700); refusing unsafe permissions. Fix the directory mode manually or move it to a filesystem that presents owner-only directories (DrvFS/ACL may not)" >&2; exit 68; fi;',
  'check_private_fs "$p" "$label";',
  '};',
];

export const START_WRAPPER_SCRIPT = [
  'dsh="$0"; host="$1"; port="$2"; root="$3"; node="$4"; ws="$5"; iroot="";',
  ...PRIVATE_DIR_CHECK,
  'if [ "$root" != "-" ]; then',
  'case "$root" in "~"|"~/") echo "wsl-web-shell: isolation root must be a dedicated subtree" >&2; exit 66;;',
  '"~/"*) rz="${root#"~/"}"; rbase="$HOME";;',
  '/*) [ "$root" = "/" ] && { echo "wsl-web-shell: isolation root must not be the filesystem root" >&2; exit 66; }; rz="${root#/}"; rbase="";;',
  '*) echo "wsl-web-shell: rejected isolation root" >&2; exit 64;; esac;',
  'case "$rz" in *[!A-Za-z0-9._~/@+-]*) echo "wsl-web-shell: rejected isolation root" >&2; exit 64;; esac;',
  'case "/$rz/" in *"/../"*|*"/./"*|*"//"*) echo "wsl-web-shell: rejected isolation root" >&2; exit 66;; esac;',
  'case "$rz" in */*) ;; *) echo "wsl-web-shell: isolation root must be a dedicated subtree" >&2; exit 66;; esac;',
  'if [ -n "$rbase" ]; then home_real=$(cd "$HOME" && pwd -P) || exit 67; iroot="$home_real/$rz"; else home_real=""; iroot="/$rz"; fi;',
  'walked="$home_real"; for seg in $(printf "%s" "$rz" | tr "/" " "); do walked="$walked/$seg"; if [ -L "$walked" ]; then echo "wsl-web-shell: symlink in isolation path" >&2; exit 67; fi; done;',
  '[ -d "$iroot" ] && [ ! -L "$iroot" ] || { echo "wsl-web-shell: isolation root is missing or a symlink" >&2; exit 67; };',
  'real=$(cd "$iroot" && pwd -P) || exit 67;',
  '[ "$real" = "$iroot" ] || { echo "wsl-web-shell: isolation root resolves outside its configured path" >&2; exit 67; };',
  'check_private_dir "$iroot" "isolation root";',
  'for d in dsh-home agents cache tmp workspace update; do',
  'cur="$iroot"; for seg in $(printf "%s" "$d" | tr "/" " "); do cur="$cur/$seg"; if [ -L "$cur" ]; then echo "wsl-web-shell: isolation directory is a symlink" >&2; exit 67; fi; done;',
  '[ -d "$iroot/$d" ] && [ ! -L "$iroot/$d" ] || { echo "wsl-web-shell: isolation directory is missing or a symlink" >&2; exit 67; };',
  'check_private_dir "$iroot/$d" "isolation directory";',
  'done;',
  'fi;',
  'case "$ws" in "~") if [ -n "$iroot" ]; then ws="$iroot/workspace"; else ws="$HOME"; fi;; "~/"*) ws="$HOME/${ws#"~/"}";; /*) ;; *) echo "wsl-web-shell: rejected workspace" >&2; exit 64;; esac;',
  '[ -d "$ws" ] || { echo "wsl-web-shell: workspace directory not found" >&2; exit 65; };',
  'cd "$ws" || exit 65;',
  'if [ -n "$iroot" ]; then',
  'export DSH_HOME="$iroot/dsh-home";',
  'export DSH_AGENTS_HOME="$iroot/agents";',
  'export XDG_CACHE_HOME="$iroot/cache";',
  'export TMPDIR="$iroot/tmp";',
  'export WSL_WEB_SHELL_ISOLATION_ROOT="$iroot";',
  'fi;',
  // Independent of isolation: the npm shim needs the runtime Node.js on PATH.
  'if [ "$node" != "-" ]; then export PATH="$(dirname "$node"):$PATH"; fi;',
  'printf "%s %s\\n" "__dsh_web_shell_pid__" "$$";',
  'exec "$dsh" web --host "$host" --port "$port" --no-open',
].join(' ');

export const PID_MARKER = '__dsh_web_shell_pid__';

/**
 * `sh -c SCRIPT arg0 arg1 ...` puts the first operand into `$0`, so every
 * script invoked without a meaningful `$0` receives this fixed label and reads
 * its real parameters from `$1`, `$2`, ...
 */
export const SCRIPT_ARGV0 = 'wsl-web-shell';

/**
 * Create the isolated **data** environment (`DSH_HOME`, agents home, caches,
 * temp, workspace and the compatibility `update` scratch directory) before the
 * backend starts. No package is installed and no executable is copied here: the
 * backend runs the distribution's own `dsh` (issue #17).
 *
 * Safety rules, all enforced before the first write:
 * - the root must be a dedicated subtree (`/`, `~`, `~/`, `~/x`, `/x` are
 *   rejected) with no `.`/`..`/empty segments;
 * - no component from the home (or filesystem root) down to the root may be a
 *   symlink, so `mkdir -p` can never be redirected outside the configured tree;
 * - every managed subdirectory is re-checked after creation for symlinks and
 *   canonical placement;
 * - only `mkdir -p` is used: pre-existing content is neither changed nor
 *   removed.
 *
 * Exit codes: 64 malformed argument, 66 unsafe root, 67 symlink or non-canonical
 * placement, 68 unsafe owner/mode on an existing root or managed directory,
 * 70 creation failed. Existing paths are never chmod'ed or chowned: an unsafe
 * profile is refused with a clear message instead.
 */
export const PREPARE_ISOLATION_SCRIPT = [
  'root="$1";',
  ...PRIVATE_DIR_CHECK,
  'case "$root" in',
  '"~"|"~/") echo "wsl-web-shell: isolation root must be a dedicated subtree" >&2; exit 66;;',
  '"~/"*) rel="${root#"~/"}"; base="$HOME";;',
  '/*) if [ "$root" = "/" ]; then echo "wsl-web-shell: isolation root must not be the filesystem root" >&2; exit 66; fi; rel="${root#/}"; base="";;',
  '*) echo "wsl-web-shell: rejected isolation root" >&2; exit 64;; esac;',
  'case "$root" in *[!A-Za-z0-9._~/@+-]*) echo "wsl-web-shell: rejected isolation root" >&2; exit 64;; esac;',
  'case "/$rel/" in *"/../"*|*"/./"*|*"//"*) echo "wsl-web-shell: rejected isolation root" >&2; exit 66;; esac;',
  'case "$rel" in */*) ;; *) echo "wsl-web-shell: isolation root must be a dedicated subtree" >&2; exit 66;; esac;',
  'if [ -n "$base" ]; then home_real=$(cd "$HOME" && pwd -P) || exit 67; walked="$HOME"; expected="$home_real/$rel"; else walked=""; expected="/$rel"; fi;',
  'for seg in $(printf "%s" "$rel" | tr "/" " "); do walked="$walked/$seg"; if [ -L "$walked" ]; then echo "wsl-web-shell: symlink in isolation path" >&2; exit 67; fi; done;',
  'if [ -n "$base" ]; then [ "$expected" = "$home_real" ] && { echo "wsl-web-shell: isolation root must not be the home directory" >&2; exit 66; }; fi;',
  // Check the storage that will hold a not-yet-existing root before creating
  // anything, so an unsupported filesystem is refused without leaving dirs.
  'probe="$expected"; while [ ! -d "$probe" ]; do probe=$(dirname "$probe"); done;',
  'check_private_fs "$probe" "isolation storage";',
  'umask 077;',
  'mkdir -p "$expected" || exit 70;',
  '[ ! -L "$expected" ] || { echo "wsl-web-shell: isolation root is a symlink" >&2; exit 67; };',
  'real=$(cd "$expected" && pwd -P) || exit 67;',
  '[ "$real" = "$expected" ] || { echo "wsl-web-shell: isolation root resolves outside its configured path" >&2; exit 67; };',
  'check_private_dir "$expected" "isolation root";',
  'for d in dsh-home agents cache tmp workspace update; do',
  'cur="$expected"; for seg in $(printf "%s" "$d" | tr "/" " "); do cur="$cur/$seg"; if [ -L "$cur" ]; then echo "wsl-web-shell: isolation directory is a symlink" >&2; exit 67; fi; done;',
  'mkdir -p "$expected/$d" || exit 70;',
  '[ ! -L "$expected/$d" ] || { echo "wsl-web-shell: isolation directory is a symlink" >&2; exit 67; };',
  '[ "$(cd "$expected/$d" && pwd -P)" = "$expected/$d" ] || { echo "wsl-web-shell: isolation directory resolves outside its configured path" >&2; exit 67; };',
  'check_private_dir "$expected/$d" "isolation directory";',
  'done;',
  'printf "%s\\n" "$expected"',
].join(' ');

/**
 * Locate the DeepSeek Harness executable that this distribution already has.
 *
 * Order is the order an ordinary terminal sees (issue #17):
 * 1. a configured absolute path, when the user pinned one;
 * 2. `command -v dsh` in a **login shell** — the same lookup `dsh web` uses in
 *    the user's terminal, so the app and the terminal share one installation;
 * 3. `command -v dsh` in the minimal `--exec` environment;
 * 4. the conventional install locations as a last resort.
 *
 * There is deliberately **no** app-private runtime: the app never ships, copies
 * or prefers its own `dsh`, and never silently installs one. `legacy=yes` only
 * reports that an older private runtime is still on disk; it is not selected.
 *
 * `$0` = isolation root (`-` when disabled), `$1` = configured executable (`-`).
 */
export const RESOLVE_RUNTIME_SCRIPT = [
  'iso="$1"; want="$2";',
  'case "$iso" in "~") iso="$HOME";; "~/"*) iso="$HOME/${iso#"~/"}" ;; /*) ;; *) iso="";; esac;',
  // Canonical root: `pwd -P` resolves a symlinked `$HOME`, so the app can report
  // exactly where the isolated data lives.
  'root="";',
  'if [ -n "$iso" ] && [ -d "$iso" ]; then root="$(cd "$iso" && pwd -P 2>/dev/null)" || root=""; fi;',
  'printf "root=%s\n" "$root";',
  'legacy=no; if [ -n "$root" ] && [ -x "$root/runtime/bin/dsh" ]; then legacy=yes; fi;',
  'printf "legacy=%s\n" "$legacy";',
  'node="";',
  'for c in "$HOME/.local/bin/node" /usr/local/bin/node /usr/bin/node; do',
  'if [ -x "$c" ]; then node="$c"; break; fi; done;',
  'if [ -z "$node" ]; then p=$(command -v node 2>/dev/null) && [ -x "$p" ] && node="$p"; fi;',
  'printf "node=%s\n" "$node";',
  // npm-installed shims start with `#!/usr/bin/env node`, so `--version` and the
  // login-shell lookup need node on PATH even in the minimal `--exec` environment.
  'if [ -n "$node" ]; then PATH="$(dirname "$node"):$PATH"; export PATH; fi;',
  'dsh=""; source="";',
  'case "$want" in',
  '-|"") ;;',
  '/*) if [ -x "$want" ]; then dsh="$want"; source="custom"; fi;;',
  'esac;',
  'if [ -z "$dsh" ] && { [ -z "$want" ] || [ "$want" = "-" ]; }; then',
  'if command -v bash >/dev/null 2>&1; then p=$(bash -lc "command -v dsh" 2>/dev/null | tr -d "\r" | tail -n 1); [ -n "$p" ] && [ -x "$p" ] && { dsh="$p"; source="login-shell"; }; fi;',
  'fi;',
  'if [ -z "$dsh" ]; then p=$(command -v dsh 2>/dev/null); [ -n "$p" ] && [ -x "$p" ] && { dsh="$p"; source="path"; }; fi;',
  'if [ -z "$dsh" ]; then for c in "$HOME/.local/bin/dsh" /usr/local/bin/dsh /usr/bin/dsh "$HOME/.npm-global/bin/dsh" "$HOME"/.nvm/versions/node/*/bin/dsh "$HOME"/.volta/bin/dsh; do',
  '[ -x "$c" ] && { dsh="$c"; source="fallback"; break; }; done; fi;',
  'printf "dsh=%s\n" "$dsh";',
  'printf "source=%s\n" "$source";',
  'exit 0',
].join(' ');

/**
 * Exit codes of the read-only process probe.
 *
 * Only `PROCESS_GONE_EXIT` proves absence (`/proc/<pid>` is gone or the process
 * is a zombie). Every other non-zero code is "unknown": the caller must preserve
 * the ownership record and must not signal or replace anything.
 */
export const PROCESS_GONE_EXIT = 44;

/**
 * Read start time, state and command line of a Linux PID. The start time guards
 * against PID reuse; the state detects a zombie that no longer serves; the
 * command line proves the process is our backend.
 */
export const PROBE_PROCESS_SCRIPT = [
  'pid="$1";',
  `[ -d "/proc/$pid" ] || exit ${PROCESS_GONE_EXIT};`,
  '[ -r "/proc/$pid/stat" ] || exit 10;',
  '[ -r "/proc/$pid/cmdline" ] || exit 11;',
  'read -r st < "/proc/$pid/stat" || exit 12;',
  'rest=${st##*) };',
  'set -- $rest;',
  '[ $# -ge 20 ] || exit 13;',
  'state="$1";',
  'case "$state" in Z|X) exit 44 ;; esac;',
  'shift 19;',
  'printf "starttime=%s\\n" "$1";',
  'printf "state=%s\\n" "$state";',
  'printf "cmdline="; tr "\\000" " " < "/proc/$pid/cmdline"; printf "\\n"',
].join(' ');

const DISTRO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export class ArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArgumentError';
  }
}

export function assertDistroName(distro: string): string {
  if (typeof distro !== 'string' || !DISTRO_PATTERN.test(distro)) {
    throw new ArgumentError('invalid-wsl-distro-name');
  }
  return distro;
}

export function assertPort(port: number): number {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new ArgumentError('invalid-port');
  }
  return port;
}

/**
 * Workspace validation (shared with Settings, issue #8).
 *
 * The shell expands `~` and enters the directory, so the value must be `~`,
 * `~/...` or absolute with no structural or empty segments. A trailing slash is
 * conventional and is normalised away instead of failing the launch.
 */
export function assertWorkspace(workspace: string): string {
  const normalized = normalizeWorkspacePath(workspace);
  if (normalized === null) throw new ArgumentError('invalid-workspace-path');
  return normalized;
}

export function assertDshPath(dshPath: string): string {
  if (typeof dshPath !== 'string' || !dshPath.startsWith('/') || dshPath.length > 4096) {
    throw new ArgumentError('invalid-dsh-path');
  }
  if (/[\0\r\n]/.test(dshPath) || dshPath.split('/').includes('..')) {
    throw new ArgumentError('invalid-dsh-path');
  }
  return dshPath;
}

export function assertLinuxPid(pid: number): number {
  if (!Number.isInteger(pid) || pid <= 1 || pid > 4_194_304) {
    throw new ArgumentError('invalid-linux-pid');
  }
  return pid;
}

/** `wsl.exe -l -q` — installed distribution names. */
export function buildListDistrosArgs(): string[] {
  return ['-l', '-q'];
}

/** Verify a user-supplied absolute executable path without running it. */
export function buildDshPathCheckArgs(distro: string, dshPath: string): string[] {
  return ['-d', assertDistroName(distro), '--exec', '/bin/test', '-x', assertDshPath(dshPath)];
}

/**
 * Version probe wrapper.
 *
 * `wsl.exe --exec` starts the executable directly with the distribution's
 * minimal PATH. An npm-installed `dsh` is a shell shim whose first line is
 * `#!/usr/bin/env node`, so the kernel needs `node` on PATH and fails with
 * `env: 'node': No such file or directory` (exit 127) when the runtime lives in
 * `~/.local/bin`. The launcher already resolves that Node.js binary for the
 * backend start, so the probe puts its directory in front of PATH the same way
 * the start wrapper does, instead of trusting an interactive profile.
 *
 * `$0` = executable, `$1` = resolved node binary (or `-`).
 */
export const VERSION_PROBE_SCRIPT = [
  'dsh="$0"; node="$1";',
  'if [ -n "$node" ] && [ "$node" != "-" ]; then export PATH="$(dirname "$node"):$PATH"; fi;',
  'exec "$dsh" --version',
].join(' ');

/**
 * Ask the selected executable for its version.
 *
 * `--version` is read-only and never touches a project, a session or the network.
 * Both paths are validated like every other launcher argument.
 */
export function buildDshVersionArgs(distro: string, dshPath: string, nodePath: string | null = null): string[] {
  const name = assertDistroName(distro);
  const dsh = assertDshPath(dshPath);
  if (nodePath === null) return ['-d', name, '--exec', dsh, '--version'];
  if (!isValidRuntimeBinary(nodePath)) throw new ArgumentError('invalid-runtime-binary');
  return ['-d', name, '--exec', '/bin/sh', '-c', VERSION_PROBE_SCRIPT, dsh, nodePath];
}

export interface StartServerOptions {
  distro: string;
  dshPath: string;
  port: number;
  workspace: string;
  host?: string;
  /** Isolated environment root (validated) and the resolved node binary. */
  isolationRoot: string;
  nodePath: string | null;
}

/**
 * Launch `dsh web` inside the distribution.
 * `--exec` avoids a shell for the outer command; the inner `bash` receives only
 * fixed script text plus validated positional values, so isolation variables are
 * exported by the distribution itself rather than forwarded from Windows.
 */
export function buildStartServerArgs(options: StartServerOptions): string[] {
  const host = options.host ?? LOOPBACK_HOST;
  if (host !== LOOPBACK_HOST) throw new ArgumentError('invalid-bind-host');
  if (options.isolationRoot !== ISOLATION_DISABLED && !isValidIsolationRoot(options.isolationRoot)) {
    throw new ArgumentError('invalid-isolation-root');
  }
  if (options.nodePath !== null && !isValidRuntimeBinary(options.nodePath)) {
    throw new ArgumentError('invalid-runtime-binary');
  }
  return [
    '-d',
    assertDistroName(options.distro),
    '--exec',
    '/bin/bash',
    '-c',
    START_WRAPPER_SCRIPT,
    assertDshPath(options.dshPath),
    host,
    String(assertPort(options.port)),
    options.isolationRoot,
    options.nodePath ?? ISOLATION_DISABLED,
    assertWorkspace(options.workspace),
  ];
}

/** Create the isolated environment directories before the backend starts. */
export function buildPrepareIsolationArgs(distro: string, root: string): string[] {
  if (!isValidIsolationRoot(root)) throw new ArgumentError('invalid-isolation-root');
  return ['-d', assertDistroName(distro), '--exec', '/bin/sh', '-c', PREPARE_ISOLATION_SCRIPT, SCRIPT_ARGV0, root];
}

/**
 * Resolve the existing `dsh` and `node` inside the distribution (read-only).
 *
 * `configuredPath` is a user-pinned executable; it is validated but never
 * invented by the app. Without it the distribution's own installation is used.
 */
export function buildResolveRuntimeArgs(
  distro: string,
  isolationRoot: string | null,
  configuredPath: string | null = null,
): string[] {
  const iso = isolationRoot === null ? ISOLATION_DISABLED : isolationRoot;
  if (iso !== ISOLATION_DISABLED && !isValidIsolationRoot(iso)) throw new ArgumentError('invalid-isolation-root');
  const want = configuredPath === null ? ISOLATION_DISABLED : assertDshPath(configuredPath);
  return [
    '-d',
    assertDistroName(distro),
    '--exec',
    '/bin/sh',
    '-c',
    RESOLVE_RUNTIME_SCRIPT,
    SCRIPT_ARGV0,
    iso,
    want,
  ];
}

export function buildProbeProcessArgs(distro: string, pid: number): string[] {
  return [
    '-d',
    assertDistroName(distro),
    '--exec',
    '/bin/sh',
    '-c',
    PROBE_PROCESS_SCRIPT,
    SCRIPT_ARGV0,
    String(assertLinuxPid(pid)),
  ];
}

/**
 * Find the process that listens on one TCP port (read-only).
 *
 * Ownership of an unrecorded listener can only be argued from its command line,
 * and that needs the PID, which lives inside WSL. Node.js is already required to
 * run the backend, so the helper uses the resolved runtime instead of assuming
 * iproute2 (`ss`) is installed. The script prints the PID and exits; it never
 * signals anything.
 */
export const FIND_PORT_OWNER_SCRIPT = String.raw`const fs = require('fs');
const port = Number(process.argv[process.argv.length - 1]);
if (!Number.isInteger(port) || port < 1 || port > 65535) process.exit(2);
const hex = port.toString(16).toUpperCase().padStart(4, '0');
const inodes = new Set();
for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) { continue; }
  for (const line of text.split('\n').slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 10) continue;
    if (!fields[1].endsWith(':' + hex)) continue;
    if (fields[3] !== '0A') continue;
    inodes.add(fields[9]);
  }
}
if (inodes.size === 0) process.exit(3);
for (const pid of fs.readdirSync('/proc')) {
  if (!/^\d+$/.test(pid)) continue;
  let fds = [];
  try { fds = fs.readdirSync('/proc/' + pid + '/fd'); } catch (error) { continue; }
  for (const fd of fds) {
    let link = '';
    try { link = fs.readlinkSync('/proc/' + pid + '/fd/' + fd); } catch (error) { continue; }
    if (!link.startsWith('socket:[')) continue;
    if (inodes.has(link.slice(8, -1))) { process.stdout.write(pid); process.exit(0); }
  }
}
process.exit(4);`;

export function buildFindPortOwnerArgs(distro: string, nodePath: string, port: number): string[] {
  if (!isValidRuntimeBinary(nodePath)) throw new ArgumentError('invalid-runtime-binary');
  return ['-d', assertDistroName(distro), '--exec', nodePath, '-e', FIND_PORT_OWNER_SCRIPT, String(assertPort(port))];
}

/**
 * How long the distribution keepalive sleeps, in seconds.
 *
 * The value doubles as the marker: an idle sleep of this exact length is how the
 * app recognises a keepalive it started before, so repeated starts reuse one
 * session instead of piling them up.
 */
export const KEEPALIVE_SLEEP_SECONDS = 2147483647;

/**
 * Marker printed by the keepalive wrapper before it execs the sleep.
 *
 * The wrapper prints the Linux PID so the gateway can keep the two PID domains
 * apart; the environment marker distinguishes this app's keepalive from an
 * unrelated long sleep (including the owner's live DSH keepalive). Repeated
 * starts reuse only a session carrying both the exact sleep arguments and the
 * marker.
 */
export const KEEPALIVE_PID_MARKER = '__dsh_keepalive_pid__';
export const KEEPALIVE_MARKER_ENV = 'DSH_WSL_KEEPALIVE=1';

/**
 * Hold a distribution open without starting or touching any backend.
 *
 * WSL2 powers a distribution off about ten seconds after its last `wsl.exe`
 * client exits, which kills everything inside it. While the app is attached to a
 * backend it does not own it has no client of its own, so it keeps this one.
 * The session is deliberately left behind: quitting the app must never take the
 * distribution, and the owner's backend, down with it. The Windows helper that
 * owns the wsl.exe child is detached; the console child itself is not (see
 * `gateway.ensureKeepalive` and `detached-helper.ts`).
 */
export function buildKeepaliveArgs(distro: string): string[] {
  return [
    '-d',
    assertDistroName(distro),
    '--exec',
    '/bin/sh',
    '-c',
    `export DSH_WSL_KEEPALIVE=1; printf "%s %s\\n" "${KEEPALIVE_PID_MARKER}" "$$"; exec sleep ${KEEPALIVE_SLEEP_SECONDS}`,
  ];
}

/**
 * Find this app's keepalive session (read-only).
 *
 * With an optional expected Linux PID, only that PID is accepted. A process
 * without the marker environment is never claimed, so the app never adopts or
 * interferes with a live DSH keepalive it did not start.
 */
export const FIND_KEEPALIVE_SCRIPT = String.raw`const fs = require('fs');
const args = process.argv.slice(1);
const want = args[0];
const wantPid = args[1] || '';
for (const pid of fs.readdirSync('/proc')) {
  if (!/^\d+$/.test(pid)) continue;
  if (wantPid !== '' && pid !== wantPid) continue;
  let raw = '';
  try { raw = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8'); } catch (error) { continue; }
  if (raw === '') continue;
  const argv = raw.split('\u0000');
  if (argv.length < 2 || argv[0] !== 'sleep' || argv[1] !== want) continue;
  let env = '';
  try { env = fs.readFileSync('/proc/' + pid + '/environ', 'utf8'); } catch (error) { continue; }
  if (!env.split('\u0000').includes('${KEEPALIVE_MARKER_ENV}')) continue;
  process.stdout.write(pid);
  process.exit(0);
}
process.exit(3);`;

export function buildFindKeepaliveArgs(distro: string, nodePath: string): string[] {
  if (!isValidRuntimeBinary(nodePath)) throw new ArgumentError('invalid-runtime-binary');
  return [
    '-d',
    assertDistroName(distro),
    '--exec',
    nodePath,
    '-e',
    FIND_KEEPALIVE_SCRIPT,
    String(KEEPALIVE_SLEEP_SECONDS),
  ];
}

/** Probe one exact Linux keepalive PID (read-only). */
export function buildKeepaliveProbeArgs(distro: string, nodePath: string, pid: number): string[] {
  return [...buildFindKeepaliveArgs(distro, nodePath), String(assertLinuxPid(pid))];
}

/** Exit codes of the guarded signal script. */
export const SIGNAL_GONE_EXIT = 44;
export const SIGNAL_MISMATCH_EXIT = 45;
export const SIGNAL_FOREIGN_EXIT = 46;
export const SIGNAL_ERROR_EXIT = 47;

/**
 * Re-read the process identity inside the distribution immediately before the
 * signal is delivered.
 *
 * A probe followed by a separate `wsl.exe` signal has a window in which the PID
 * can be recycled or the command line can change. This script checks start time,
 * state, command line, profile, host and port again in the same shell invocation
 * and only then delivers the named signal. It is not a pidfd: the residual
 * check-to-kill window is unavoidable with `/proc` + `kill`, which is why exit
 * codes distinguish gone, mismatch, foreign and failure instead of reporting
 * success blindly.
 */
function signalScript(signal: 'TERM' | 'KILL'): string {
  return [
    'start="$1"; port="$2"; pid="$3"',
    `[ -d "/proc/$pid" ] || exit ${SIGNAL_GONE_EXIT}`,
    `[ -r "/proc/$pid/stat" ] || exit ${SIGNAL_ERROR_EXIT}`,
    `read -r st < "/proc/$pid/stat" || exit ${SIGNAL_ERROR_EXIT}`,
    'rest=${st##*) }',
    'set -- $rest',
    `[ $# -ge 20 ] || exit ${SIGNAL_ERROR_EXIT}`,
    'state="$1"',
    `case "$state" in Z|X) exit ${SIGNAL_GONE_EXIT} ;; esac`,
    'shift 19',
    'cur="$1"',
    `[ "$cur" = "$start" ] || exit ${SIGNAL_MISMATCH_EXIT}`,
    `[ -r "/proc/$pid/cmdline" ] || exit ${SIGNAL_ERROR_EXIT}`,
    `cmd="$(tr "\\000" " " < "/proc/$pid/cmdline" 2>/dev/null)" || exit ${SIGNAL_ERROR_EXIT}`,
    `case " $cmd " in *dsh*) ;; *) exit ${SIGNAL_FOREIGN_EXIT} ;; esac`,
    'seen_web=no; seen_host=no; seen_port=no; prev=""',
    'oldifs="$IFS"; IFS=" "',
    'for tok in $cmd; do',
    'case "$tok" in web) seen_web=yes ;; esac',
    'if [ "$prev" = "--host" ] && [ "$tok" = "127.0.0.1" ]; then seen_host=yes; fi',
    'if [ "$prev" = "--port" ] && [ "$tok" = "$port" ]; then seen_port=yes; fi',
    'prev="$tok"',
    'done',
    'IFS="$oldifs"',
    `[ "$seen_web" = yes ] && [ "$seen_host" = yes ] && [ "$seen_port" = yes ] || exit ${SIGNAL_FOREIGN_EXIT}`,
    `kill -s ${signal} "$pid" 2>/dev/null || exit ${SIGNAL_ERROR_EXIT}`,
  ].join('\n');
}

export interface SignalIdentity {
  /** `/proc/<pid>/stat` field 22, verified again inside the signal script. */
  startTime: string;
  /** Port the backend serves on, verified in its command line. */
  port: number;
}

/** POSIX signal delivery by number-free name to one re-verified PID. */
export function buildSignalArgs(
  distro: string,
  pid: number,
  signal: 'TERM' | 'KILL',
  identity: SignalIdentity,
): string[] {
  if (typeof identity.startTime !== 'string' || !/^\d{1,20}$/.test(identity.startTime)) {
    throw new ArgumentError('invalid-process-start-time');
  }
  return [
    '-d',
    assertDistroName(distro),
    '--exec',
    '/bin/sh',
    '-c',
    signalScript(signal),
    SCRIPT_ARGV0,
    identity.startTime,
    String(assertPort(identity.port)),
    String(assertLinuxPid(pid)),
  ];
}

export function buildDistroProbeArgs(distro: string): string[] {
  return ['-d', assertDistroName(distro), '--exec', '/bin/true'];
}

export function buildWslVersionArgs(): string[] {
  return ['--version'];
}

export function buildWslStatusArgs(): string[] {
  return ['--status'];
}
