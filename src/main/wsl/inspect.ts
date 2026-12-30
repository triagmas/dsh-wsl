/**
 * Read-only inspection of the installation the launcher uses (issue #17).
 *
 * Moved out of the former updater: DSH WSL no longer replaces the installation,
 * but the manual instructions still need the exact executable, the package
 * manager, the prefix and the processes that run from it. The script only reads
 * and prints; it never writes, installs or signals anything.
 */
import { ArgumentError, assertDistroName } from './args.js';
import { isValidRuntimeBinary } from '../core/isolation.js';
import { DSH_PACKAGE } from '../core/manual-update.js';
import { INSPECT_MARKER } from '../core/dsh-locate.js';
import { isQuotablePath } from '../core/safe-path.js';

/**
 * Self-identifying text embedded in the script that scans `/proc`.
 *
 * `sh -c <script> <args…>` puts the whole script into the command line of the
 * shell and of every subshell it forks. The process scan must not count those as
 * "another DSH process", so any command line carrying this marker is skipped.
 */
const SELF_MARKER = '__dsh_wsl_self__';

function assertAbsolutePath(value: unknown): string {
  if (!isQuotablePath(value)) {
    throw new ArgumentError('invalid-absolute-path');
  }
  return value;
}

/** `dsh --version` reader with an exact-comparison result. */
const VERSION_HELPER = [
  'version_of() {',
  'out="$("$1" --version 2>/dev/null | tr -d "\\r" | head -n 1)" || out=""',
  'out="$(printf "%s" "$out" | sed -e "s/^[[:space:]]*//" -e "s/[[:space:]]*$//")"',
  'case "$out" in dsh[[:space:]]*) out="${out#dsh}" ;; esac',
  'out="$(printf "%s" "$out" | awk "{print \\$1}")"',
  'out="${out#v}"',
  'printf "%s" "$out"',
  '}',
].join('\n');

/**
 * List the pids that run from the inspected installation.
 *
 * The report is informational: the app never signals these processes. `$1` is
 * the real executable path, `$2` the app-owned pid to exclude (`-` for none).
 * The scan excludes itself through {@link SELF_MARKER}.
 */
const FOREIGN_HELPER = [
  'foreign_list() {',
  'target="$1"; own="$2"; out=""',
  'for d in /proc/[0-9]*; do',
  'pid="${d#/proc/}"',
  '[ "$pid" = "$$" ] && continue',
  '[ "$own" != "-" ] && [ "$pid" = "$own" ] && continue',
  '[ -r "$d/cmdline" ] || continue',
  'cmd="$(tr "\\000" " " < "$d/cmdline" 2>/dev/null || true)"',
  `case "$cmd" in *"${SELF_MARKER}"*) continue ;; esac`,
  'case "$cmd" in *"$target"*) out="$out${out:+,}$pid" ;; esac',
  'done',
  'printf "%s" "$out"',
  '}',
  'foreign_count() {',
  'target="$1"; own="$2"; n=0',
  'for pid in $(printf "%s" "$(foreign_list "$target" "$own")" | tr "," " "); do n=$((n+1)); done',
  'printf "%s" "$n"',
  '}',
].join('\n');

/** Package-manager discovery used by the read-only inspection script. */
const MANAGER_HELPERS = [
  'manager="unknown"; prefix=""; pkg=""; managerbin="-"; npm_bin=""; pnpm_bin=""',
  'try_npm() {',
  'c="$1"',
  '[ -n "$c" ] && [ -x "$c" ] || return 1',
  'pout="$("$c" prefix -g 2>/dev/null)"; pstatus=$?',
  '[ "$pstatus" -eq 0 ] || return 1',
  'p="$(printf "%s" "$pout" | tr -d "\\r" | tail -n 1)"',
  'case "$p" in /*) ;; *) return 1 ;; esac',
  '[ -n "$npm_bin" ] || npm_bin="$c"',
  'preal="$(cd "$p" 2>/dev/null && pwd -P)" || preal="$p"',
  // Prove the exact target of `"$c" install -g --prefix "$p"`: POSIX npm
  // reports its global root for those parameters as `$p/lib/node_modules`.
  // Anything else (including the old `$p/node_modules` guess) is ambiguous.
  'rootout="$("$c" root -g --prefix "$p" 2>/dev/null)"; rootstatus=$?',
  '[ "$rootstatus" -eq 0 ] || return 1',
  'root="$(printf "%s" "$rootout" | tr -d "\\r" | tail -n 1)"',
  'case "$root" in /*) ;; *) return 1 ;; esac',
  'rootreal="$(cd "$root" 2>/dev/null && pwd -P)" || rootreal="$root"',
  '[ "$rootreal" = "$preal/lib/node_modules" ] || return 1',
  `cand="$preal/lib/node_modules/${DSH_PACKAGE}"`,
  '[ -d "$cand" ] || return 1',
  'creal="$(cd "$cand" 2>/dev/null && pwd -P)" || creal="$cand"',
  'case "$real" in "$creal"/*) manager="npm"; prefix="$preal"; pkg="$creal"; managerbin="$c"; return 0 ;; esac',
  'return 1',
  '}',
  'scan_npm() {',
  'for c in "$HOME/.local/bin/npm" /usr/local/bin/npm /usr/bin/npm /bin/npm; do',
  'try_npm "$c" && return 0',
  'done',
  'oldifs="$IFS"; IFS=:; set -f',
  'for dir in $PATH; do',
  'if [ -n "$dir" ]; then try_npm "$dir/npm" && { IFS="$oldifs"; set +f; return 0; }; fi',
  'done',
  'IFS="$oldifs"; set +f',
  'return 1',
  '}',
  'try_pnpm() {',
  'c="$1"',
  '[ -n "$c" ] && [ -x "$c" ] || return 1',
  'pout="$("$c" root -g 2>/dev/null)"; pstatus=$?',
  '[ "$pstatus" -eq 0 ] || return 1',
  'p="$(printf "%s" "$pout" | tr -d "\\r" | tail -n 1)"',
  'case "$p" in /*) ;; *) return 1 ;; esac',
  '[ -n "$pnpm_bin" ] || pnpm_bin="$c"',
  'proot="$(cd "$p" 2>/dev/null && pwd -P)" || proot="$p"',
  // The install line passes `--global-dir <G>`. The exact same command must
  // resolve that directive back to the reported root; an empty or different
  // answer is ambiguous and is never attributed to pnpm.
  'case "$proot" in */node_modules) ;; *) return 1 ;; esac',
  'gdir="$(printf "%s" "$proot" | sed -n "s|^\\(/.*\\)/[0-9][0-9]*/node_modules$|\\1|p")"',
  '[ -n "$gdir" ] || return 1',
  'checkout="$("$c" --config.global-dir="$gdir" root -g 2>/dev/null)"; checkstatus=$?',
  '[ "$checkstatus" -eq 0 ] || return 1',
  'check="$(printf "%s" "$checkout" | tr -d "\\r" | tail -n 1)"',
  'case "$check" in /*) ;; *) return 1 ;; esac',
  'checkreal="$(cd "$check" 2>/dev/null && pwd -P)" || checkreal="$check"',
  '[ "$checkreal" = "$proot" ] || return 1',
  `cand="$proot/${DSH_PACKAGE}"`,
  '[ -d "$cand" ] || return 1',
  'creal="$(cd "$cand" 2>/dev/null && pwd -P)" || creal="$cand"',
  'case "$real" in "$creal"/*) manager="pnpm"; prefix="$proot"; pkg="$creal"; managerbin="$c"; return 0 ;; esac',
  'return 1',
  '}',
  'scan_pnpm() {',
  'for c in "$HOME/.local/bin/pnpm" /usr/local/bin/pnpm /usr/bin/pnpm /bin/pnpm; do',
  'try_pnpm "$c" && return 0',
  'done',
  'oldifs="$IFS"; IFS=:; set -f',
  'for dir in $PATH; do',
  'if [ -n "$dir" ]; then try_pnpm "$dir/pnpm" && { IFS="$oldifs"; set +f; return 0; }; fi',
  'done',
  'IFS="$oldifs"; set +f',
  'return 1',
  '}',
].join('\n');

/**
 * Read-only provenance report of the installation in use.
 *
 * `$0` = executable (`-` to resolve it here), `$1` = app data root (`-`),
 * `$2` = node (or `-`), `$3` = app-owned PID to exclude (`-`). Every line is a
 * marker followed by one `key=value` pair; unknown values are printed as `-`.
 * Exit code 64 means a malformed argument, never a partial mutation.
 *
 * The manager is attributed only when the resolved executable lives inside the
 * canonical package directory for the exact manager binary and prefix the
 * install command will use: `npm root -g --prefix <prefix>` must prove
 * `<prefix>/lib/node_modules` for npm, and pnpm's own global root must match
 * the derived `--global-dir`. A known fallback global prefix for npm (issue #55)
 * is accepted only after the same proof for that candidate. The reporting
 * manager binary, prefix and package directory are printed together so the plan
 * can check exact containment before naming a command.
 */
export const INSPECT_SCRIPT = [
  'set -u',
  'want="$0"; app_root="$1"; node="$2"; own="$3"',
  'case "$want" in "-"|/*) ;; *) echo "update: rejected executable path" >&2; exit 64 ;; esac',
  'if [ "$node" != "-" ] && [ -n "$node" ]; then PATH="$(dirname "$node"):$PATH"; export PATH; fi',
  VERSION_HELPER,
  FOREIGN_HELPER,
  'root=""; legacy=no',
  'if [ "$app_root" != "-" ]; then',
  'case "$app_root" in "~/"*) root="$HOME/${app_root#"~/"}" ;; /*) root="$app_root" ;; esac',
  'if [ -d "$root" ]; then root="$(cd "$root" && pwd -P)" || root=""; fi',
  '[ -n "$root" ] && [ -x "$root/runtime/bin/dsh" ] && legacy=yes',
  'fi',
  `printf "%s legacy=%s\\n" "${INSPECT_MARKER}" "$legacy"`,
  'login=""; loginreal="-"; loginversion="-"',
  'if command -v bash >/dev/null 2>&1; then',
  'login="$(bash -lc "command -v dsh" 2>/dev/null | tr -d "\\r" | tail -n 1)"',
  'if [ -n "$login" ] && [ -x "$login" ]; then',
  'loginreal="$(readlink -f "$login" 2>/dev/null)" || loginreal="$login"',
  'loginversion="$(version_of "$login")"',
  '[ -n "$loginversion" ] || loginversion="-"',
  'fi',
  'fi',
  'dsh="$want"; source="custom"',
  'if [ "$dsh" = "-" ]; then',
  'source=""',
  'if [ -n "$login" ] && [ -x "$login" ]; then dsh="$login"; source="login-shell"; fi',
  'if [ -z "$source" ]; then p=$(command -v dsh 2>/dev/null); [ -n "$p" ] && [ -x "$p" ] && { dsh="$p"; source="path"; }; fi',
  'if [ -z "$source" ]; then for c in "$HOME/.local/bin/dsh" /usr/local/bin/dsh /usr/bin/dsh "$HOME/.npm-global/bin/dsh" "$HOME"/.nvm/versions/node/*/bin/dsh "$HOME"/.volta/bin/dsh; do',
  '[ -x "$c" ] && { dsh="$c"; source="fallback"; break; }; done; fi',
  'fi',
  'if [ -z "$dsh" ] || [ ! -x "$dsh" ]; then',
  `printf "%s found=no\\n" "${INSPECT_MARKER}"`,
  `printf "%s loginreal=%s\\n" "${INSPECT_MARKER}" "$loginreal"`,
  `printf "%s loginversion=%s\\n" "${INSPECT_MARKER}" "$loginversion"`,
  'exit 0',
  'fi',
  'real="$(readlink -f "$dsh" 2>/dev/null)" || real=""',
  '[ -n "$real" ] || real="$dsh"',
  'link=no; [ -L "$dsh" ] && link=yes',
  'ver="$(version_of "$dsh")"',
  `printf "%s found=yes\\n" "${INSPECT_MARKER}"`,
  `printf "%s path=%s\\n" "${INSPECT_MARKER}" "$dsh"`,
  `printf "%s real=%s\\n" "${INSPECT_MARKER}" "$real"`,
  `printf "%s link=%s\\n" "${INSPECT_MARKER}" "$link"`,
  `printf "%s source=%s\\n" "${INSPECT_MARKER}" "$source"`,
  `printf "%s version=%s\\n" "${INSPECT_MARKER}" "$ver"`,
  `printf "%s loginreal=%s\\n" "${INSPECT_MARKER}" "$loginreal"`,
  `printf "%s loginversion=%s\\n" "${INSPECT_MARKER}" "$loginversion"`,
  MANAGER_HELPERS,
  'scan_npm || true',
  // The manager that reported the package root wins: pnpm is checked before the
  // issue #55 fallback, so an authoritative pnpm root is never guessed over by
  // the known npm prefixes.
  'if [ "$manager" = "unknown" ]; then scan_pnpm || true; fi',
  // Issue #55: the npm prefix is not always the prefix the package sits in. A
  // Node.js reinstall (a bundled npm under ~/.local/node, a distro switch) moves
  // `npm prefix -g` away from an installation that npm still owns globally. The
  // known global prefixes are tried next; a candidate only counts when the
  // resolved executable really lives inside its package directory, so a stray
  // package elsewhere never becomes an ownership claim.
  'if [ "$manager" = "unknown" ] && [ -n "$npm_bin" ]; then',
  'for cand_prefix in "$HOME/.local" "/usr/local" "$HOME/.npm-global" "/usr"; do',
  '[ -d "$cand_prefix" ] || continue',
  'preal="$(cd "$cand_prefix" 2>/dev/null && pwd -P)" || preal="$cand_prefix"',
  // Issue #55 fallback: only a target the exact npm binary proves for the
  // candidate prefix (canonical `<prefix>/lib/node_modules`) is accepted.
  'rootout="$("$npm_bin" root -g --prefix "$cand_prefix" 2>/dev/null)"; rootstatus=$?',
  '[ "$rootstatus" -eq 0 ] || continue',
  'root="$(printf "%s" "$rootout" | tr -d "\\r" | tail -n 1)"',
  'case "$root" in /*) ;; *) continue ;; esac',
  'rootreal="$(cd "$root" 2>/dev/null && pwd -P)" || rootreal="$root"',
  '[ "$rootreal" = "$preal/lib/node_modules" ] || continue',
  `cand="$preal/lib/node_modules/${DSH_PACKAGE}"`,
  '[ -d "$cand" ] || continue',
  'creal="$(cd "$cand" 2>/dev/null && pwd -P)" || creal="$cand"',
  'case "$real" in "$creal"/*) manager="npm"; prefix="$preal"; pkg="$creal"; managerbin="$npm_bin"; break ;; esac',
  'done',
  'fi',
  'writable=no',
  'if [ "$manager" = "npm" ] && [ -n "$prefix" ] && [ -w "$prefix" ]; then',
  'writable=yes',
  'if [ -d "$prefix/lib/node_modules" ] && [ ! -w "$prefix/lib/node_modules" ]; then writable=no; fi',
  'fi',
  'if [ "$manager" = "pnpm" ] && [ -n "$prefix" ] && [ -w "$prefix" ] && [ -w "${prefix%/*}" ]; then writable=yes; fi',
  '[ -n "$prefix" ] || prefix="-"',
  '[ -n "$pkg" ] || pkg="-"',
  '[ -n "$managerbin" ] || managerbin="-"',
  `printf "%s manager=%s\\n" "${INSPECT_MARKER}" "$manager"`,
  `printf "%s managerbin=%s\\n" "${INSPECT_MARKER}" "$managerbin"`,
  `printf "%s prefix=%s\\n" "${INSPECT_MARKER}" "$prefix"`,
  `printf "%s package=%s\\n" "${INSPECT_MARKER}" "$pkg"`,
  `printf "%s writable=%s\\n" "${INSPECT_MARKER}" "$writable"`,
  `printf "%s foreign=%s\\n" "${INSPECT_MARKER}" "$(foreign_count "$real" "$own")"`,
  `printf "%s foreignpids=%s\\n" "${INSPECT_MARKER}" "$(foreign_list "$real" "$own")"`,
  'exit 0',
].join('\n');

export interface InspectRequest {
  distro: string;
  /** App data root used only to report the legacy runtime presence. */
  appRoot: string;
  /** Executable to inspect; `null` resolves the distribution's own `dsh`. */
  dshPath: string | null;
  nodePath: string | null;
  /** App-owned backend pid excluded from the process list, `null` for none. */
  ownPid: number | null;
}

function appRootArg(value: string): string {
  if (value === '') return '-';
  if (value.startsWith('~/')) {
    if (!isQuotablePath(`/${value.slice(2)}`)) throw new ArgumentError('invalid-app-root');
    return value;
  }
  if (!isQuotablePath(value)) throw new ArgumentError('invalid-app-root');
  return value;
}

function pidArg(value: number | null): string {
  if (value === null) return '-';
  if (!Number.isInteger(value) || value <= 1 || value > 4_194_304) throw new ArgumentError('invalid-linux-pid');
  return String(value);
}

/** Arguments for the read-only inspection of the installation in use. */
export function buildInspectArgs(request: InspectRequest): string[] {
  const distro = assertDistroName(request.distro);
  const want = request.dshPath === null ? '-' : assertAbsolutePath(request.dshPath);
  if (request.nodePath !== null && !isValidRuntimeBinary(request.nodePath)) {
    throw new ArgumentError('invalid-runtime-binary');
  }
  return [
    '-d',
    distro,
    '--exec',
    '/bin/sh',
    '-c',
    INSPECT_SCRIPT,
    want,
    appRootArg(request.appRoot),
    request.nodePath ?? '-',
    pidArg(request.ownPid),
  ];
}
