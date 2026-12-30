/**
 * R2 / P2-3: the existing isolated profile must stay private.
 *
 * Real execution of the real launcher scripts inside disposable sandbox homes.
 * The prepared root and every managed directory must be owned by the current
 * user with mode 0700; unsafe existing directories are refused with exit 68
 * without changing their mode/content. Symlinks and parent replacements are
 * rejected at the launch boundary too. There is no chmod/chown of user paths.
 */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PREPARE_ISOLATION_SCRIPT, SCRIPT_ARGV0, START_WRAPPER_SCRIPT } from '../src/main/wsl/args.js';

const ROOT = '~/.local/share/wsl-web-shell';
const ROOT_REL = '.local/share/wsl-web-shell';
const MANAGED = ['dsh-home', 'agents', 'cache', 'tmp', 'workspace', 'update'];
const shellAvailable = process.platform !== 'win32' && existsSync('/bin/bash') && existsSync('/bin/sh');
const statPath = existsSync('/usr/bin/stat') ? '/usr/bin/stat' : '/bin/stat';

function sandbox(): string {
  return mkdtempSync(join(tmpdir(), 'wss-r2-profile-'));
}

function runScript(
  script: string,
  args: string[],
  home: string,
  options: { pathPrefix?: string } = {},
) {
  const path = `${options.pathPrefix === undefined ? '' : `${options.pathPrefix}:`}/usr/local/bin:/usr/bin:/bin`;
  return spawnSync('/bin/bash', ['-c', script, ...args], {
    encoding: 'utf8',
    cwd: home,
    env: { PATH: path, HOME: home },
  });
}

function writeStub(path: string, marker: string): string {
  writeFileSync(path, `#!/bin/sh\n: > "${marker}"\n`);
  chmodSync(path, 0o755);
  return path;
}

function prepare(home: string, options: { pathPrefix?: string } = {}) {
  return runScript(PREPARE_ISOLATION_SCRIPT, [SCRIPT_ARGV0, ROOT], home, options);
}

function launch(home: string, marker: string, options: { pathPrefix?: string } = {}) {
  const stub = writeStub(join(home, 'dsh-stub'), marker);
  return runScript(
    START_WRAPPER_SCRIPT,
    [stub, '127.0.0.1', '3080', ROOT, '-', '~'],
    home,
    options,
  );
}

describe.skipIf(!shellAvailable)('R2 private existing profile', () => {
  it('accepts a new and an existing owner-only profile and preserves existing data', () => {
    const home = sandbox();
    try {
      const marker = join(home, 'backend-started');
      const first = prepare(home);
      expect(first.stderr).toBe('');
      expect(first.status).toBe(0);
      const root = join(home, ROOT_REL);
      expect(statSync(root).mode & 0o777).toBe(0o700);
      for (const dir of MANAGED) expect(statSync(join(root, dir)).mode & 0o777, dir).toBe(0o700);

      const kept = join(root, 'dsh-home', 'existing.json');
      writeFileSync(kept, '{"synthetic":"data"}\n');

      const second = prepare(home);
      expect(second.status).toBe(0);
      expect(readFileSync(kept, 'utf8')).toBe('{"synthetic":"data"}\n');
      expect(statSync(root).mode & 0o777).toBe(0o700);

      const started = launch(home, marker);
      expect(started.status).toBe(0);
      expect(existsSync(marker)).toBe(true);
      expect(readFileSync(kept, 'utf8')).toBe('{"synthetic":"data"}\n');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each([0o755, 0o777, 0o750, 0o770, 0o711])(
    'refuses an existing root with unsafe mode %o and changes nothing',
    (mode) => {
      const home = sandbox();
      try {
        const root = join(home, ROOT_REL);
        mkdirSync(root, { recursive: true, mode });
        chmodSync(root, mode);
        writeFileSync(join(root, 'notes.txt'), 'keep me\n');
        const before = readdirSync(root).sort();

        const result = prepare(home);

        expect(result.status).toBe(68);
        expect(result.stderr).toMatch(/owner-only|0700|mode 700/i);
        expect(result.stderr).toMatch(/filesystem|DrvFS|ACL|permissions/i);
        expect(statSync(root).mode & 0o777).toBe(mode);
        expect(readdirSync(root).sort()).toEqual(before);
        expect(readFileSync(join(root, 'notes.txt'), 'utf8')).toBe('keep me\n');
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  it('refuses an existing managed directory with unsafe mode and leaves it untouched', () => {
    const home = sandbox();
    try {
      expect(prepare(home).status).toBe(0);
      const root = join(home, ROOT_REL);
      const dshHome = join(root, 'dsh-home');
      const kept = join(dshHome, 'existing.json');
      writeFileSync(kept, 'data\n');
      chmodSync(dshHome, 0o755);
      const before = readdirSync(dshHome).sort();

      const result = prepare(home);

      expect(result.status).toBe(68);
      expect(result.stderr).toMatch(/isolation directory|owner-only|0700/i);
      expect(statSync(dshHome).mode & 0o777).toBe(0o755);
      expect(readdirSync(dshHome).sort()).toEqual(before);
      expect(readFileSync(kept, 'utf8')).toBe('data\n');
      // No files were created anywhere outside the root.
      expect(readdirSync(home).sort()).toEqual(['.local']);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('refuses an existing root owned by another uid without changing it', () => {
    const home = sandbox();
    try {
      const root = join(home, ROOT_REL);
      mkdirSync(root, { recursive: true, mode: 0o700 });
      chmodSync(root, 0o700);
      const bin = join(home, 'fake-bin');
      mkdirSync(bin);
      const fakeStat = join(bin, 'stat');
      writeFileSync(
        fakeStat,
        `#!/bin/sh
if [ "$1" = "-c" ] && [ "$2" = "%u" ]; then echo 12345; exit 0; fi
exec "${statPath}" "$@"
`,
      );
      chmodSync(fakeStat, 0o755);

      const result = prepare(home, { pathPrefix: bin });
      expect(result.status).toBe(68);
      expect(result.stderr).toMatch(/not owned by the current user|owner/i);
      expect(statSync(root).mode & 0o777).toBe(0o700);
      expect(readdirSync(root)).toEqual([]);

      // The launch boundary repeats the owner check when the root was private.
      const marker = join(home, 'backend-started');
      const started = launch(home, marker, { pathPrefix: bin });
      expect(started.status).toBe(68);
      expect(started.stderr).toMatch(/not owned by the current user|owner/i);
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('repeats the privacy check at the launch boundary for root and managed directories', () => {
    for (const target of ['root', 'agents', 'workspace']) {
      const home = sandbox();
      try {
        expect(prepare(home).status).toBe(0);
        const root = join(home, ROOT_REL);
        const path = target === 'root' ? root : join(root, target);
        chmodSync(path, 0o777);

        const marker = join(home, 'backend-started');
        const result = launch(home, marker);

        expect(result.status, target).toBe(68);
        expect(result.stderr, target).toMatch(/owner-only|0700|mode 700/i);
        expect(existsSync(marker), target).toBe(false);
        expect(statSync(path).mode & 0o777, target).toBe(0o777);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
  });

  it('refuses a launch after the root is replaced by a symlink', () => {
    const home = sandbox();
    try {
      expect(prepare(home).status).toBe(0);
      const root = join(home, ROOT_REL);
      const outside = join(home, 'outside-root');
      mkdirSync(outside, { mode: 0o700 });
      for (const dir of MANAGED) mkdirSync(join(outside, dir), { mode: 0o700 });
      renameSync(root, join(home, 'root-real'));
      symlinkSync(outside, root);

      const marker = join(home, 'backend-started');
      const result = launch(home, marker);

      expect(result.status).toBe(67);
      expect(result.stderr).toMatch(/symlink|resolves outside/i);
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('refuses a launch after a parent directory is replaced by a symlink', () => {
    const home = sandbox();
    try {
      expect(prepare(home).status).toBe(0);
      const share = join(home, '.local', 'share');
      const outsideShare = join(home, 'outside-share');
      mkdirSync(join(outsideShare, 'wsl-web-shell', 'dsh-home'), { recursive: true, mode: 0o700 });
      for (const dir of MANAGED) mkdirSync(join(outsideShare, 'wsl-web-shell', dir), { recursive: true, mode: 0o700 });
      chmodSync(outsideShare, 0o700);
      chmodSync(join(outsideShare, 'wsl-web-shell'), 0o700);
      renameSync(share, join(home, 'share-real'));
      symlinkSync(outsideShare, share);

      const marker = join(home, 'backend-started');
      const result = launch(home, marker);

      expect(result.status).toBe(67);
      expect(result.stderr).toMatch(/symlink|resolves outside/i);
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
