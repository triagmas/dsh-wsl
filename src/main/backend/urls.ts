/**
 * Startup URL handling for the DeepSeek Harness web backend.
 *
 * Verified upstream contract (`@deepseek-ai/dsh-web-app` 0.2.1-rc.5, README +
 * `lib/index.js`): after the profile tree settles and Connection authentication
 * is available, the process prints one line
 *
 *     dsh web: http://127.0.0.1:<port>/?token=<process-token>
 *
 * The token is a per-process credential. `GET /?token=...` writes a signed,
 * host-only, HttpOnly session cookie and redirects to `./` without the token.
 * Everything here is pure so it can be unit-tested without Electron.
 */
import { LOOPBACK_HOST } from '../../shared/types.js';

export const STARTUP_LINE_PREFIX = 'dsh web: ';

export type StartupUrlError =
  | 'not-a-startup-line'
  | 'malformed-url'
  | 'unsupported-protocol'
  | 'unexpected-host'
  | 'unexpected-port'
  | 'credentials-in-url'
  | 'unexpected-path'
  | 'unexpected-fragment'
  | 'unexpected-query'
  | 'missing-token'
  | 'malformed-token';

export interface StartupUrlExpectation {
  port: number;
  host?: string;
}

export type StartupUrlResult =
  | { ok: true; tokenUrl: string; token: string; origin: string; url: URL }
  | { ok: false; error: StartupUrlError };

/** `http://127.0.0.1:<port>` — the only origin the shell may ever load. */
export function buildOrigin(port: number, host: string = LOOPBACK_HOST): string {
  return `http://${host}:${port}`;
}

/**
 * Parse an exact canonical loopback origin (`http://127.0.0.1:<port>`).
 * Anything else — another scheme/host, credentials, a path/query/hash or a
 * trailing slash — returns null so callers deny by default.
 */
export function parseLoopbackOrigin(candidate: string): URL | null {
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' || url.hostname !== LOOPBACK_HOST) return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.port === '') return null;
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') return null;
  if (url.origin !== candidate) return null;
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return url;
}

/** True only when `candidate` is an HTTP URL on exactly the trusted origin. */
export function isSameLoopbackOrigin(candidate: string, origin: string): boolean {
  const trusted = parseLoopbackOrigin(origin);
  if (trusted === null) return false;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:') return false;
  if (url.username !== '' || url.password !== '') return false;
  return url.origin === trusted.origin;
}

const TOKEN_PATTERN = /^[A-Za-z0-9._~-]{16,512}$/;

/**
 * Parse and validate a single `dsh web:` startup line.
 * Rejects anything that is not the exact loopback origin plus one token query
 * parameter, so a tampered or redirected advertisement can never be loaded.
 */
export function parseStartupLine(
  line: string,
  expectation: StartupUrlExpectation,
): StartupUrlResult {
  const trimmed = line.replace(/\r$/, '');
  if (!trimmed.startsWith(STARTUP_LINE_PREFIX)) return { ok: false, error: 'not-a-startup-line' };

  const rawUrl = trimmed.slice(STARTUP_LINE_PREFIX.length).trim();
  // The prefix also fronts non-URL notices ("opening the default browser").
  if (!rawUrl.includes('://')) return { ok: false, error: 'not-a-startup-line' };

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'malformed-url' };
  }

  if (url.protocol !== 'http:') return { ok: false, error: 'unsupported-protocol' };
  if (url.username !== '' || url.password !== '') return { ok: false, error: 'credentials-in-url' };

  const expectedHost = expectation.host ?? LOOPBACK_HOST;
  if (url.hostname !== expectedHost) return { ok: false, error: 'unexpected-host' };
  if (url.port !== String(expectation.port)) return { ok: false, error: 'unexpected-port' };
  if (url.hash !== '') return { ok: false, error: 'unexpected-fragment' };
  if (url.pathname !== '/' && url.pathname !== '') return { ok: false, error: 'unexpected-path' };

  const entries = [...url.searchParams.entries()];
  if (entries.length !== 1 || entries[0]?.[0] !== 'token') return { ok: false, error: 'unexpected-query' };

  const token = entries[0][1];
  if (token === '') return { ok: false, error: 'missing-token' };
  if (!TOKEN_PATTERN.test(token)) return { ok: false, error: 'malformed-token' };

  return {
    ok: true,
    token,
    tokenUrl: url.toString(),
    origin: buildOrigin(expectation.port, expectedHost),
    url,
  };
}

export const MAX_BOOTSTRAP_REDIRECTS = 3;

export type BootstrapUrlResult =
  | { ok: true; tokenUrl: string; token: string; origin: string; url: URL }
  | { ok: false; error: StartupUrlError };

/** Parse the bare startup token URL (no `dsh web: ` prefix) for exchange. */
export function parseBootstrapTokenUrl(candidate: string): BootstrapUrlResult {
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, error: 'malformed-url' };
  }
  if (parsed.port === '') return { ok: false, error: 'unexpected-port' };
  const result = parseStartupLine(`${STARTUP_LINE_PREFIX}${candidate}`, { port: Number(parsed.port) });
  if (!result.ok) return result;
  return { ok: true, tokenUrl: result.tokenUrl, token: result.token, origin: result.origin, url: result.url };
}

export type BootstrapRedirectReason =
  | 'missing-location'
  | 'invalid-location'
  | 'cross-origin-redirect';

/**
 * Accept only the clean same-origin root redirect described by the upstream
 * contract. Anything else is refused before a second request is made, so a
 * tampered Location can never reach a foreign host/port/scheme or a token URL.
 */
export function resolveBootstrapRedirect(
  location: string | null,
  origin: string,
): { ok: true; url: string } | { ok: false; reason: BootstrapRedirectReason } {
  if (parseLoopbackOrigin(origin) === null) return { ok: false, reason: 'invalid-location' };
  if (location === null || location === '') return { ok: false, reason: 'missing-location' };
  if (location.length > 2048 || /[\u0000-\u0020\u007f]/.test(location)) {
    return { ok: false, reason: 'invalid-location' };
  }
  const cleanRoot = `${origin}/`;
  if (location === cleanRoot || location === '/' || location === './' || location === '.') {
    return { ok: true, url: cleanRoot };
  }
  if (location === origin) return { ok: true, url: cleanRoot };
  return { ok: false, reason: 'cross-origin-redirect' };
}

/**
 * Parse a URL the owner pasted, either bare or as the whole `dsh web:` line.
 *
 * The same validation as the startup line applies: only the fixed loopback
 * origin with exactly one well-formed token is accepted, so a pasted link can
 * never point the app at another host, port or path (issue #58).
 */
export function parseTokenUrl(text: string, expectation: StartupUrlExpectation): StartupUrlResult {
  const trimmed = text.trim();
  // The owner often copies the whole journal line ("Dec 15 07:24:12 host
  // dsh[664]: dsh web: http://..."). Only the part from `dsh web: ` on is ours to
  // parse; everything before it is ignored, and the URL itself is still checked.
  const marker = trimmed.lastIndexOf(STARTUP_LINE_PREFIX);
  const candidate = marker >= 0 ? trimmed.slice(marker) : `${STARTUP_LINE_PREFIX}${trimmed}`;
  if (!candidate.slice(STARTUP_LINE_PREFIX.length).includes('://')) return { ok: false, error: 'not-a-startup-line' };
  return parseStartupLine(candidate, expectation);
}

/** True when `candidate` is exactly the allowed origin root or below it. */
export function isAllowedNavigation(candidate: string, origin: string): boolean {
  let url: URL;
  let allowed: URL;
  try {
    url = new URL(candidate);
    allowed = new URL(origin);
  } catch {
    return false;
  }
  return url.protocol === allowed.protocol && url.host === allowed.host;
}

/** External hand-off policy: only plain HTTPS pages, no credentials, no localhost. */
export function isSafeExternalUrl(candidate: string): boolean {
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username !== '' || url.password !== '') return false;
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('[')) {
    // Literal addresses (loopback, LAN, link-local) are never handed to the OS.
    return false;
  }
  return true;
}

/**
 * Remove token-bearing credentials from any text that may reach a log, a
 * status message, a crash report or the UI.
 */
interface RedactionRule {
  pattern: RegExp;
  replacement: string;
  /** Character that may continue the matched secret into the next chunk. */
  continuation?: RegExp;
}

const REDACTION_RULES: RedactionRule[] = [
  // Query/form token parameters.
  { pattern: /([?&]token=)[^&\s"'<>]+/gi, replacement: '$1[redacted]', continuation: /[^&\s"'<>]/ },
  // Authorization headers and standalone bearer/basic credentials.
  {
    pattern: /(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: '$1[redacted]',
    continuation: /[A-Za-z0-9._~+/=-]/,
  },
  // Known provider/API key shapes.
  { pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b/g, replacement: '[redacted]', continuation: /[A-Za-z0-9_-]/ },
  { pattern: /\bsk_(?:live|test)_[A-Za-z0-9]{16,}\b/g, replacement: '[redacted]', continuation: /[A-Za-z0-9_]/ },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, replacement: '[redacted]', continuation: /[A-Za-z0-9]/ },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replacement: '[redacted]', continuation: /[A-Za-z0-9_]/ },
  { pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replacement: '[redacted]', continuation: /[0-9A-Za-z_-]/ },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replacement: '[redacted]', continuation: /[A-Za-z0-9-]/ },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: '[redacted]', continuation: /[0-9A-Z]/ },
  // Closed JSON/quoted key-value secrets (apiKey, token, secret, password).
  {
    pattern:
      /(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password)["']?\s*[:=]\s*["'])(?!\[redacted\])([^"'\r\n]*)(["'])/gi,
    replacement: '$1[redacted]$3',
  },
  // An unclosed quoted value at a chunk/truncation boundary is ambiguous: fail
  // closed through the end of its line and remember the continuation so a
  // streamed tail drops the remaining secret characters in later chunks.
  {
    pattern:
      /(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password)["']?\s*[:=]\s*["'])(?!\[redacted\])([^"'\r\n]*)(?=\r?\n|$)/gi,
    replacement: '$1[redacted]',
    continuation: /[^"'\r\n]/,
  },
  // Unquoted key-value secrets.
  {
    pattern:
      /(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password)\b\s*[:=]\s*)(?!["']?\[redacted\])([A-Za-z0-9._~+/=-]{8,})/gi,
    replacement: '$1[redacted]',
    continuation: /[A-Za-z0-9._~+/=-]/,
  },
  // Environment assignments such as DEEPSEEK_API_KEY=...
  {
    pattern: /\b([A-Z][A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD)\s*[:=]\s*["']?)(?!\[redacted\])[^\s"',;]{8,}/g,
    replacement: '$1[redacted]',
    continuation: /[^\s"',;]/,
  },
];

export interface TrackedRedaction {
  text: string;
  /**
   * When a redacted token reaches the end of `text`, this matches one
   * continuation character of that token. A streaming caller must drop leading
   * matching characters from the next chunk instead of leaking the token suffix
   * after the identifying prefix was already replaced.
   */
  tailContinuation: RegExp | null;
}

function applyRedactionRule(text: string, rule: RedactionRule): { text: string; matchedAtEnd: boolean } {
  let matchedAtEnd = false;
  const output = text.replace(rule.pattern, (match: string, ...args: unknown[]) => {
    const offset = args[args.length - 2];
    if (typeof offset === 'number' && offset + match.length === text.length) matchedAtEnd = true;
    const captures = args.slice(0, -2);
    return rule.replacement.replace(/\$(\d+)/g, (_whole, index: string) => {
      return String(captures[Number(index) - 1] ?? '');
    });
  });
  return { text: output, matchedAtEnd };
}

/**
 * Redact known secret shapes and report whether the final match reached the end
 * of the text. Bounded streaming tails use the continuation state to swallow a
 * token suffix split across chunks instead of leaking it.
 */
export function redactSecretsTracked(text: string): TrackedRedaction {
  let current = text;
  let tailContinuation: RegExp | null = null;
  for (const rule of REDACTION_RULES) {
    const result = applyRedactionRule(current, rule);
    current = result.text;
    if (result.matchedAtEnd) tailContinuation = rule.continuation ?? null;
  }
  return { text: current, tailContinuation };
}

export function redactSecrets(text: string): string {
  return redactSecretsTracked(text).text;
}

/** True when the text still contains something that looks like a live token. */
export function containsSecret(text: string): boolean {
  return /[?&]token=(?!\[redacted\])/i.test(text) || redactSecrets(text) !== text;
}
