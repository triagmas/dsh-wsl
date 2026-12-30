import { describe, expect, it } from 'vitest';
import {
  ArgumentError,
  PREPARE_ISOLATION_SCRIPT,
  PROBE_PROCESS_SCRIPT,
  RESOLVE_RUNTIME_SCRIPT,
  SCRIPT_ARGV0,
  START_WRAPPER_SCRIPT,
  VERSION_PROBE_SCRIPT,
  FIND_KEEPALIVE_SCRIPT,
  KEEPALIVE_PID_MARKER,
  KEEPALIVE_SLEEP_SECONDS,
  buildDshPathCheckArgs,
  buildFindKeepaliveArgs,
  buildKeepaliveArgs,
  buildKeepaliveProbeArgs,
  buildDshVersionArgs,
  buildListDistrosArgs,
  buildProbeProcessArgs,
  buildResolveRuntimeArgs,
  buildSignalArgs,
  buildStartServerArgs,
} from '../src/main/wsl/args.js';
import {
  LineBuffer,
  decodeWslOutput,
  parseDistroList,
  parsePidMarker,
  parseProcessProbe,
  stripAnsi,
} from '../src/main/wsl/output.js';
import { parseDshVersion } from '../src/main/core/versions.js';

describe('start command construction', () => {
  const base = {
    distro: 'Ubuntu',
    dshPath: '/usr/local/bin/dsh',
    port: 3080,
    workspace: '~',
    isolationRoot: '-',
    nodePath: null,
  };

  it('uses an argument array with no shell interpolation of values', () => {
    const argv = buildStartServerArgs(base);
    expect(argv).toEqual([
      '-d',
      'Ubuntu',
      '--exec',
      '/bin/bash',
      '-c',
      START_WRAPPER_SCRIPT,
      '/usr/local/bin/dsh',
      '127.0.0.1',
      '3080',
      '-',
      '-',
      '~',
    ]);
    // The working directory is entered by the shell, not by `wsl.exe --cd`.
    expect(argv).not.toContain('--cd');
    // Per-launch values never appear inside the script text.
    expect(START_WRAPPER_SCRIPT).not.toContain('3080');
    expect(START_WRAPPER_SCRIPT).not.toContain('Ubuntu');
    expect(START_WRAPPER_SCRIPT).not.toContain('/usr/local/bin/dsh');
  });

  it('binds loopback only and always disables the server-side browser handoff', () => {
    const argv = buildStartServerArgs(base);
    expect(argv).toContain('127.0.0.1');
    expect(START_WRAPPER_SCRIPT).toContain('--no-open');
    expect(() => buildStartServerArgs({ ...base, host: '0.0.0.0' })).toThrow(ArgumentError);
  });

  it('rejects an injectable distribution name', () => {
    for (const distro of ['Ubuntu; rm -rf /', 'Ubuntu\n--help', '-Ubuntu', '']) {
      expect(() => buildStartServerArgs({ ...base, distro })).toThrow(ArgumentError);
    }
  });

  it('rejects invalid ports', () => {
    for (const port of [0, 80, 1023, 65536, 3.5, Number.NaN]) {
      expect(() => buildStartServerArgs({ ...base, port })).toThrow(ArgumentError);
    }
  });

  it('rejects unsafe workspace and executable paths', () => {
    for (const workspace of ['C:\\Users\\me', '/home/me\nrm -rf /', 'relative/path', '']) {
      expect(() => buildStartServerArgs({ ...base, workspace })).toThrow(ArgumentError);
    }
    for (const dshPath of ['dsh', '/usr/bin/../bin/dsh', '/usr/bin/dsh\n']) {
      expect(() => buildStartServerArgs({ ...base, dshPath })).toThrow(ArgumentError);
    }
  });

  it('keeps diagnostic helpers read-only', () => {
    expect(buildListDistrosArgs()).toEqual(['-l', '-q']);
    expect(buildResolveRuntimeArgs('Ubuntu', null)).toEqual([
      '-d',
      'Ubuntu',
      '--exec',
      '/bin/sh',
      '-c',
      RESOLVE_RUNTIME_SCRIPT,
      SCRIPT_ARGV0,
      '-',
      '-',
    ]);
    expect(RESOLVE_RUNTIME_SCRIPT).not.toMatch(/\b(apt|npm i|pnpm|curl|wget)\b/);
    expect(PREPARE_ISOLATION_SCRIPT).not.toMatch(/\b(apt|npm|pnpm|curl|wget|rm|mv)\b/);
    expect(buildDshPathCheckArgs('Ubuntu', '/tmp/dsh')).toContain('/bin/test');
    expect(buildProbeProcessArgs('Ubuntu', 42)).toContain(PROBE_PROCESS_SCRIPT);
    expect(buildProbeProcessArgs('Ubuntu', 42).at(-1)).toBe('42');
    const signalIdentity = { startTime: '918273', port: 3080 };
    expect(buildSignalArgs('Ubuntu', 42, 'TERM', signalIdentity).at(-1)).toBe('42');
    expect(buildSignalArgs('Ubuntu', 42, 'TERM', signalIdentity).join(' ')).toContain('kill -s TERM');
    expect(buildSignalArgs('Ubuntu', 42, 'TERM', signalIdentity).join(' ')).toContain('start="$1"');
    // Only signals for a single validated PID; never a group or a distro-wide stop.
    const all = [...buildSignalArgs('Ubuntu', 42, 'KILL', signalIdentity), ...buildStartServerArgs(base)].join(' ');
    expect(all).not.toMatch(/--shutdown|taskkill|pkill|killall|kill -\d/);
  });
});

describe('wsl output decoding', () => {
  it('decodes UTF-16LE output from wsl.exe', () => {
    const text = 'Ubuntu\r\nDebian\r\n';
    const buffer = Buffer.from(text, 'utf16le');
    expect(decodeWslOutput(buffer)).toBe(text);
  });

  it('decodes UTF-8 output unchanged', () => {
    expect(decodeWslOutput(Buffer.from('Ubuntu\n', 'utf8'))).toBe('Ubuntu\n');
  });

  it('parses distribution lists tolerant of markers and noise', () => {
    expect(parseDistroList('Ubuntu\r\n* docker-desktop\r\n\r\nDebian\r\n')).toEqual([
      'Ubuntu',
      'docker-desktop',
      'Debian',
    ]);
    expect(parseDistroList('\uFEFFUbuntu\r\n')).toEqual(['Ubuntu']);
  });

  it('parses the pid announcement', () => {
    expect(parsePidMarker('__dsh_web_shell_pid__ 1234')).toBe(1234);
    expect(parsePidMarker('dsh web: http://127.0.0.1:3080/?token=x')).toBeNull();
  });

  it('parses /proc probe output', () => {
    const probe = parseProcessProbe(
      'starttime=918273\ncmdline=/usr/bin/node /usr/local/bin/dsh web --host 127.0.0.1 --port 3080 --no-open \n',
    );
    expect(probe).not.toBeNull();
    expect(probe?.startTime).toBe('918273');
    expect(probe?.argv).toContain('--port');
    expect(parseProcessProbe('garbage')).toBeNull();
  });

  it('strips ANSI escapes', () => {
    expect(stripAnsi('\u001B[32mdsh web:\u001B[0m ok')).toBe('dsh web: ok');
  });

  it('reassembles split lines without losing data', () => {
    const buffer = new LineBuffer();
    expect(buffer.push('dsh web: http://127.0.0.1:30')).toEqual([]);
    expect(buffer.push('80/?token=abc\r\nnext')).toEqual(['dsh web: http://127.0.0.1:3080/?token=abc']);
    expect(buffer.flush()).toEqual(['next']);
  });
});

describe('installed version probe', () => {
  it('keeps the direct exec form when no runtime Node.js was resolved', () => {
    expect(buildDshVersionArgs('Ubuntu', '/usr/local/bin/dsh')).toEqual([
      '-d',
      'Ubuntu',
      '--exec',
      '/usr/local/bin/dsh',
      '--version',
    ]);
  });

  it('runs the probe through a script with the resolved Node.js directory', () => {
    const argv = buildDshVersionArgs('Ubuntu', '/home/u/.local/share/wsl-web-shell/runtime/bin/dsh', '/home/u/.local/bin/node');
    expect(argv).toEqual([
      '-d',
      'Ubuntu',
      '--exec',
      '/bin/sh',
      '-c',
      VERSION_PROBE_SCRIPT,
      '/home/u/.local/share/wsl-web-shell/runtime/bin/dsh',
      '/home/u/.local/bin/node',
    ]);
    expect(VERSION_PROBE_SCRIPT).toContain('dirname "$node"');
  });

  it('rejects an unsafe runtime binary passed to the probe', () => {
    expect(() => buildDshVersionArgs('Ubuntu', '/usr/local/bin/dsh', 'node')).toThrow(ArgumentError);
    expect(() => buildDshVersionArgs('Ubuntu', '/usr/local/bin/dsh', '/home/u/../bin/node')).toThrow(ArgumentError);
  });

  // Reproduces the acceptance failure: an npm-installed `dsh` is a
  // `#!/usr/bin/env node` shim, so `--exec dsh --version` fails with exit 127
  // when Node.js only exists in a directory that is not on the default PATH.
  it.skipIf(process.platform === 'win32')('resolves node for a shim without a login PATH', async () => {
    const { mkdtemp, writeFile, chmod, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { spawnSync } = await import('node:child_process');

    const root = await mkdtemp(join(tmpdir(), 'wss-version-'));
    try {
      const nodeBin = join(root, 'bin');
      await chmod(root, 0o755).catch(() => undefined);
      await (await import('node:fs/promises')).mkdir(nodeBin, { recursive: true });
      // A real Node.js in a directory that is deliberately not on PATH.
      await (await import('node:fs/promises')).symlink(process.execPath, join(nodeBin, 'node'));
      const dsh = join(root, 'dsh');
      await writeFile(dsh, '#!/usr/bin/env node\nprocess.stdout.write("0.2.1-rc.5\\n");\n', 'utf8');
      await chmod(dsh, 0o755);

      // GNU env localizes its diagnostic and may use typographic quotes under
      // a non-C locale. Pin the fixture's own locale so this assertion checks
      // the missing-node shebang failure, not the host's locale catalog.
      const env = { ...process.env, PATH: '/usr/bin:/bin', LC_ALL: 'C' };
      const broken = spawnSync('/bin/sh', ['-c', 'exec "$0" --version', dsh], { env, encoding: 'utf8' });
      expect(broken.status).toBe(127);
      expect(`${broken.stderr}`).toContain("env: 'node': No such file or directory");

      const fixed = spawnSync('/bin/sh', ['-c', VERSION_PROBE_SCRIPT, dsh, join(nodeBin, 'node')], { env, encoding: 'utf8' });
      expect(fixed.status).toBe(0);
      expect(parseDshVersion(fixed.stdout)).toBe('0.2.1-rc.5');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('distribution keepalive', () => {
  it('builds a keepalive session that is only a marked sleep, never a backend', () => {
    expect(buildKeepaliveArgs('Ubuntu')).toEqual([
      '-d',
      'Ubuntu',
      '--exec',
      '/bin/sh',
      '-c',
      `export DSH_WSL_KEEPALIVE=1; printf "%s %s\\n" "${KEEPALIVE_PID_MARKER}" "$$"; exec sleep ${KEEPALIVE_SLEEP_SECONDS}`,
    ]);
    const find = buildFindKeepaliveArgs('Ubuntu', '/usr/bin/node');
    expect(find).toContain(FIND_KEEPALIVE_SCRIPT);
    expect(find.at(-1)).toBe(String(KEEPALIVE_SLEEP_SECONDS));
    const probe = buildKeepaliveProbeArgs('Ubuntu', '/usr/bin/node', 5151);
    expect(probe.slice(0, -2)).toEqual(find.slice(0, -1));
    expect(probe.at(-1)).toBe('5151');
  });

  it('rejects an unusable runtime path or PID for keepalive probes', () => {
    expect(() => buildFindKeepaliveArgs('Ubuntu', 'node')).toThrow(ArgumentError);
    expect(() => buildKeepaliveProbeArgs('Ubuntu', 'node', 5151)).toThrow(ArgumentError);
    expect(() => buildKeepaliveProbeArgs('Ubuntu', '/usr/bin/node', 0)).toThrow(ArgumentError);
  });

  // The finder reads /proc, so it can only be exercised on a Linux host.
  const itLinux = it.skipIf(process.platform !== 'linux');

  itLinux('finds only the marked keepalive and ignores unmarked or unrelated sleeps', async () => {
    const { spawn, spawnSync } = await import('node:child_process');
    const marker = spawn('sleep', [String(KEEPALIVE_SLEEP_SECONDS)], {
      stdio: 'ignore',
      env: { ...process.env, DSH_WSL_KEEPALIVE: '1' },
    });
    const unmarked = spawn('sleep', [String(KEEPALIVE_SLEEP_SECONDS)], { stdio: 'ignore' });
    const decoy = spawn('sleep', ['123'], { stdio: 'ignore' });
    try {
      const found = spawnSync(
        process.execPath,
        ['-e', FIND_KEEPALIVE_SCRIPT, String(KEEPALIVE_SLEEP_SECONDS)],
        { encoding: 'utf8' },
      );
      expect(found.status).toBe(0);
      expect(Number(found.stdout.trim())).toBe(marker.pid);

      const expectedWrong = spawnSync(
        process.execPath,
        ['-e', FIND_KEEPALIVE_SCRIPT, String(KEEPALIVE_SLEEP_SECONDS), String(unmarked.pid)],
        { encoding: 'utf8' },
      );
      expect(expectedWrong.status).toBe(3);

      // A different sleep duration must never be mistaken for the keepalive.
      const wrong = spawnSync(process.execPath, ['-e', FIND_KEEPALIVE_SCRIPT, '999'], { encoding: 'utf8' });
      expect(wrong.status).toBe(3);
    } finally {
      marker.kill();
      unmarked.kill();
      decoy.kill();
    }
  });
});
