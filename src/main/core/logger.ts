/** Minimal file logger with mandatory secret redaction and bounded output. */
import {
  appendFileSync,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { redactSecrets } from '../backend/urls.js';

export type LogLevel = 'info' | 'warn' | 'error' | 'debug';

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  debug(message: string): void;
  path(): string;
  tail(maxLines: number): string;
}

export const MAX_LOG_BYTES = 2 * 1024 * 1024;
const MAX_LOG_MESSAGE_CHARS = 4096;
const MAX_TAIL_READ_BYTES = 512 * 1024;
const KEEP_ON_TRIM_BYTES = 1024 * 1024;
const EARLIER_LOG_MARKER = '[earlier log truncated]\n';

/** Bound one log message while keeping the beginning and a clear marker. */
function capLogMessage(redacted: string): string {
  if (redacted.length <= MAX_LOG_MESSAGE_CHARS) return redacted;
  const prefixLength = MAX_LOG_MESSAGE_CHARS - 64;
  const omitted = redacted.length - prefixLength;
  return `${redacted.slice(0, prefixLength)} [truncated ${omitted} chars]`;
}

function readTailText(filePath: string, maxBytes: number): { text: string; truncated: boolean } {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, 'r');
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const count = readSync(fd, buffer, read, length - read, start + read);
      if (count <= 0) break;
      read += count;
    }
    return { text: buffer.subarray(0, read).toString('utf8'), truncated: start > 0 };
  } catch {
    return { text: '', truncated: false };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors; the read already completed or failed.
      }
    }
  }
}

export function createLogger(filePath: string, options: { console?: boolean; level?: LogLevel } = {}): Logger {
  const verbose = options.level === 'debug';
  const write = (level: LogLevel, message: string): void => {
    if (level === 'debug' && !verbose) return;
    const safe = capLogMessage(redactSecrets(message));
    const line = `${new Date().toISOString()} ${level.toUpperCase()} ${safe}\n`;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    try {
      mkdirSync(dirname(filePath), { recursive: true });
      let existingBytes = 0;
      try {
        existingBytes = statSync(filePath).size;
      } catch {
        // File does not exist yet.
      }
      if (existingBytes === 0 || existingBytes + lineBytes <= MAX_LOG_BYTES) {
        appendFileSync(filePath, line, 'utf8');
      } else {
        // Trim the oldest bytes at a line boundary, keep recent history and
        // append the new line in one write, staying strictly under the cap.
        const keepBudget = Math.max(
          0,
          Math.min(
            KEEP_ON_TRIM_BYTES,
            MAX_LOG_BYTES - lineBytes - Buffer.byteLength(EARLIER_LOG_MARKER, 'utf8') - 2,
          ),
        );
        const tail = readTailText(filePath, keepBudget);
        let body = tail.text;
        if (tail.truncated) {
          const newline = body.indexOf('\n');
          body = newline >= 0 ? body.slice(newline + 1) : '';
        }
        writeFileSync(filePath, `${EARLIER_LOG_MARKER}${body}${line}`, 'utf8');
      }
    } catch {
      // Logging must never break the supervisor.
    }
    if (options.console !== false) process.stdout.write(line);
  };
  return {
    info: (message) => write('info', message),
    warn: (message) => write('warn', message),
    error: (message) => write('error', message),
    debug: (message) => write('debug', message),
    path: () => filePath,
    tail: (maxLines) => {
      const tail = readTailText(filePath, MAX_TAIL_READ_BYTES);
      if (tail.text === '') return '';
      // A suffix read can begin in the middle of a line (for example inside a
      // legacy raw token). Fail closed on that fragment, then redact what is
      // left: lines written by this logger are already redacted, but an
      // externally appended or pre-existing raw line must not surface either.
      let text = tail.text;
      if (tail.truncated) {
        const newline = text.indexOf('\n');
        text = newline >= 0 ? text.slice(newline + 1) : '';
      }
      if (text === '') return '';
      return redactSecrets(text).split('\n').slice(-Math.max(1, maxLines)).join('\n');
    },
  };
}

export function createNullLogger(): Logger {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
    path: () => '',
    tail: () => '',
  };
}
