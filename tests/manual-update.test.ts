/**
 * Manual update instructions.
 *
 * The app does not install anything any more: it shows exact commands for the
 * owner. These tests pin the version guard, the manager-specific install line,
 * the stop/install/start order and — most importantly — that an unknown or
 * unmanaged installation produces no command at all.
 */
import { describe, expect, it } from 'vitest';
import type { DshInstallation } from '../src/main/core/dsh-locate.js';
import {
  DSH_PACKAGE,
  buildManualUpdatePlan,
  type ManualUpdateUnit,
  isExactVersion,
  isSameVersion,
  isValidUnitName,
} from '../src/main/core/manual-update.js';

function installation(overrides: Partial<DshInstallation> = {}): DshInstallation {
  return {
    path: '/home/triag/.npm-global/bin/dsh',
    realPath: '/home/triag/.npm-global/lib/node_modules/@deepseek-ai/dsh/bin/dsh.js',
    symlink: true,
    version: '0.2.1',
    manager: 'npm',
    prefix: '/home/triag/.npm-global',
    packageDir: '/home/triag/.npm-global/lib/node_modules/@deepseek-ai/dsh',
    writable: true,
    managerPath: '/usr/bin/npm',
    source: 'login-shell',
    foreignProcesses: 0,
    foreignPids: [],
    loginShellRealPath: '/home/triag/.npm-global/lib/node_modules/@deepseek-ai/dsh/bin/dsh.js',
    loginShellVersion: '0.2.1',
    ...overrides,
  };
}

describe('exact version guard', () => {
  it('accepts plain and pre-release versions', () => {
    expect(isExactVersion('0.2.2')).toBe(true);
    expect(isExactVersion('0.2.2-rc.1')).toBe(true);
    expect(isExactVersion('1.0.0-beta.11')).toBe(true);
  });

  it('rejects ranges, tags and anything a shell could interpret', () => {
    for (const value of ['latest', '^0.2.2', '>=0.2.2', '0.2.2 || 0.3.0', '0.2.2;rm -rf /', '', 'v0.2.2.x', null, 3]) {
      expect(isExactVersion(value)).toBe(false);
    }
  });

  it('never treats a longer version as the shorter one', () => {
    expect(isSameVersion('0.2.2-rc.1', '0.2.2-rc.10')).toBe(false);
    expect(isSameVersion('0.2.2', '0.2.2')).toBe(true);
    expect(isSameVersion('0.2.2', null)).toBe(false);
  });
});

describe('unit name guard', () => {
  it('accepts a real service name and rejects shell text', () => {
    expect(isValidUnitName('dsh-web.service')).toBe(true);
    expect(isValidUnitName('dsh-web-dev@1.service')).toBe(true);
    for (const value of ['', 'dsh-web', '../../evil.service', 'dsh; rm -rf /.service', 'dsh web.service', null, 7]) {
      expect(isValidUnitName(value)).toBe(false);
    }
  });
});

describe('manual update commands', () => {
  it('stops the system unit, installs the exact npm version and starts it again', () => {
    const plan = buildManualUpdatePlan({
      installation: installation(),
      target: '0.2.2',
      backend: 'attached',
      unit: { scope: 'system', name: 'dsh-web.service' },
    });
    expect(plan.state).toBe('pending');
    expect(plan.installed).toBe('0.2.1');
    expect(plan.commands).toEqual([
      'sudo systemctl stop dsh-web.service',
      `"/usr/bin/npm" install -g --prefix "/home/triag/.npm-global" ${DSH_PACKAGE}@0.2.2`,
      'sudo systemctl start dsh-web.service',
    ]);
  });

  it('uses a user unit without sudo', () => {
    const plan = buildManualUpdatePlan({
      installation: installation(),
      target: '0.2.2',
      backend: 'attached',
      unit: { scope: 'user', name: 'dsh-web.service' },
    });
    expect(plan.commands).toEqual([
      'systemctl --user stop dsh-web.service',
      `"/usr/bin/npm" install -g --prefix "/home/triag/.npm-global" ${DSH_PACKAGE}@0.2.2`,
      'systemctl --user start dsh-web.service',
    ]);
  });

  it('uses the exact pnpm executable and its global directory', () => {
    const prefix = '/home/dev/.local/share/pnpm/global/5/node_modules';
    const pkg = `${prefix}/@deepseek-ai/dsh`;
    const plan = buildManualUpdatePlan({
      installation: installation({
        manager: 'pnpm',
        managerPath: '/home/dev/.local/bin/pnpm',
        path: '/home/dev/.local/bin/dsh',
        prefix,
        packageDir: pkg,
        realPath: `${pkg}/bin/dsh.js`,
      }),
      target: '0.2.2',
      backend: 'none',
      unit: null,
    });
    expect(plan.commands).toEqual([
      `"/home/dev/.local/bin/pnpm" add -g --global-dir "/home/dev/.local/share/pnpm/global" ${DSH_PACKAGE}@0.2.2`,
    ]);
  });

  it('never falls back to a bare package manager or the default prefix', () => {
    const bad: Partial<DshInstallation>[] = [
      { managerPath: null },
      { managerPath: 'npm' },
      { managerPath: '/usr/bin/npm; rm -rf /' },
      { managerPath: '/usr/bin/npm --prefix /' },
      { managerPath: '/usr/bin/./../bin/npm' },
      { prefix: null },
      { prefix: 'relative/prefix' },
      { prefix: '/' },
    ];
    for (const overrides of bad) {
      const plan = buildManualUpdatePlan({
        installation: installation(overrides),
        target: '0.2.2',
        backend: 'owned',
        unit: null,
      });
      expect(plan.state, JSON.stringify(overrides)).toBe('unknown');
      expect(plan.commands, JSON.stringify(overrides)).toEqual([]);
      expect(plan.description, JSON.stringify(overrides)).not.toContain('sudo');
      expect(plan.description, JSON.stringify(overrides)).not.toContain('npm install');
    }
  });

  it('refuses an installation whose package does not belong to the prefix', () => {
    const bad: Partial<DshInstallation>[] = [
      { packageDir: '/home/other/lib/node_modules/@deepseek-ai/dsh' },
      { packageDir: '/home/triag/.npm-global/lib/node_modules/@deepseek-ai/other' },
      { packageDir: null },
      { realPath: '/home/triag/.npm-global/bin/dsh' },
      { realPath: null as unknown as string },
      { path: null as unknown as string },
    ];
    for (const overrides of bad) {
      const plan = buildManualUpdatePlan({
        installation: installation(overrides),
        target: '0.2.2',
        backend: 'none',
        unit: null,
      });
      expect(plan.state, JSON.stringify(overrides)).toBe('unknown');
      expect(plan.commands, JSON.stringify(overrides)).toEqual([]);
    }
  });

  it('quotes absolute paths that contain spaces', () => {
    const root = '/home/dev/My Tools';
    const prefix = root;
    const pkg = `${prefix}/lib/node_modules/@deepseek-ai/dsh`;
    const plan = buildManualUpdatePlan({
      installation: installation({
        path: `${root}/bin/dsh`,
        realPath: `${pkg}/bin/dsh.js`,
        managerPath: '/opt/Node Tools/bin/npm',
        prefix,
        packageDir: pkg,
      }),
      target: '0.2.2',
      backend: 'none',
      unit: null,
    });
    expect(plan.commands).toEqual([
      `"/opt/Node Tools/bin/npm" install -g --prefix "${prefix}" ${DSH_PACKAGE}@0.2.2`,
    ]);
  });

  it('refuses a pnpm prefix whose global directory cannot be derived', () => {
    const prefix = '/home/dev/.local/share/pnpm/global/node_modules';
    const pkg = `${prefix}/@deepseek-ai/dsh`;
    const plan = buildManualUpdatePlan({
      installation: installation({
        manager: 'pnpm',
        managerPath: '/usr/bin/pnpm',
        prefix,
        packageDir: pkg,
        realPath: `${pkg}/bin/dsh.js`,
      }),
      target: '0.2.2',
      backend: 'none',
      unit: null,
    });
    expect(plan.state).toBe('unknown');
    expect(plan.commands).toEqual([]);
    expect(plan.description).toContain('pnpm');
  });

  it('never invents a unit for a backend started by hand', () => {
    const plan = buildManualUpdatePlan({
      installation: installation(),
      target: '0.2.2',
      backend: 'attached',
      unit: null,
    });
    expect(plan.commands).toEqual([`"/usr/bin/npm" install -g --prefix "/home/triag/.npm-global" ${DSH_PACKAGE}@0.2.2`]);
    expect(plan.description).toContain('not started by systemd');
  });

  it('leaves stopping its own backend to the app instead of showing a kill line', () => {
    // A `kill <pid>; sleep 2` line ages badly: the pid is stale by the time the
    // owner copies it, and killing a recycled pid is worse than not stopping.
    // The app stops its own backend through the ownership-proven path.
    const plan = buildManualUpdatePlan({
      installation: installation(),
      target: '0.2.2',
      backend: 'owned',
      unit: null,
    });
    expect(plan.commands).toEqual([`"/usr/bin/npm" install -g --prefix "/home/triag/.npm-global" ${DSH_PACKAGE}@0.2.2`]);
    expect(plan.commands.some((line) => line.startsWith('kill '))).toBe(false);
    expect(plan.description).toContain('stops its own backend');
    expect(plan.runInConsole).toBe(true);
  });

  it('shows no command when the published version could not be checked', () => {
    // The cache keeps the last version after a failed lookup; presenting it as
    // current would produce a command for a version that may not be the newest.
    const plan = buildManualUpdatePlan({
      installation: installation(),
      target: '0.2.2',
      targetError: 'upstream lookup timed out',
      backend: 'attached',
      unit: { scope: 'system', name: 'dsh-web.service' },
    });
    expect(plan.commands).toEqual([]);
    expect(plan.state).toBe('unknown');
    expect(plan.description).toContain('upstream lookup timed out');
  });

  it('runs the install as root when the prefix is not writable', () => {
    const plan = buildManualUpdatePlan({
      installation: installation({ writable: false }),
      target: '0.2.2',
      backend: 'attached',
      unit: { scope: 'system', name: 'dsh-web.service' },
    });
    expect(plan.description).toContain('needs root');
    expect(plan.commands[1]).toBe(
      `sudo env "PATH=$PATH" "/usr/bin/npm" install -g --prefix "/home/triag/.npm-global" ${DSH_PACKAGE}@0.2.2`,
    );
  });

  it('does not offer console Run when the install target is only proven through sudo', () => {
    const unit: ManualUpdateUnit = { scope: 'system', name: 'dsh-web.service' };
    const npmInstall = `sudo env "PATH=$PATH" "/usr/bin/npm" install -g --prefix "/home/triag/.npm-global" ${DSH_PACKAGE}@0.2.2`;
    const cases: { backend: 'owned' | 'attached' | 'none'; unit: ManualUpdateUnit | null; commands: string[] }[] = [
      { backend: 'owned', unit: null, commands: [npmInstall] },
      { backend: 'none', unit: null, commands: [npmInstall] },
      { backend: 'attached', unit, commands: ['sudo systemctl stop dsh-web.service', npmInstall, 'sudo systemctl start dsh-web.service'] },
    ];
    for (const testCase of cases) {
      const plan = buildManualUpdatePlan({
        installation: installation({ writable: false }),
        target: '0.2.2',
        backend: testCase.backend,
        unit: testCase.unit,
      });
      const label = `${testCase.backend}/${testCase.unit?.scope ?? 'none'}`;
      expect(plan.state, label).toBe('pending');
      expect(plan.commands, label).toEqual(testCase.commands);
      expect(plan.runInConsole, label).toBe(false);
      expect(plan.description, label).toContain('needs root');
      expect(plan.description, label).toMatch(/Run in console is unavailable/i);
      expect(plan.description, label).toContain('WSL terminal');
      expect(plan.description, label).not.toContain('app pauses itself');
      expect(plan.description, label).not.toContain('The app stops its own backend before running this in the console');
    }
  });

  it('does not offer console Run for a privilege-escalated pnpm install', () => {
    const prefix = '/usr/local/share/pnpm/global/5/node_modules';
    const pkg = `${prefix}/@deepseek-ai/dsh`;
    const plan = buildManualUpdatePlan({
      installation: installation({
        manager: 'pnpm',
        managerPath: '/usr/bin/pnpm',
        path: '/usr/local/bin/dsh',
        prefix,
        packageDir: pkg,
        realPath: `${pkg}/bin/dsh.js`,
        writable: false,
      }),
      target: '0.2.2',
      backend: 'owned',
      unit: null,
    });
    expect(plan.commands).toEqual([
      `sudo env "PATH=$PATH" "/usr/bin/pnpm" add -g --global-dir "/usr/local/share/pnpm/global" ${DSH_PACKAGE}@0.2.2`,
    ]);
    expect(plan.runInConsole).toBe(false);
    expect(plan.description).toMatch(/Run in console is unavailable/i);
    expect(plan.description).toContain('needs root');
  });

  it('offers the console only where the app can stop and start the backend itself', () => {
    const plan = (backend: 'owned' | 'attached' | 'none', unit: ManualUpdateUnit | null) =>
      buildManualUpdatePlan({ installation: installation(), target: '0.2.2', backend, unit, });
    expect(plan('owned', null).runInConsole).toBe(true);
    expect(plan('none', null).runInConsole).toBe(true);
    expect(plan('attached', { scope: 'system', name: 'dsh-web.service' }).runInConsole).toBe(true);
    // A user unit is out of scope for the console: the app never manages it, and
    // a hand-started backend has nothing to stop.
    expect(plan('attached', { scope: 'user', name: 'dsh-web.service' }).runInConsole).toBe(false);
    expect(plan('attached', null).runInConsole).toBe(false);
  });

  it('shows only the install line when no backend is running', () => {
    const plan = buildManualUpdatePlan({
      installation: installation(),
      target: '0.2.2',
      backend: 'none',
      unit: null,
    });
    expect(plan.commands).toEqual([`"/usr/bin/npm" install -g --prefix "/home/triag/.npm-global" ${DSH_PACKAGE}@0.2.2`]);
    expect(plan.description).toContain('No backend is running');
  });

  it('blocks console Run when a saved backend could not be confirmed', () => {
    const plan = buildManualUpdatePlan({
      installation: installation(),
      target: '0.2.2',
      backend: 'unconfirmed',
      unit: null,
    });
    expect(plan.state).toBe('pending');
    expect(plan.commands).toEqual([`"/usr/bin/npm" install -g --prefix "/home/triag/.npm-global" ${DSH_PACKAGE}@0.2.2`]);
    expect(plan.runInConsole).toBe(false);
    expect(plan.description).toMatch(/saved backend could not be confirmed/i);
    expect(plan.description).toContain('WSL terminal');
    expect(plan.description).not.toContain('No backend is running');
  });

  it('drops a unit name that does not pass the guard', () => {
    const plan = buildManualUpdatePlan({
      installation: installation(),
      target: '0.2.2',
      backend: 'attached',
      unit: { scope: 'system', name: '..;rm -rf' },
    });
    expect(plan.commands).toEqual([`"/usr/bin/npm" install -g --prefix "/home/triag/.npm-global" ${DSH_PACKAGE}@0.2.2`]);
    expect(plan.description).toContain('could not be identified reliably');
  });

  it('never offers a downgrade when the published version is older', () => {
    const plan = buildManualUpdatePlan({
      installation: installation({ version: '0.3.0' }),
      target: '0.2.2',
      backend: 'none',
      unit: null,
    });
    expect(plan.state).toBe('installed');
    expect(plan.commands).toEqual([]);
    expect(plan.runInConsole).toBe(false);
    expect(plan.description).toContain('newer');
  });

  it('reports the installed state and no command when the versions agree', () => {
    const plan = buildManualUpdatePlan({
      installation: installation({ version: '0.2.2' }),
      target: '0.2.2',
      backend: 'attached',
      unit: { scope: 'system', name: 'dsh-web.service' },
    });
    expect(plan.state).toBe('installed');
    expect(plan.commands).toEqual([]);
    expect(plan.description).toContain('0.2.2');
  });

  it('shows no command when the target version is invalid or unknown', () => {
    for (const target of [null, 'latest', '0.2.2; rm -rf /']) {
      const plan = buildManualUpdatePlan({
        installation: installation(),
        target,
        backend: 'none',
        unit: null,
      });
      expect(plan.state).toBe('unknown');
      expect(plan.commands).toEqual([]);
      expect(plan.description).not.toBeNull();
    }
  });

  it('shows no command when the installation is missing or unmanaged', () => {
    const missing = buildManualUpdatePlan({ installation: null, target: '0.2.2', backend: 'none', unit: null });
    expect(missing.commands).toEqual([]);
    expect(missing.state).toBe('unknown');

    const unknownManager = buildManualUpdatePlan({
      installation: installation({ manager: 'unknown' }),
      target: '0.2.2',
      backend: 'none',
      unit: null,
    });
    expect(unknownManager.commands).toEqual([]);
    expect(unknownManager.state).toBe('unknown');
  });

  it('shows no command when the installed version cannot be read', () => {
    const plan = buildManualUpdatePlan({
      installation: installation({ version: null }),
      target: '0.2.2',
      backend: 'none',
      unit: null,
    });
    expect(plan.state).toBe('unknown');
    expect(plan.commands).toEqual([]);
  });

  it('refuses an npm package under prefix/node_modules because the command targets prefix/lib/node_modules', () => {
    const prefix = '/home/triag/.npm-global';
    const wrongPkg = `${prefix}/node_modules/@deepseek-ai/dsh`;
    const plan = buildManualUpdatePlan({
      installation: installation({
        prefix,
        packageDir: wrongPkg,
        realPath: `${wrongPkg}/bin/dsh.js`,
        path: `${prefix}/node_modules/.bin/dsh`,
      }),
      target: '0.2.2',
      backend: 'owned',
      unit: null,
    });
    expect(plan.state).toBe('unknown');
    expect(plan.commands).toEqual([]);
    expect(plan.description).toContain('package directory');
  });

  it('accepts the canonical npm package root and escalates an unwritable prefix', () => {
    const prefix = '/usr/local';
    const pkg = `${prefix}/lib/node_modules/@deepseek-ai/dsh`;
    const plan = buildManualUpdatePlan({
      installation: installation({
        prefix,
        packageDir: pkg,
        realPath: `${pkg}/bin/dsh.js`,
        path: `${prefix}/bin/dsh`,
        writable: false,
      }),
      target: '0.2.2',
      backend: 'owned',
      unit: null,
    });
    expect(plan.state).toBe('pending');
    expect(plan.commands).toEqual([
      `sudo env "PATH=$PATH" "/usr/bin/npm" install -g --prefix "${prefix}" ${DSH_PACKAGE}@0.2.2`,
    ]);
  });

  it('refuses a manager binary that is not the manager it claims to be', () => {
    for (const managerPath of ['/usr/bin/python3', '/usr/bin/npm-other', '/usr/bin/pnpm']) {
      const plan = buildManualUpdatePlan({
        installation: installation({ managerPath }),
        target: '0.2.2',
        backend: 'none',
        unit: null,
      });
      expect(plan.state, managerPath).toBe('unknown');
      expect(plan.commands, managerPath).toEqual([]);
    }
  });

  it('escalates a canonical pnpm prefix when the global directory is unwritable', () => {
    const prefix = '/usr/local/share/pnpm/global/5/node_modules';
    const pkg = `${prefix}/@deepseek-ai/dsh`;
    const plan = buildManualUpdatePlan({
      installation: installation({
        manager: 'pnpm',
        managerPath: '/usr/bin/pnpm',
        path: '/usr/local/bin/dsh',
        prefix,
        packageDir: pkg,
        realPath: `${pkg}/bin/dsh.js`,
        writable: false,
      }),
      target: '0.2.2',
      backend: 'none',
      unit: null,
    });
    expect(plan.state).toBe('pending');
    expect(plan.commands).toEqual([
      `sudo env "PATH=$PATH" "/usr/bin/pnpm" add -g --global-dir "/usr/local/share/pnpm/global" ${DSH_PACKAGE}@0.2.2`,
    ]);
  });

  it('refuses a pnpm package that is not directly under the reported root', () => {
    const prefix = '/home/dev/.local/share/pnpm/global/5/node_modules';
    const plan = buildManualUpdatePlan({
      installation: installation({
        manager: 'pnpm',
        managerPath: '/usr/bin/pnpm',
        prefix,
        packageDir: `${prefix}/node_modules/@deepseek-ai/dsh`,
      }),
      target: '0.2.2',
      backend: 'none',
      unit: null,
    });
    expect(plan.state).toBe('unknown');
    expect(plan.commands).toEqual([]);
  });

});
