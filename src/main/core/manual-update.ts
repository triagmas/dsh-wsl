/**
 * Manual update instructions (owner decision, issue #12 follow-up).
 *
 * DSH WSL does not update the DeepSeek Harness installation itself: it reports
 * the installed and the published version and, when they differ, the commands.
 * The owner either copies them into a WSL terminal or lets the app run the same
 * list in a visible console (see `update-console.ts`). Nothing here starts,
 * stops or installs anything — the strings are display data and script input.
 *
 * Pure module: no fs, no Electron, no process spawning.
 */
import type { DshInstallation } from './dsh-locate.js';
import { isQuotablePath } from './safe-path.js';
import { compareSemver } from './versions.js';

/** The npm package the manual command installs. */
export const DSH_PACKAGE = '@deepseek-ai/dsh';

/** Exact version syntax; anything else is never placed in a command. */
const EXACT_VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[0-9A-Za-z][0-9A-Za-z.-]{0,31})?$/;

/** A unit name may appear in a command only when it matches this pattern. */
const UNIT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.@:-]*$/;

export function isExactVersion(value: unknown): value is string {
  return typeof value === 'string' && EXACT_VERSION.test(value);
}

/** Does the installed installation report exactly the published version? */
export function isSameVersion(left: string | null, right: string | null): boolean {
  return left !== null && right !== null && isExactVersion(left) && isExactVersion(right) && left === right;
}

/**
 * Only a real systemd unit may be named in an instruction.
 *
 * The value comes from `/proc/<pid>/cgroup`, but it still crosses a command line
 * in the window, so the strict charset and the `.service` suffix are re-checked
 * here rather than trusted from the probe.
 */
export function isValidUnitName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 255 && value.endsWith('.service') && UNIT_PATTERN.test(value);
}

/** A pnpm global prefix ends with `<global-dir>/<store-major>/node_modules`. */
const PNPM_PREFIX = /^(\/.+)\/\d+\/node_modules$/;

/** Which systemd unit serves the backend the app is attached to. */
export interface ManualUpdateUnit {
  scope: 'system' | 'user';
  name: string;
}

/** How the backend serving the window is managed, from the supervisor's view. */
export type ManualUpdateBackend = 'owned' | 'attached' | 'unconfirmed' | 'none';

export interface ManualUpdateInput {
  /** Read-only provenance of the executable in use, `null` when unknown. */
  installation: DshInstallation | null;
  /** Exact published version, `null` while the lookup has not succeeded. */
  target: string | null;
  /**
   * Why the last published-version lookup failed, `null` when it succeeded.
   *
   * The cache keeps the last known version after a failed lookup, so without
   * this a stale target would be presented as if it were current.
   */
  targetError?: string | null;
  backend: ManualUpdateBackend;
  /** Unit of an attached backend, `null` when it has none or is unknown. */
  unit: ManualUpdateUnit | null;
}

export type ManualUpdateState = 'pending' | 'installed' | 'unknown';

export interface ManualUpdatePlan {
  /** Version the executable reports, `null` when unknown. */
  installed: string | null;
  state: ManualUpdateState;
  /** Commands for the owner to run, in order; empty when unknown. */
  commands: string[];
  /** Explanation shown instead of, or beside, the commands. */
  description: string | null;
  /**
   * True when the whole command list can run as one script in a visible WSL
   * console: the app stops its own backend itself, or the attached backend has
   * exactly one system unit to stop and start. False when the prefix is not
   * writable: the target was proven only in the unprivileged context, while the
   * generated install line would run under `sudo`.
   */
  runInConsole: boolean;
}

export interface InstallCommandResolution {
  /** The exact command, or `null` when provenance is not trustworthy. */
  command: string | null;
  /** Why no command was produced, `null` when one was. */
  reason: string | null;
}

/**
 * Build the one install command for the manager that owns the installation.
 *
 * A bare `npm install -g` installs into whatever prefix the owner's terminal
 * resolves, which is not necessarily the installation this window inspected (a
 * user prefix, a version manager, a project-local npmrc). The inspected binary,
 * prefix and package directory are therefore named explicitly and all must form
 * one coherent installation: the package lives under the prefix, the resolved
 * executable lives under the package, and the manager binary itself is an
 * absolute, quotable path. Any gap refuses the command instead of guessing a
 * default prefix or manager.
 */
export function resolveInstallCommand(installation: DshInstallation, version: string): InstallCommandResolution {
  if (!isExactVersion(version)) return { command: null, reason: 'the target version is not an exact version' };
  if (installation.manager !== 'npm' && installation.manager !== 'pnpm') {
    return {
      command: null,
      reason: `This installation is not managed by npm or pnpm (manager: ${installation.manager}), so the app cannot name the command that would replace it.`,
    };
  }
  if (!isQuotablePath(installation.managerPath)) {
    return { command: null, reason: 'The package manager executable path is missing or not safe to quote, so no command is shown.' };
  }
  const managerName = installation.managerPath.slice(installation.managerPath.lastIndexOf('/') + 1);
  if (managerName !== installation.manager) {
    return {
      command: null,
      reason: 'The reported package manager executable is not the manager it claims to be, so no command is shown.',
    };
  }
  if (!isQuotablePath(installation.prefix)) {
    return { command: null, reason: 'The global prefix is missing or not safe to quote, so no command is shown.' };
  }
  if (!isQuotablePath(installation.packageDir)) {
    return { command: null, reason: 'The package directory is missing or not safe to quote, so no command is shown.' };
  }
  if (!isQuotablePath(installation.realPath) || !isQuotablePath(installation.path)) {
    return { command: null, reason: 'The installed executable path is missing or not safe to quote, so no command is shown.' };
  }

  const managerPath = installation.managerPath;
  const prefix = installation.prefix;
  const packageDir = installation.packageDir;
  // The package must be the exact directory the generated install command
  // targets under that prefix. POSIX npm with `--prefix P` always installs into
  // `P/lib/node_modules`, so a package under `P/node_modules` is a different
  // location and is refused as ambiguous instead of being "close enough".
  const expectedPackage =
    installation.manager === 'npm'
      ? `${prefix}/lib/node_modules/${DSH_PACKAGE}`
      : `${prefix}/${DSH_PACKAGE}`;
  if (packageDir !== expectedPackage) {
    return {
      command: null,
      reason: 'The package directory does not match the canonical global layout of the prefix reported by the package manager, so no command is shown.',
    };
  }
  if (!installation.realPath.startsWith(`${packageDir}/`)) {
    return {
      command: null,
      reason: 'The resolved executable is not inside the package directory, so no command is shown.',
    };
  }

  // A prefix owned by root cannot be written by the package manager under the
  // owner's account, so the line itself has to run as root; `env` keeps the PATH
  // the manager needs for its own shims.
  const root = installation.writable ? '' : 'sudo env "PATH=$PATH" ';
  if (installation.manager === 'npm') {
    return {
      command: `${root}"${managerPath}" install -g --prefix "${prefix}" ${DSH_PACKAGE}@${version}`,
      reason: null,
    };
  }

  const match = PNPM_PREFIX.exec(prefix);
  if (match === null) {
    return {
      command: null,
      reason: 'The pnpm global directory cannot be derived from the reported prefix, so no command is shown.',
    };
  }
  const globalDir = match[1] ?? '';
  if (!isQuotablePath(globalDir)) {
    return {
      command: null,
      reason: 'The derived pnpm global directory is not safe to quote, so no command is shown.',
    };
  }
  return {
    command: `${root}"${managerPath}" add -g --global-dir "${globalDir}" ${DSH_PACKAGE}@${version}`,
    reason: null,
  };
}

/** The one install command for the manager that owns the installation. */
export function buildInstallCommand(installation: DshInstallation, version: string): string | null {
  return resolveInstallCommand(installation, version).command;
}

function unknown(installed: string | null, description: string): ManualUpdatePlan {
  return { installed, state: 'unknown', commands: [], description, runInConsole: false };
}

/**
 * Root note for the cases where npm cannot write the prefix by itself.
 *
 * The note is part of every pending branch, not only the system-unit one: an
 * unwritable global prefix fails the install the same way wherever the stop
 * command came from.
 */
function rootNote(installation: DshInstallation): string {
  return installation.writable
    ? ''
    : ' The global prefix is not writable by your user, so the install needs root.' +
        ' The app cannot prove the install target under sudo, so Run in console is unavailable;' +
        ' copy and run these commands in a WSL terminal.';
}

/**
 * Build what the update window shows.
 *
 * The order is deliberate: stop the process that runs the files, install the
 * exact version, start it again. A process the app did not start is never
 * stopped by a command it invents, and a unit never enters a command unless it
 * passed {@link isValidUnitName}. When in doubt the plan shows no command at
 * all: a wrong command is worse than a short explanation.
 */
export function buildManualUpdatePlan(input: ManualUpdateInput): ManualUpdatePlan {
  const installed = input.installation?.version ?? null;
  const target = input.target;

  if (typeof input.targetError === 'string' && input.targetError !== '') {
    return unknown(
      installed,
      `The latest published version could not be checked (${input.targetError}), so no command is shown. Check again in a moment.`,
    );
  }
  if (target === null) {
    return unknown(installed, 'The latest published DeepSeek Harness version is not known yet. Check again in a moment.');
  }
  if (!isExactVersion(target)) {
    return unknown(installed, `The published version (${target}) is not an exact version, so no command is shown.`);
  }
  if (input.installation === null) {
    return unknown(installed, 'No DeepSeek Harness installation was found in this WSL distribution.');
  }
  if (installed === null) {
    return unknown(null, 'The installed DeepSeek Harness did not report a version, so the two versions cannot be compared.');
  }
  if (!isExactVersion(installed)) {
    return unknown(installed, `The installed version (${installed}) is not an exact version, so no command is shown.`);
  }
  if (installed === target) {
    return {
      installed,
      state: 'installed',
      commands: [],
      description: `${DSH_PACKAGE} ${installed} is installed.`,
      runInConsole: false,
    };
  }
  // Downgrade guard: the published release may be older than what is installed
  // (a prerelease, a local build, a channel change). Installing it backwards is
  // never what "update" means, so the plan stays silent instead of offering it.
  if (compareSemver(target, installed) <= 0) {
    return {
      installed,
      state: 'installed',
      commands: [],
      description: `${DSH_PACKAGE} ${installed} is installed, which is already newer than the published ${target}.`,
      runInConsole: false,
    };
  }

  const resolution = resolveInstallCommand(input.installation, target);
  const install = resolution.command;
  if (install === null) {
    return unknown(
      installed,
      resolution.reason ?? 'The installation provenance is not precise enough to name the command that would replace it.',
    );
  }

  if (input.backend === 'owned') {
    // Quit does not stop this backend: its lifetime follows the WSL distribution,
    // so the app stops it itself (ownership-proven) before the console runs. No
    // `kill` line belongs in a command list the owner may also run by hand: a
    // stale pid is worse than no line at all.
    return {
      installed,
      state: 'pending',
      commands: [install],
      description:
        (input.installation.writable
          ? 'The app stops its own backend before running this in the console, because quitting leaves that backend running.' +
            ' If you run the command yourself, stop that backend first.'
          : 'Quitting leaves the app-owned backend running. Stop that backend first, then run this command in a WSL terminal.') +
        rootNote(input.installation),
      runInConsole: input.installation.writable,
    };
  }

  if (input.backend === 'unconfirmed') {
    // A saved app-owned record is ownership proof even while its probe is
    // unresolved. Without a confirmed process or confirmed absence the app
    // cannot know whether the console would run beside a live backend, so it
    // never pauses itself and never offers Run.
    return {
      installed,
      state: 'pending',
      commands: [install],
      description:
        'The saved backend could not be confirmed, so the app will not stop it or run the update in a console. Check that backend yourself, stop it if it is still running, then run this command in a WSL terminal.' +
        rootNote(input.installation),
      runInConsole: false,
    };
  }

  if (input.backend === 'attached' && input.unit !== null && !isValidUnitName(input.unit.name)) {
    return {
      installed,
      state: 'pending',
      commands: [install],
      description:
        'The systemd unit that runs the DeepSeek Harness serving this window could not be identified reliably. Stop that process yourself, run the command, then start it again.' +
        rootNote(input.installation),
      runInConsole: false,
    };
  }

  if (input.backend === 'attached' && input.unit !== null) {
    const prefix = input.unit.scope === 'system' ? 'sudo systemctl' : 'systemctl --user';
    const canRun = input.installation.writable && input.unit.scope === 'system';
    return {
      installed,
      state: 'pending',
      commands: [
        `${prefix} stop ${input.unit.name}`,
        install,
        `${prefix} start ${input.unit.name}`,
      ],
      // The app pauses itself for the run: while it runs it treats the unit going
      // away as a lost backend and would start its own from the installation npm
      // is replacing (the beta.6 EADDRINUSE bug).
      description:
        (canRun
          ? `Run in the console and the app pauses itself, stops ${input.unit.name}, installs ${target}, and starts it again. ` +
            'You can also run these lines yourself in a WSL terminal.'
          : `Run these commands yourself in a WSL terminal: stop ${input.unit.name}, install ${target}, then start it again.`) +
        rootNote(input.installation),
      runInConsole: canRun,
    };
  }

  if (input.backend === 'attached') {
    return {
      installed,
      state: 'pending',
      commands: [install],
      description:
        'The DeepSeek Harness serving this window was not started by systemd, so the app cannot stop and start it safely. Stop that process yourself, run the command, then start it again.' +
        rootNote(input.installation),
      runInConsole: false,
    };
  }

  return {
    installed,
    state: 'pending',
    commands: [install],
    description:
      (input.installation.writable
        ? 'No backend is running. The console installs the exact version and reports the result.'
        : 'No backend is running. Run this command yourself in a WSL terminal.') +
      rootNote(input.installation),
    runInConsole: input.installation.writable,
  };
}
