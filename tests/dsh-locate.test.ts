/**
 * Issue #17 — parsing the read-only provenance report.
 *
 * The report is the only evidence the app has about which `dsh` it runs and how
 * that file is managed, so a report it cannot fully trust must resolve to
 * "not found" instead of a guess: the update policy then fails closed.
 */
import { describe, expect, it } from 'vitest';
import {
  INSPECT_MARKER,
  describeInstallScope,
  parseSharedDshReport,
} from '../src/main/core/dsh-locate.js';

const PREFIX = '/home/dev/.npm-global';
const PKG = `${PREFIX}/lib/node_modules/@deepseek-ai/dsh`;

function report(fields: Record<string, string>, extra: string[] = []): string {
  return [
    ...Object.entries({ found: 'yes', ...fields }).map(([key, value]) => `${INSPECT_MARKER} ${key}=${value}`),
    ...extra,
  ].join('\n');
}

const base: Record<string, string> = {
  path: `${PREFIX}/bin/dsh`,
  real: `${PKG}/bin/dsh.js`,
  link: 'yes',
  source: 'login-shell',
  version: '0.2.1-rc.5',
  managerbin: '/usr/bin/npm',
  manager: 'npm',
  prefix: PREFIX,
  package: PKG,
  writable: 'yes',
  foreign: '0',
  foreignpids: '',
  loginreal: `${PKG}/bin/dsh.js`,
  loginversion: '0.2.1-rc.5',
};

describe('provenance report parsing', () => {
  it('parses a complete npm global report', () => {
    const parsed = parseSharedDshReport(report(base, ['noise line', 'update: something']));
    expect(parsed.found).toBe(true);
    expect(parsed.installation).toEqual({
      path: `${PREFIX}/bin/dsh`,
      realPath: `${PKG}/bin/dsh.js`,
      symlink: true,
      version: '0.2.1-rc.5',
      manager: 'npm',
      prefix: PREFIX,
      packageDir: PKG,
      writable: true,
      managerPath: '/usr/bin/npm',
      source: 'login-shell',
      foreignProcesses: 0,
      foreignPids: [],
      loginShellRealPath: `${PKG}/bin/dsh.js`,
      loginShellVersion: '0.2.1-rc.5',
    });
  });

  it('keeps the pid list that proves the backend may be stopped', () => {
    // The key charset and the value charset are validated before anything is
    // used; a pid list that does not survive that check makes every coordinated
    // update refuse, so this asserts the round trip, not just the parser.
    const parsed = parseSharedDshReport(
      report({ ...base, foreign: '2', foreignpids: '194,500' }, []),
    );
    expect(parsed.installation?.foreignPids).toEqual([194, 500]);
    expect(parsed.installation?.foreignProcesses).toBe(2);
    // Junk inside a list is dropped, not turned into a pid.
    expect(
      parseSharedDshReport(report({ ...base, foreign: '1', foreignpids: '194,abc,0,-3,194' }, []))
        .installation?.foreignPids,
    ).toEqual([194]);
  });

  it('reports a missing installation without inventing a path', () => {
    const parsed = parseSharedDshReport(`${INSPECT_MARKER} legacy=no\n${INSPECT_MARKER} found=no`);
    expect(parsed).toEqual({ found: false, installation: null, legacyRuntimePresent: false });
  });

  it('reports that an older private runtime still exists', () => {
    const parsed = parseSharedDshReport(`${INSPECT_MARKER} legacy=yes\n${INSPECT_MARKER} found=no`);
    expect(parsed.found).toBe(false);
    expect(parsed.legacyRuntimePresent).toBe(true);
  });

  it('refuses a report whose paths are not absolute', () => {
    expect(parseSharedDshReport(report({ ...base, real: 'lib/dsh.js' })).installation).toBeNull();
    expect(parseSharedDshReport(report({ ...base, path: './bin/dsh' })).installation).toBeNull();
    expect(parseSharedDshReport(report({ ...base, real: '/a/../b' })).installation).toBeNull();
  });

  it('refuses marker values that could be shell text', () => {
    const parsed = parseSharedDshReport(report({ ...base, path: '/home/dev/$(id)/bin/dsh' }));
    expect(parsed.installation).toBeNull();
  });

  it('normalises unknown managers, sources and counts', () => {
    const parsed = parseSharedDshReport(
      report({ ...base, manager: 'bun', source: 'weird', foreign: 'many', writable: 'maybe' }),
    );
    expect(parsed.installation?.manager).toBe('unknown');
    expect(parsed.installation?.source).toBe('fallback');
    expect(parsed.installation?.foreignProcesses).toBe(0);
    expect(parsed.installation?.writable).toBe(false);
  });

  it('treats a pnpm report as its own manager', () => {
    const parsed = parseSharedDshReport(report({ ...base, manager: 'pnpm', prefix: '/home/dev/.local/share/pnpm/global/5' }));
    expect(parsed.installation?.manager).toBe('pnpm');
  });

  it('accepts the classic global layout as well', () => {
    const parsed = parseSharedDshReport(report({ ...base, prefix: '/usr/local', package: '/usr/local/lib/node_modules/@deepseek-ai/dsh', real: '/usr/local/lib/node_modules/@deepseek-ai/dsh/bin/dsh.js' }));
    expect(parsed.installation).not.toBeNull();
  });
});

describe('installation scope', () => {
  it('describes the installation scope for the UI', () => {
    expect(describeInstallScope(PREFIX)).toBe(`user (${PREFIX})`);
    expect(describeInstallScope('/usr/local')).toBe('system-wide (/usr/local)');
    expect(describeInstallScope('/opt/node')).toBe('system-wide (/opt/node)');
    expect(describeInstallScope(null)).toBe('unknown');
  });
});

describe('login shell fields (issue #17 review B3)', () => {
  it('parses the login-shell fields and ignores malformed ones', () => {
    const parsed = parseSharedDshReport(report(base));
    expect(parsed.installation?.loginShellRealPath).toBe(`${PKG}/bin/dsh.js`);
    expect(parsed.installation?.loginShellVersion).toBe('0.2.1-rc.5');
    // A value the app cannot trust is dropped instead of becoming a path.
    const spaced = parseSharedDshReport(
      report({ ...base, loginreal: '/home/dev/with space/dsh', loginversion: '0.2.1-rc.5' }),
    );
    expect(spaced.installation?.loginShellRealPath).toBe('/home/dev/with space/dsh');
    expect(spaced.installation?.loginShellVersion).toBe('0.2.1-rc.5');
    const broken = parseSharedDshReport(
      report({ ...base, loginreal: '/home/dev/$(id)/dsh', loginversion: 'nonsense version' }),
    );
    expect(broken.installation?.loginShellRealPath).toBeNull();
    expect(broken.installation?.loginShellVersion).toBeNull();
    // The installation itself is still usable, but the update is refused: a shell
    // value the app cannot trust cannot prove the terminal runs the same file.
    expect(broken.installation?.realPath).toBe(`${PKG}/bin/dsh.js`);
  });
});
