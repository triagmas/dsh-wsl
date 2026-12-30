/** Decoding and parsing helpers for `wsl.exe` and backend output. */
import { PID_MARKER } from './args.js';
import { redactSecretsTracked } from '../backend/urls.js';

/**
 * `wsl.exe` writes UTF-16LE. Detect it by looking for the NUL pattern that
 * UTF-16 ASCII produces, then decode accordingly.
 */
export function decodeWslOutput(buffer: Buffer): string {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2).toString('utf16le');
  }
  let nulCount = 0;
  for (const byte of buffer) if (byte === 0) nulCount += 1;
  const text = nulCount * 4 >= buffer.length ? buffer.toString('utf16le') : buffer.toString('utf8');
  return text.replace(/^\uFEFF/, '');
}

/** Installed distribution names, tolerant of the `*` default marker. */
export function parseDistroList(text: string): string[] {
  const names: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.replace(/\0/g, '').trim();
    if (line === '') continue;
    if (line.startsWith('*')) line = line.slice(1).trim();
    if (line === '' || /^NAME$/i.test(line)) continue;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(line)) continue;
    if (!names.includes(line)) names.push(line);
  }
  return names;
}

export interface RuntimeProbe {
  /** Absolute path of the `dsh` executable, or null when none was found. */
  dshPath: string | null;
  /** Absolute path of the node binary used by the launcher PATH. */
  nodePath: string | null;
  /** Canonical (symlink-resolved) isolated data root, null when isolation is off. */
  rootPath: string | null;
  /** Where the executable was found (issue #17). */
  source: 'login-shell' | 'path' | 'fallback' | 'custom' | null;
  /** True when an older private `<root>/runtime/bin/dsh` still exists. */
  legacyRuntimePresent: boolean;
}

function asAbsolutePath(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed.startsWith('/') || trimmed.length > 4096) return null;
  if (/[\0\r\n]/.test(trimmed) || trimmed.split('/').includes('..')) return null;
  return trimmed;
}

/** Parse the `dsh=`/`node=` lines printed by the read-only runtime probe. */
export function parseRuntimeProbe(text: string): RuntimeProbe {
  const probe: RuntimeProbe = {
    dshPath: null,
    nodePath: null,
    rootPath: null,
    source: null,
    legacyRuntimePresent: false,
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\0/g, '').trim();
    if (line.startsWith('dsh=')) probe.dshPath = asAbsolutePath(line.slice(4));
    else if (line.startsWith('node=')) probe.nodePath = asAbsolutePath(line.slice(5));
    else if (line.startsWith('root=')) probe.rootPath = asAbsolutePath(line.slice(5));
    else if (line.startsWith('legacy=')) probe.legacyRuntimePresent = line.slice(7).trim() === 'yes';
    else if (line.startsWith('source=')) {
      const value = line.slice(7).trim();
      probe.source =
        value === 'login-shell' || value === 'path' || value === 'fallback' || value === 'custom'
          ? value
          : null;
    }
  }
  return probe;
}

/** PID announcement printed by the start wrapper, if already observed. */
export function parsePidMarker(text: string): number | null {
  const pattern = new RegExp(`${PID_MARKER}\\s+(\\d+)`);
  const match = pattern.exec(text);
  if (match === null) return null;
  const pid = Number.parseInt(match[1] ?? '', 10);
  return Number.isInteger(pid) && pid > 1 ? pid : null;
}

export interface ProcessProbe {
  startTime: string;
  /** `/proc/<pid>/stat` field 3, when the probe reported it. */
  state?: string;
  argv: string[];
  cmdline: string;
}

/**
 * Result of a process probe, with the three states kept explicit.
 *
 * `gone` is proof that `/proc/<pid>` disappeared (or the process is a zombie);
 * `unknown` is a timeout, unreadable procfs, an unrecognised report or any other
 * nonzero exit and must never be treated as gone.
 */
export type ProcessProbeOutcome =
  | { status: 'present'; probe: ProcessProbe }
  | { status: 'gone' }
  | { status: 'unknown'; reason: string };

/** Result of a guarded signal delivery. */
export type SignalOutcome =
  | { status: 'delivered' }
  | { status: 'gone' }
  | { status: 'mismatch' }
  | { status: 'error'; message: string };

/** Parse the output of `PROBE_PROCESS_SCRIPT`. */
export function parseProcessProbe(text: string): ProcessProbe | null {
  const startMatch = /starttime=(\d+)/.exec(text);
  const cmdMatch = /cmdline=([\s\S]*?)\s*$/m.exec(text);
  if (startMatch === null || cmdMatch === null) return null;
  const stateMatch = /^state=([A-Za-z?])$/m.exec(text);
  const cmdline = (cmdMatch[1] ?? '').trim();
  return {
    startTime: startMatch[1] ?? '',
    ...(stateMatch === null ? {} : { state: stateMatch[1] ?? undefined }),
    cmdline,
    argv: cmdline.split(' ').filter(Boolean),
  };
}

/** Strip ANSI escapes so captured backend output stays readable and matchable. */
export function stripAnsi(text: string): string {
  return text.replace(/\u001B\[[0-9;?]*[A-Za-z]/g, '');
}

/**
 * Incremental newline splitter with bounded per-line memory.
 *
 * A single line is kept only up to `maxLength` characters (the beginning is
 * preserved, matching the old slice behaviour for multiline output); the rest
 * is counted and reported as `[truncated N chars]` when the line ends or is
 * flushed. Chunks are never concatenated with the full pending line, so huge
 * streamed lines cannot grow memory without bound.
 */
export class LineBuffer {
  private pending = '';
  private dropped = 0;
  private skipLeadingLF = false;

  constructor(private readonly maxLength = 8192) {}

  private appendSlice(source: string, start: number, end: number): void {
    const length = end - start;
    if (length <= 0) return;
    const room = Math.max(0, this.maxLength - this.pending.length);
    if (room > 0) {
      const take = Math.min(room, length);
      this.pending += source.slice(start, start + take);
      this.dropped += length - take;
    } else {
      this.dropped += length;
    }
  }

  private emitPending(): string {
    const suffix = this.dropped > 0 ? ` [truncated ${this.dropped} chars]` : '';
    const line = `${this.pending}${suffix}`;
    this.pending = '';
    this.dropped = 0;
    return line;
  }

  push(chunk: string): string[] {
    const lines: string[] = [];
    if (chunk.length === 0) return lines;
    let input = chunk;
    if (this.skipLeadingLF) {
      if (input.startsWith('\n')) input = input.slice(1);
      this.skipLeadingLF = false;
      if (input.length === 0) return lines;
    }
    const endedWithCR = input.endsWith('\r');
    const breaks = /\r\n|\r|\n/g;
    let start = 0;
    for (;;) {
      breaks.lastIndex = start;
      const match = breaks.exec(input);
      const end = match === null ? input.length : match.index;
      this.appendSlice(input, start, end);
      if (match === null) break;
      lines.push(this.emitPending());
      start = breaks.lastIndex;
      if (start === input.length) break;
    }
    this.skipLeadingLF = endedWithCR;
    return lines;
  }

  flush(): string[] {
    if (this.pending === '' && this.dropped === 0) return [];
    return [this.emitPending()];
  }
}

/** Bounded tail of a byte stream, keeping the newest bytes. */
export class BoundedByteBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  private dropped = 0;

  constructor(private readonly maxBytes: number) {}

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    if (chunk.length >= this.maxBytes) {
      this.dropped += this.size + chunk.length - this.maxBytes;
      const tail = chunk.subarray(chunk.length - this.maxBytes);
      this.chunks = [Buffer.from(tail)];
      this.size = tail.length;
      return;
    }
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size > this.maxBytes && this.chunks.length > 0) {
      const first = this.chunks[0] as Buffer;
      const excess = this.size - this.maxBytes;
      if (first.length <= excess) {
        this.chunks.shift();
        this.size -= first.length;
        this.dropped += first.length;
      } else {
        this.chunks[0] = Buffer.from(first.subarray(excess));
        this.size -= excess;
        this.dropped += excess;
      }
    }
  }

  get droppedBytes(): number {
    return this.dropped;
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.chunks, this.size);
  }
}

/**
 * Bounded character tail with an explicit truncation marker.
 *
 * Redaction runs before the tail is shortened, so dropping the oldest
 * characters can never remove the identifying `Bearer ` / `key=` / `?token=`
 * prefix while keeping the secret value. A token split across chunks is
 * tracked: once its prefix is redacted at a chunk boundary, continuation
 * characters in later chunks are dropped instead of leaking the suffix.
 */
export class BoundedTextTail {
  private static readonly PROCESS_SLICE = 16 * 1024;
  private text = '';
  private dropped = 0;
  private continuation: RegExp | null = null;

  constructor(
    private readonly maxLength = 4000,
    private readonly label = 'stderr',
  ) {}

  push(chunk: string): void {
    if (chunk.length === 0) return;
    for (let offset = 0; offset < chunk.length; offset += BoundedTextTail.PROCESS_SLICE) {
      let slice = chunk.slice(offset, offset + BoundedTextTail.PROCESS_SLICE);
      if (this.continuation !== null) {
        let start = 0;
        while (start < slice.length && this.continuation.test(slice[start] as string)) start += 1;
        if (start > 0) this.dropped += start;
        slice = slice.slice(start);
        if (slice.length === 0) continue;
        this.continuation = null;
      }
      const tracked = redactSecretsTracked(`${this.text}${slice}`);
      this.text = tracked.text;
      this.continuation = tracked.tailContinuation;
      if (this.text.length > this.maxLength) {
        const excess = this.text.length - this.maxLength;
        this.dropped += excess;
        this.text = this.text.slice(-this.maxLength);
      }
    }
  }

  get droppedChars(): number {
    return this.dropped;
  }

  toString(): string {
    const body = stripAnsi(this.text);
    return this.dropped > 0 ? `[${this.label} truncated ${this.dropped} chars]\n${body}` : body;
  }
}
