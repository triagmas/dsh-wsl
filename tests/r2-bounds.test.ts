/**
 * R2 / P2-4: bounded memory, bounded logs and redaction of known secret shapes.
 *
 * All fixtures are synthetic strings inside disposable temp directories or
 * in-process fake streams. No real keys, DSH backend or WSL distribution is
 * touched.
 */
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { createLogger, type Logger } from '../src/main/core/logger.js';
import { createWslGateway } from '../src/main/wsl/gateway.js';
import { LineBuffer } from '../src/main/wsl/output.js';
import { redactSecrets, containsSecret } from '../src/main/backend/urls.js';

const MAX_LOG_BYTES = 2 * 1024 * 1024;
const MAX_CAPTURE_BYTES = 600 * 1024;

class ControlledChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 4242;

  kill(): boolean {
    return true;
  }

  stop(): void {
    this.emit('close', 0, null);
  }

  unref(): void {}
}

function captureLogger(): { log: Logger; entries: string[] } {
  const entries: string[] = [];
  const record = (level: string) => (message: string) => entries.push(`${level} ${message}`);
  return {
    entries,
    log: {
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
      debug: record('debug'),
      path: () => '',
      tail: () => '',
    },
  };
}

const request = {
  distro: 'Ubuntu',
  dshPath: '/usr/local/bin/dsh',
  port: 3080,
  workspace: '~',
  host: '127.0.0.1',
  isolationRoot: '-',
  nodePath: '/usr/bin/node',
} as const;

describe('R2 bounded diagnostics log', () => {
  it('caps a single huge diagnostic line and marks the truncation', () => {
    const root = mkdtempSync(join(tmpdir(), 'wss-r2-log-'));
    try {
      const { log } = captureLogger();
      const filePath = join(root, 'logs', 'app.log');
      const logger = createLogger(filePath, { console: false, level: 'debug' });
      const huge = `prefix-${'Z'.repeat(200_000)}-suffix`;
      logger.info(huge);
      const content = readFileSync(filePath, 'utf8');
      const line = content.split('\n')[0] ?? '';
      expect(content.length).toBeLessThan(10_000);
      expect(line.length).toBeLessThan(5_000);
      expect(line).toContain('[truncated');
      expect(line).toContain('prefix-');
      expect(logger.tail(1).length).toBeLessThan(5_000);
      expect(log).toBeTruthy();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('redacts startup tokens, bearer auth and known provider secret shapes from file, tail and console', () => {
    const root = mkdtempSync(join(tmpdir(), 'wss-r2-log-'));
    try {
      const token = 'synthetic-token-0123456789abcdef';
      const bearer = 'synthetic-bearer-0123456789abcdef';
      const provider = 'sk-proj-synthetic0123456789abcdef';
      const filePath = join(root, 'app.log');
      const logger = createLogger(filePath, { console: true });
      const written: string[] = [];
      const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
        written.push(String(chunk));
        return true;
      }) as typeof process.stdout.write);
      try {
        logger.info(`startup url http://127.0.0.1:3080/?token=${token}`);
        logger.warn(`Authorization: Bearer ${bearer}`);
        logger.error(`provider failed with ${provider} for request`);
        logger.info(`DEEPSEEK_API_KEY=${provider}`);
        logger.info(`{"apiKey":"${provider}","token":"${token}"}`);
      } finally {
        spy.mockRestore();
      }

      const content = readFileSync(filePath, 'utf8');
      const tail = logger.tail(20);
      for (const output of [content, tail, written.join('')]) {
        expect(output).not.toContain(token);
        expect(output).not.toContain(bearer);
        expect(output).not.toContain(provider);
        expect(output).toContain('[redacted]');
      }
      expect(containsSecret(redactSecrets(content))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('bounds the log file, keeps the newest diagnostics and marks dropped history', () => {
    const root = mkdtempSync(join(tmpdir(), 'wss-r2-log-'));
    try {
      const filePath = join(root, 'app.log');
      const logger = createLogger(filePath, { console: false });
      logger.info('first-entry');
      // Each accepted line is bounded, so enough lines are needed to cross 2 MiB.
      for (let i = 0; i < 900; i += 1) {
        logger.info(`entry-${i}-${'x'.repeat(3000)}`);
      }
      logger.info('last-entry');
      const size = statSync(filePath).size;
      const content = readFileSync(filePath, 'utf8');
      const tail = logger.tail(5);
      expect(size).toBeLessThanOrEqual(MAX_LOG_BYTES);
      expect(content).toContain('[earlier log truncated]');
      expect(content).toContain('last-entry');
      expect(content).not.toContain('first-entry');
      expect(tail).toContain('last-entry');
      expect(tail).not.toContain('first-entry');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('tail reads a bounded amount even when an external writer grew the file', () => {
    const root = mkdtempSync(join(tmpdir(), 'wss-r2-log-'));
    try {
      const filePath = join(root, 'app.log');
      writeFileSync(filePath, `${'a'.repeat(3 * 1024 * 1024)}\nlatest-line\n`);
      const logger = createLogger(filePath, { console: false });
      const tail = logger.tail(3);
      expect(tail).toContain('latest-line');
      expect(tail.length).toBeLessThanOrEqual(600 * 1024);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('R2 bounded output buffers', () => {
  it('truncates one huge streamed line with an explicit marker instead of growing forever', () => {
    const buffer = new LineBuffer();
    const line = `${'A'.repeat(5 * 1024 * 1024)}\n`;
    const lines = buffer.push(line);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.length).toBeLessThan(9_000);
    expect(lines[0]).toContain('[truncated');
    expect(lines[0]?.startsWith('AAAA')).toBe(true);
    expect(buffer.push('normal line\n')).toEqual(['normal line']);
  });

  it('bounds a single partial line until flush and still emits a truncation marker', () => {
    const buffer = new LineBuffer();
    const lines = buffer.push('B'.repeat(2 * 1024 * 1024));
    expect(lines).toEqual([]);
    const flushed = buffer.flush();
    expect(flushed).toHaveLength(1);
    expect(flushed[0]?.length).toBeLessThan(9_000);
    expect(flushed[0]).toContain('[truncated');
  });

  it('bounds backend stdout lines, collected lines, stderr tail and logs a controlled overflow', async () => {
    const child = new ControlledChild();
    const { log, entries } = captureLogger();
    const gateway = createWslGateway({ log, spawnImpl: (() => child) as never });
    const handle = gateway.startServer({ ...request });
    const lineText = (index: number): string => `line-${index}-${'c'.repeat(30)}`;

    child.stdout.write(`__dsh_web_shell_pid__ 4242\n${lineText(0)}\n`);
    for (let i = 1; i < 2500; i += 1) child.stdout.write(`${lineText(i)}\n`);
    child.stdout.write(`${'H'.repeat(3 * 1024 * 1024)}\n`);
    child.stderr.write(`${'E'.repeat(3 * 1024 * 1024)}\n`);
    child.stop();

    expect(await handle.pid).toBe(4242);
    const exit = await handle.exited;
    expect(exit.code).toBe(0);

    const lines = handle.lines();
    const totalChars = lines.reduce((sum, line) => sum + line.length, 0);
    expect(lines.length).toBeLessThanOrEqual(2001);
    expect(totalChars).toBeLessThanOrEqual(MAX_CAPTURE_BYTES + 10_000);
    expect(lines.join('\n')).toContain('[output truncated');
    expect(lines.some((line) => line.includes('[truncated'))).toBe(true);
    expect(lines.some((line) => line.length > 9_000)).toBe(false);
    const stderrTail = handle.stderrTail();
    expect(stderrTail.length).toBeLessThanOrEqual(5_000);
    expect(stderrTail).toContain('[stderr truncated');
    expect(entries.some((line) => /truncat/i.test(line))).toBe(true);
  });

  it('bounds command output buffers and error detail for a multi-megabyte command result', async () => {
    const child = new ControlledChild();
    const { log, entries } = captureLogger();
    const gateway = createWslGateway({ log, spawnImpl: (() => child) as never });
    queueMicrotask(() => {
      child.stdout.write(`${'O'.repeat(4 * 1024 * 1024)}\n`);
      child.stderr.write(`${'E'.repeat(4 * 1024 * 1024)}\nlast-error-line\n`);
      child.emit('close', 1, null);
    });

    let error: unknown;
    try {
      await gateway.ensureDistro('Ubuntu');
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    const hint = (error as { hint?: string | null }).hint ?? '';
    expect(hint.length).toBeLessThan(1200);
    expect(hint).toContain('last-error-line');
    expect(entries.some((line) => /truncat/i.test(line))).toBe(true);
  });
});
