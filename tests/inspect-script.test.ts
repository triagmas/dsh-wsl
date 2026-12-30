/**
 * The inspection script, executed for real (issue #55).
 *
 * `INSPECT_SCRIPT` decides whether the manual update window can name a command, so
 * its prefix detection is checked against a sandbox with a fake `npm`, a fake
 * installation and a PATH holding only the tools the script itself uses. Nothing
 * here touches the real WSL installation, the network or the service.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { INSPECT_SCRIPT } from '../src/main/wsl/inspect.js';
import { parseSharedDshReport } from '../src/main/core/dsh-locate.js';
import { buildManualUpdatePlan } from '../src/main/core/manual-update.js';

const SH = existsSync('/bin/sh') ? '/bin/sh' : null;
const skip = SH === null || process.platform === 'win32';

/** The script needs these and nothing else outside the shell builtins. */
const NEEDED_TOOLS = ['tr', 'sed', 'awk', 'head', 'tail', 'readlink'] as const;

const roots: string[] = [];

function hostTool(name: string): string | null {
  for (const dir of ['/usr/bin', '/bin']) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

interface Sandbox {
  root: string;
  home: string;
  bin: string;
  dsh: string;
}

/**
 * A sandbox that looks like the owner's machine: the executable lives under
 * `~/.local/lib/node_modules`, while the npm the probe finds reports a *different*
 * global prefix (`~/.local/node`), exactly as after a Node.js reinstall.
 */
function sandbox(options: { npmPrefix: string; packagePrefix?: string | null; rootPrefix?: string; npmRootSuffix?: string }): Sandbox {
  const root = mkdtempSync(options.rootPrefix ?? join(tmpdir(), 'dsh-inspect-'));
  roots.push(root);
  const home = join(root, 'home');
  const bin = join(root, 'tools');
  mkdirSync(join(home, '.local', 'bin'), { recursive: true });
  mkdirSync(bin, { recursive: true });
  for (const name of NEEDED_TOOLS) {
    const source = hostTool(name);
    if (source !== null) symlinkSync(source, join(bin, name));
  }

  // The npm shim answers the read-only `prefix -g` and `root -g --prefix`
  // queries; the real npm is never involved.
  const npm = join(home, '.local', 'bin', 'npm');
  writeFileSync(npm, npmShim(options.npmPrefix, options.npmRootSuffix));
  chmodSync(npm, 0o755);

  const dsh = join(home, '.local', 'bin', 'dsh');
  const packagePrefix = options.packagePrefix === undefined ? join(home, '.local') : options.packagePrefix;
  if (packagePrefix !== null) {
    // A real npm global install: `~/.local/bin/dsh` is a symlink into the package,
    // and that symlink is what proves ownership (`readlink -f` lands inside it).
    const pkg = join(packagePrefix, 'lib', 'node_modules', '@deepseek-ai', 'dsh');
    mkdirSync(join(pkg, 'lib'), { recursive: true });
    const entry = join(pkg, 'lib', 'bin.js');
    writeFileSync(entry, "#!/bin/sh\nprintf 'dsh 0.2.2-rc.3\\n'\n");
    chmodSync(entry, 0o755);
    writeFileSync(join(pkg, 'package.json'), '{"name":"@deepseek-ai/dsh","version":"0.2.2-rc.3"}');
    symlinkSync(join('..', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), dsh);
  } else {
    writeFileSync(dsh, "#!/bin/sh\nprintf 'dsh 0.2.2-rc.3\\n'\n");
    chmodSync(dsh, 0o755);
  }
  return { root, home, bin, dsh };
}

/**
 * A shell npm shim that answers exactly the read-only queries the inspection
 * uses. `root -g --prefix P` returns `P/<rootSuffix>`, like POSIX npm does with
 * the canonical `lib/node_modules` layout unless a test deliberately changes it.
 */
function npmShim(
  prefix: string,
  rootSuffix = 'lib/node_modules',
  exits: { prefix?: number; root?: number } = {},
): string {
  return [
    '#!/bin/sh',
    `prefix='${prefix}'`,
    `if [ "$1" = "prefix" ]; then printf "%s\\n" "$prefix"; exit ${exits.prefix ?? 0}; fi`,
    'if [ "$1" = "root" ]; then',
    'shift 2',
    'p="$prefix"',
    'while [ $# -gt 0 ]; do',
    'if [ "$1" = "--prefix" ]; then shift; p="$1"; fi',
    'shift',
    'done',
    `printf "%s/${rootSuffix}\\n" "$p"`,
    `exit ${exits.root ?? 0}`,
    'fi',
    'exit 1',
  ].join('\n');
}

/**
 * Run the probe exactly like the launcher does: `/bin/sh -c <script> <want>
 * <appRoot> <node> <ownPid>`, so the first positional after the script is `$0`.
 */
function inspect(box: Sandbox, want: string = box.dsh): string {
  const result = spawnSync(SH as string, ['-c', INSPECT_SCRIPT, want, '-', '-', '-'], {
    env: { HOME: box.home, PATH: box.bin, TERM: 'dumb' },
    encoding: 'utf8',
    timeout: 30_000,
  });
  return `${result.stdout ?? ''}${result.stderr ?? ''}`;
}

/**
 * Create a real npm-style package under `prefix` and return the executable the
 * `dsh` symlink has to point at.
 */
function installAt(prefix: string): string {
  const pkg = join(prefix, 'lib', 'node_modules', '@deepseek-ai', 'dsh');
  mkdirSync(join(pkg, 'lib'), { recursive: true });
  const entry = join(pkg, 'lib', 'bin.js');
  writeFileSync(entry, "#!/bin/sh\nprintf 'dsh 0.2.2-rc.3\\n'\n");
  chmodSync(entry, 0o755);
  writeFileSync(join(pkg, 'package.json'), '{"name":"@deepseek-ai/dsh","version":"0.2.2-rc.3"}');
  return entry;
}

/** Create a package at an arbitrary layout and return its executable entry. */
function installPackageAt(pkg: string): string {
  mkdirSync(join(pkg, 'lib'), { recursive: true });
  const entry = join(pkg, 'lib', 'bin.js');
  writeFileSync(entry, "#!/bin/sh\nprintf 'dsh 0.2.2-rc.3\\n'\n");
  chmodSync(entry, 0o755);
  writeFileSync(join(pkg, 'package.json'), '{"name":"@deepseek-ai/dsh","version":"0.2.2-rc.3"}');
  return entry;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(skip)('inspection script prefix detection', () => {
  it('finds the installation when the npm prefix no longer contains it (issue #55)', () => {
    // The npm prefix is a real directory that does not hold the package; the
    // package lives in the classic per-user prefix instead, and the executable
    // the launcher runs points into that package.
    const box = sandbox({ npmPrefix: join(tmpdir(), 'dsh-inspect-npm-prefix') });

    const report = parseSharedDshReport(inspect(box));
    expect(report.found).toBe(true);
    expect(report.installation?.manager).toBe('npm');
    expect(report.installation?.prefix).toBe(join(box.home, '.local'));
    expect(report.installation?.packageDir).toBe(
      join(box.home, '.local', 'lib', 'node_modules', '@deepseek-ai', 'dsh'),
    );
    expect(report.installation?.writable).toBe(true);
  });

  it('keeps the manager unknown when the executable is outside every candidate', () => {
    const box = sandbox({ npmPrefix: join('/tmp', 'nowhere') });
    // A package exists under the candidate prefix, but the inspected executable
    // is not inside it: containment, not presence, decides.
    const outside = join(box.root, 'elsewhere', 'bin', 'dsh');
    mkdirSync(join(box.root, 'elsewhere', 'bin'), { recursive: true });
    writeFileSync(outside, "#!/bin/sh\nprintf 'dsh 0.2.2-rc.3\\n'\n");
    chmodSync(outside, 0o755);

    const report = parseSharedDshReport(inspect(box, outside));
    expect(report.found).toBe(true);
    expect(report.installation?.manager).toBe('unknown');
    // No package is attributed: the prefix npm reported is still reported as a
    // fact, but nothing claims the installation belongs to it.
    expect(report.installation?.packageDir).toBeNull();
  });

  it('still prefers the prefix npm reports when the package is inside it', () => {
    // Precedence, not just presence: a fallback candidate resolves to the *same*
    // real package directory here, so an implementation that tried the fallback
    // list first would report `~/.local` instead of npm's own prefix.
    const box = sandbox({ npmPrefix: join(tmpdir(), 'dsh-inspect-npm-prefix'), packagePrefix: null });
    const npmPrefix = join(box.root, 'npm');
    const entry = installAt(npmPrefix);
    rmSync(box.dsh, { force: true });
    symlinkSync(entry, box.dsh);
    writeFileSync(join(box.home, '.local', 'bin', 'npm'), npmShim(npmPrefix));
    chmodSync(join(box.home, '.local', 'bin', 'npm'), 0o755);

    // `~/.local/lib/node_modules/@deepseek-ai/dsh` points at the very same package,
    // so containment holds for both candidates.
    mkdirSync(join(box.home, '.local', 'lib', 'node_modules', '@deepseek-ai'), { recursive: true });
    symlinkSync(
      join(npmPrefix, 'lib', 'node_modules', '@deepseek-ai', 'dsh'),
      join(box.home, '.local', 'lib', 'node_modules', '@deepseek-ai', 'dsh'),
    );

    const report = parseSharedDshReport(inspect(box));
    expect(report.installation?.manager).toBe('npm');
    expect(report.installation?.prefix).toBe(npmPrefix);
    expect(report.installation?.packageDir).toBe(join(npmPrefix, 'lib', 'node_modules', '@deepseek-ai', 'dsh'));
  });


  it('attributes pnpm and its global root when the executable lives in the pnpm store', () => {
    const box = sandbox({ npmPrefix: join(tmpdir(), 'dsh-inspect-npm-prefix'), packagePrefix: null });
    rmSync(box.dsh, { force: true });
    const globalDir = join(box.home, '.local', 'share', 'pnpm', 'global');
    const root = join(globalDir, '5', 'node_modules');
    const pkg = join(root, '@deepseek-ai', 'dsh');
    mkdirSync(join(pkg, 'lib'), { recursive: true });
    const entry = join(pkg, 'lib', 'bin.js');
    writeFileSync(entry, "#!/bin/sh\nprintf 'dsh 0.2.2-rc.3\\n'\n");
    chmodSync(entry, 0o755);
    writeFileSync(join(pkg, 'package.json'), '{"name":"@deepseek-ai/dsh","version":"0.2.2-rc.3"}');
    symlinkSync(entry, box.dsh);

    // pnpm reports the package root for both the bare query and the exact
    // `--config.global-dir` query the install line uses; the real pnpm is never run.
    const pnpm = join(box.home, '.local', 'bin', 'pnpm');
    const gdir = join(globalDir);
    writeFileSync(
      pnpm,
      [
        '#!/bin/sh',
        `if [ "$1" = root ]; then printf '%s\\n' '${root}'; exit 0; fi`,
        `if [ "$1" = "--config.global-dir=${gdir}" ]; then printf '%s\\n' '${root}'; exit 0; fi`,
        'exit 1',
      ].join('\n') + '\n',
    );
    chmodSync(pnpm, 0o755);

    const report = parseSharedDshReport(inspect(box));
    expect(report.found).toBe(true);
    expect(report.installation?.manager).toBe('pnpm');
    expect(report.installation?.prefix).toBe(root);
    expect(report.installation?.packageDir).toBe(pkg);
    expect(report.installation?.managerPath).toBe(pnpm);
    const plan = buildManualUpdatePlan({
      installation: report.installation,
      target: '0.2.3',
      backend: 'none',
      unit: null,
    });
    expect(plan.state).toBe('pending');
    expect(plan.commands).toEqual([
      `"${pnpm}" add -g --global-dir "${globalDir}" @deepseek-ai/dsh@0.2.3`,
    ]);
  });

  it('keeps paths with spaces intact through the report and the install command', () => {
    const box = sandbox({
      npmPrefix: join(tmpdir(), 'dsh-inspect-npm-prefix'),
      rootPrefix: join(tmpdir(), 'dsh inspect '),
    });

    const report = parseSharedDshReport(inspect(box));
    expect(report.found).toBe(true);
    expect(report.installation?.path).toBe(box.dsh);
    expect(report.installation?.manager).toBe('npm');
    expect(report.installation?.managerPath).toBe(join(box.home, '.local', 'bin', 'npm'));
    expect(report.installation?.prefix).toBe(join(box.home, '.local'));
    expect(report.installation?.packageDir).toBe(
      join(box.home, '.local', 'lib', 'node_modules', '@deepseek-ai', 'dsh'),
    );
    const plan = buildManualUpdatePlan({
      installation: report.installation,
      target: '0.2.3',
      backend: 'none',
      unit: null,
    });
    expect(plan.state).toBe('pending');
    expect(plan.commands).toEqual([
      `"${join(box.home, '.local', 'bin', 'npm')}" install -g --prefix "${join(box.home, '.local')}" @deepseek-ai/dsh@0.2.3`,
    ]);
  });

  it('picks the manager whose prefix contains the verified executable, not the first npm', () => {
    const box = sandbox({ npmPrefix: '/tmp/does-not-exist', packagePrefix: null });
    rmSync(box.dsh, { force: true });
    const prefixA = join(box.root, 'prefix-a');
    const prefixB = join(box.root, 'prefix-b');
    installAt(prefixA);
    const entryB = installAt(prefixB);
    symlinkSync(entryB, box.dsh);

    // The first npm (home) reports a real prefix with another copy of the
    // package; the second npm (PATH) reports the prefix the executable belongs to.
    writeFileSync(join(box.home, '.local', 'bin', 'npm'), npmShim(prefixA));
    chmodSync(join(box.home, '.local', 'bin', 'npm'), 0o755);
    const secondNpm = join(box.bin, 'npm');
    writeFileSync(secondNpm, npmShim(prefixB));
    chmodSync(secondNpm, 0o755);

    const report = parseSharedDshReport(inspect(box));
    expect(report.installation?.manager).toBe('npm');
    expect(report.installation?.managerPath).toBe(secondNpm);
    expect(report.installation?.prefix).toBe(prefixB);
    expect(report.installation?.packageDir).toBe(
      join(prefixB, 'lib', 'node_modules', '@deepseek-ai', 'dsh'),
    );

    const plan = buildManualUpdatePlan({
      installation: report.installation,
      target: '0.2.3',
      backend: 'none',
      unit: null,
    });
    expect(plan.state).toBe('pending');
    expect(plan.commands).toEqual([
      `"${secondNpm}" install -g --prefix "${prefixB}" @deepseek-ai/dsh@0.2.3`,
    ]);
    expect(plan.commands[0]).not.toContain(prefixA);
  });

  it('refuses a package under prefix/node_modules even when npm reports prefix/lib/node_modules as its root', () => {
    const box = sandbox({ npmPrefix: join(tmpdir(), 'dsh-inspect-npm-prefix'), packagePrefix: null });
    const prefix = join(box.root, 'noncanonical');
    const pkg = join(prefix, 'node_modules', '@deepseek-ai', 'dsh');
    const entry = installPackageAt(pkg);
    rmSync(box.dsh, { force: true });
    symlinkSync(entry, box.dsh);
    writeFileSync(join(box.home, '.local', 'bin', 'npm'), npmShim(prefix));
    chmodSync(join(box.home, '.local', 'bin', 'npm'), 0o755);

    const report = parseSharedDshReport(inspect(box));
    expect(report.installation?.manager).toBe('unknown');
    const plan = buildManualUpdatePlan({
      installation: report.installation,
      target: '0.2.3',
      backend: 'none',
      unit: null,
    });
    expect(plan.state).toBe('unknown');
    expect(plan.commands).toEqual([]);
  });

  it('refuses a noncanonical root reported by the exact npm binary', () => {
    const box = sandbox({ npmPrefix: join(tmpdir(), 'dsh-inspect-npm-prefix'), packagePrefix: null });
    const prefix = join(box.root, 'odd-root');
    const pkg = join(prefix, 'node_modules', '@deepseek-ai', 'dsh');
    const entry = installPackageAt(pkg);
    rmSync(box.dsh, { force: true });
    symlinkSync(entry, box.dsh);
    // This shim claims `root -g --prefix P` is P/node_modules, unlike POSIX npm.
    writeFileSync(join(box.home, '.local', 'bin', 'npm'), npmShim(prefix, 'node_modules'));
    chmodSync(join(box.home, '.local', 'bin', 'npm'), 0o755);

    const report = parseSharedDshReport(inspect(box));
    expect(report.installation?.manager).toBe('unknown');
    const plan = buildManualUpdatePlan({
      installation: report.installation,
      target: '0.2.3',
      backend: 'none',
      unit: null,
    });
    expect(plan.state).toBe('unknown');
    expect(plan.commands).toEqual([]);
  });

  it('refuses to attribute npm when the exact root query does not answer', () => {
    const box = sandbox({ npmPrefix: join(tmpdir(), 'dsh-inspect-npm-prefix'), packagePrefix: null });
    const prefix = join(box.root, 'prefix-unproven');
    const entry = installAt(prefix);
    rmSync(box.dsh, { force: true });
    symlinkSync(entry, box.dsh);
    // Answers `prefix -g` but fails the root query that proves the target.
    writeFileSync(join(box.home, '.local', 'bin', 'npm'), `#!/bin/sh\nif [ "$1" = prefix ]; then printf '%s\\n' '${prefix}'; exit 0; fi\nexit 1\n`);
    chmodSync(join(box.home, '.local', 'bin', 'npm'), 0o755);

    const report = parseSharedDshReport(inspect(box));
    expect(report.installation?.manager).toBe('unknown');
    const plan = buildManualUpdatePlan({
      installation: report.installation,
      target: '0.2.3',
      backend: 'none',
      unit: null,
    });
    expect(plan.state).toBe('unknown');
    expect(plan.commands).toEqual([]);
  });

  it('refuses an npm root query that exits nonzero even when stdout names the canonical root', () => {
    const box = sandbox({ npmPrefix: join(tmpdir(), 'dsh-inspect-npm-prefix'), packagePrefix: null });
    const prefix = join(box.home, '.local');
    const entry = installAt(prefix);
    rmSync(box.dsh, { force: true });
    symlinkSync(entry, box.dsh);
    writeFileSync(join(box.home, '.local', 'bin', 'npm'), npmShim(prefix, 'lib/node_modules', { root: 1 }));
    chmodSync(join(box.home, '.local', 'bin', 'npm'), 0o755);

    const report = parseSharedDshReport(inspect(box));
    expect(report.installation?.manager).toBe('unknown');
    const plan = buildManualUpdatePlan({
      installation: report.installation,
      target: '0.2.3',
      backend: 'none',
      unit: null,
    });
    expect(plan.state).toBe('unknown');
    expect(plan.commands).toEqual([]);
  });

  it('refuses an npm prefix query that exits nonzero even when stdout names the prefix', () => {
    const box = sandbox({ npmPrefix: join(tmpdir(), 'dsh-inspect-npm-prefix'), packagePrefix: null });
    const prefix = join(box.home, '.local');
    const entry = installAt(prefix);
    rmSync(box.dsh, { force: true });
    symlinkSync(entry, box.dsh);
    writeFileSync(join(box.home, '.local', 'bin', 'npm'), npmShim(prefix, 'lib/node_modules', { prefix: 1 }));
    chmodSync(join(box.home, '.local', 'bin', 'npm'), 0o755);

    const report = parseSharedDshReport(inspect(box));
    expect(report.installation?.manager).toBe('unknown');
  });

  it('does not use the issue #55 npm fallback when the root query exits nonzero', () => {
    // The primary npm prefix is elsewhere, so only the fallback candidate
    // (`~/.local`) holds the package. Its root query prints the canonical path
    // but exits nonzero, which is not proof of the write target.
    const box = sandbox({ npmPrefix: join(tmpdir(), 'dsh-inspect-npm-prefix') });
    writeFileSync(
      join(box.home, '.local', 'bin', 'npm'),
      npmShim(join(tmpdir(), 'dsh-inspect-npm-prefix'), 'lib/node_modules', { root: 1 }),
    );
    chmodSync(join(box.home, '.local', 'bin', 'npm'), 0o755);

    const report = parseSharedDshReport(inspect(box));
    expect(report.installation?.manager).toBe('unknown');
    const plan = buildManualUpdatePlan({
      installation: report.installation,
      target: '0.2.3',
      backend: 'none',
      unit: null,
    });
    expect(plan.state).toBe('unknown');
    expect(plan.commands).toEqual([]);
  });

  it('refuses a pnpm root query that exits nonzero even when stdout names the root', () => {
    const box = sandbox({ npmPrefix: join(tmpdir(), 'dsh-inspect-npm-prefix'), packagePrefix: null });
    rmSync(box.dsh, { force: true });
    const globalDir = join(box.home, '.local', 'share', 'pnpm', 'global');
    const root = join(globalDir, '5', 'node_modules');
    const pkg = join(root, '@deepseek-ai', 'dsh');
    mkdirSync(join(pkg, 'lib'), { recursive: true });
    const entry = join(pkg, 'lib', 'bin.js');
    writeFileSync(entry, "#!/bin/sh\nprintf 'dsh 0.2.2-rc.3\\n'\n");
    chmodSync(entry, 0o755);
    writeFileSync(join(pkg, 'package.json'), '{"name":"@deepseek-ai/dsh","version":"0.2.2-rc.3"}');
    symlinkSync(entry, box.dsh);

    const pnpm = join(box.home, '.local', 'bin', 'pnpm');
    writeFileSync(
      pnpm,
      [
        '#!/bin/sh',
        `if [ "$1" = root ]; then printf '%s\\n' '${root}'; exit 1; fi`,
        `if [ "$1" = "--config.global-dir=${globalDir}" ]; then printf '%s\\n' '${root}'; exit 0; fi`,
        'exit 1',
      ].join('\n') + '\n',
    );
    chmodSync(pnpm, 0o755);

    const report = parseSharedDshReport(inspect(box));
    expect(report.installation?.manager).toBe('unknown');
  });

  it('refuses a pnpm global-dir proof query that exits nonzero even when stdout names the root', () => {
    const box = sandbox({ npmPrefix: join(tmpdir(), 'dsh-inspect-npm-prefix'), packagePrefix: null });
    rmSync(box.dsh, { force: true });
    const globalDir = join(box.home, '.local', 'share', 'pnpm', 'global');
    const root = join(globalDir, '5', 'node_modules');
    const pkg = join(root, '@deepseek-ai', 'dsh');
    mkdirSync(join(pkg, 'lib'), { recursive: true });
    const entry = join(pkg, 'lib', 'bin.js');
    writeFileSync(entry, "#!/bin/sh\nprintf 'dsh 0.2.2-rc.3\\n'\n");
    chmodSync(entry, 0o755);
    writeFileSync(join(pkg, 'package.json'), '{"name":"@deepseek-ai/dsh","version":"0.2.2-rc.3"}');
    symlinkSync(entry, box.dsh);

    const pnpm = join(box.home, '.local', 'bin', 'pnpm');
    writeFileSync(
      pnpm,
      [
        '#!/bin/sh',
        `if [ "$1" = root ]; then printf '%s\\n' '${root}'; exit 0; fi`,
        `if [ "$1" = "--config.global-dir=${globalDir}" ]; then printf '%s\\n' '${root}'; exit 1; fi`,
        'exit 1',
      ].join('\n') + '\n',
    );
    chmodSync(pnpm, 0o755);

    const report = parseSharedDshReport(inspect(box));
    expect(report.installation?.manager).toBe('unknown');
  });

  it('does not use the issue #55 fallback for a package under prefix/node_modules', () => {
    const box = sandbox({ npmPrefix: join(tmpdir(), 'dsh-inspect-npm-prefix'), packagePrefix: null });
    const prefix = join(box.home, '.local');
    const pkg = join(prefix, 'node_modules', '@deepseek-ai', 'dsh');
    const entry = installPackageAt(pkg);
    rmSync(box.dsh, { force: true });
    symlinkSync(entry, box.dsh);

    const report = parseSharedDshReport(inspect(box));
    expect(report.installation?.manager).toBe('unknown');
    const plan = buildManualUpdatePlan({
      installation: report.installation,
      target: '0.2.3',
      backend: 'none',
      unit: null,
    });
    expect(plan.state).toBe('unknown');
    expect(plan.commands).toEqual([]);
  });

  // `test -w` is true for root regardless of the mode, so this case can only say
  // something when the suite runs unprivileged.
  const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;

  it('refuses a pnpm root that its global-dir query does not confirm', () => {
    const box = sandbox({ npmPrefix: join(tmpdir(), 'dsh-inspect-npm-prefix'), packagePrefix: null });
    rmSync(box.dsh, { force: true });
    const globalDir = join(box.home, '.local', 'share', 'pnpm', 'global');
    const root = join(globalDir, '5', 'node_modules');
    const pkg = join(root, '@deepseek-ai', 'dsh');
    mkdirSync(join(pkg, 'lib'), { recursive: true });
    const entry = join(pkg, 'lib', 'bin.js');
    writeFileSync(entry, "#!/bin/sh\nprintf 'dsh 0.2.2-rc.3\\n'\n");
    chmodSync(entry, 0o755);
    symlinkSync(entry, box.dsh);

    // An unversioned root, or a global-dir query that answers another layout,
    // is not proof that `--global-dir G` installs into the reported prefix.
    const pnpm = join(box.home, '.local', 'bin', 'pnpm');
    writeFileSync(
      pnpm,
      [
        '#!/bin/sh',
        `if [ "$1" = root ]; then printf '%s\\n' '${root}'; exit 0; fi`,
        `if [ "$1" = "--config.global-dir=${globalDir}" ]; then printf '%s\\n' '${join(globalDir, '6', 'node_modules')}'; exit 0; fi`,
        'exit 1',
      ].join('\n') + '\n',
    );
    chmodSync(pnpm, 0o755);

    const report = parseSharedDshReport(inspect(box));
    expect(report.found).toBe(true);
    expect(report.installation?.manager).toBe('unknown');
    const plan = buildManualUpdatePlan({
      installation: report.installation,
      target: '0.2.3',
      backend: 'none',
      unit: null,
    });
    expect(plan.state).toBe('unknown');
    expect(plan.commands).toEqual([]);
  });

  it.skipIf(asRoot)('reports an unwritable fallback prefix as readonly', () => {
    // A root-owned fallback prefix still needs `sudo env "PATH=$PATH"` in the
    // install line, so writability has to follow the prefix that was found.
    const box = sandbox({ npmPrefix: join(tmpdir(), 'dsh-inspect-npm-prefix'), packagePrefix: null });
    const prefix = join(box.home, '.npm-global');
    const entry = installAt(prefix);
    rmSync(box.dsh, { force: true });
    symlinkSync(join(entry), box.dsh);

    chmodSync(prefix, 0o555);
    try {
      const report = parseSharedDshReport(inspect(box));
      expect(report.installation?.manager).toBe('npm');
      expect(report.installation?.prefix).toBe(prefix);
      expect(report.installation?.writable).toBe(false);
    } finally {
      chmodSync(prefix, 0o755);
    }
  });
});
