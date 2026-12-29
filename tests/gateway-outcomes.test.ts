/**
 * R1 / P1-3: the gateway maps `wsl.exe` exit codes to explicit probe and
 * signal outcomes. Only exit code 44 is proof that a process is gone; every
 * other nonzero result, a malformed report or a spawn failure is unknown/error
 * and must never be read as absence.
 */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createWslGateway } from '../src/main/wsl/gateway.js';
import type { Logger } from '../src/main/core/logger.js';
import type { ProcessProbeOutcome, SignalOutcome } from '../src/main/wsl/output.js';

class ResultChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 4242;

  constructor(private readonly result: { code: number | null; stdout?: string; stderr?: string }) {
    super();
    queueMicrotask(() => {
      if (this.result.stdout !== undefined) this.stdout.write(this.result.stdout);
      if (this.result.stderr !== undefined) this.stderr.write(this.result.stderr);
      this.emit('close', this.result.code);
    });
  }

  kill(): boolean {
    return true;
  }

  unref(): void {}
}

function logger(): Logger {
  const noop = (): void => undefined;
  return { info: noop, warn: noop, error: noop, debug: noop } as unknown as Logger;
}

function gatewayWith(code: number | null, stdout = '') {
  return createWslGateway({
    log: logger(),
    spawnImpl: (() => new ResultChild({ code, stdout })) as never,
  });
}

describe('gateway process probe outcomes', () => {
  it('maps exit code 44 to gone and a valid report to present', async () => {
    const gone = await gatewayWith(44).probeProcess('Ubuntu', 4242);
    expect(gone).toEqual({ status: 'gone' });

    const present = await gatewayWith(
      0,
      'starttime=918273\nstate=S\ncmdline=/usr/bin/node /usr/local/bin/dsh web --host 127.0.0.1 --port 3080 --no-open \n',
    ).probeProcess('Ubuntu', 4242);
    expect(present.status).toBe('present');
    if (present.status === 'present') {
      expect(present.probe.startTime).toBe('918273');
      expect(present.probe.state).toBe('S');
    }
  });

  it('maps every other nonzero code to unknown, never gone', async () => {
    for (const code of [10, 11, 12, 13, 1, 2]) {
      const outcome: ProcessProbeOutcome = await gatewayWith(code).probeProcess('Ubuntu', 4242);
      expect(outcome.status, `code ${code}`).toBe('unknown');
    }
  });

  it('maps malformed output and a spawn failure to unknown', async () => {
    expect((await gatewayWith(0, 'garbage').probeProcess('Ubuntu', 4242)).status).toBe('unknown');
    const failing = createWslGateway({
      log: logger(),
      spawnImpl: (() => {
        throw new Error('spawn failed');
      }) as never,
    });
    expect((await failing.probeProcess('Ubuntu', 4242)).status).toBe('unknown');
  });
});

describe('gateway signal outcomes', () => {
  const identity = { startTime: '918273', port: 3080 };

  it('maps each guarded signal exit code to its outcome', async () => {
    const cases: { code: number; status: SignalOutcome['status'] }[] = [
      { code: 0, status: 'delivered' },
      { code: 44, status: 'gone' },
      { code: 45, status: 'mismatch' },
      { code: 46, status: 'mismatch' },
      { code: 47, status: 'error' },
      { code: 1, status: 'error' },
    ];
    for (const testCase of cases) {
      const outcome: SignalOutcome = await gatewayWith(testCase.code).signal('Ubuntu', 4242, 'TERM', identity);
      expect(outcome.status, `code ${testCase.code}`).toBe(testCase.status);
    }
  });

  it('maps a spawn failure to an error outcome', async () => {
    const failing = createWslGateway({
      log: logger(),
      spawnImpl: (() => {
        throw new Error('spawn failed');
      }) as never,
    });
    const outcome = await failing.signal('Ubuntu', 4242, 'TERM', identity);
    expect(outcome.status).toBe('error');
  });
});
