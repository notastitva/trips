export type TelemetryKind =
  | 'js_error'
  | 'unhandled_rejection'
  | 'auth_error'
  | 'firestore_error'
  | 'cloud_load_error'
  | 'sw_error'
  | 'vault_error';

export interface TelemetryEntry {
  ts: string;
  kind: TelemetryKind;
  code: string;
  message: string;
  source: string;
}

export const DIAG_RING_SESSION_KEY = 'tpg_diag_ring_v1';
export const MAX_RING_ENTRIES = 30;
export const MAX_REPORTS_PER_SESSION = 10;
export const REPORT_DEDUP_WINDOW_MS = 30_000;
export const APP_VERSION = '2.0.0';

const EMAIL_SCRUB_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,63}/g;
const INVITE_FRAGMENT_RE = /#?invite=[^\s&'"]+/gi;
const JOIN_PARAM_RE = /([?&]join=)[A-Za-z0-9-]+/gi;
const GOOGLE_API_KEY_RE = /AIza[0-9A-Za-z_-]{20,}/g;
const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const LONG_HEX_RE = /\b[a-f0-9]{40,}\b/gi;
const PHONE_SCRUB_RE = /(?:\+\d{1,3}[\s-]?)?(?:\d[\s-]?){10,14}\b/g;
const URL_QUERY_HASH_RE = /(https?:\/\/[^\s?#]+)[?#][^\s'"]+/gi;

/**
 * Strips emails, invite tokens, API keys, bearer tokens, phone numbers, and URL query/hash secrets
 * before saving to the local diagnostic buffer or sending to /api/report.
 */
export function scrubSensitiveText(input: unknown, maxLen = 280): string {
  const raw = String(input == null ? '' : input)
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return '';
  return raw
    .replace(INVITE_FRAGMENT_RE, '#invite=[REDACTED]')
    .replace(JOIN_PARAM_RE, '$1[REDACTED]')
    .replace(GOOGLE_API_KEY_RE, 'AIza[REDACTED]')
    .replace(BEARER_RE, 'Bearer [REDACTED]')
    .replace(EMAIL_SCRUB_RE, '[EMAIL]')
    .replace(LONG_HEX_RE, '[TOKEN]')
    .replace(PHONE_SCRUB_RE, '[PHONE]')
    .replace(URL_QUERY_HASH_RE, '$1')
    .slice(0, maxLen);
}

/**
 * Strips query strings and hash fragments from URLs/filenames for safe diagnostic logging.
 */
export function scrubSourceLocation(input: unknown): string {
  const raw = String(input == null ? '' : input).trim();
  if (!raw) return '';
  return scrubSensitiveText(raw.split('#')[0].split('?')[0], 140);
}

export function createTelemetryRing(maxEntries = MAX_RING_ENTRIES) {
  let entries: TelemetryEntry[] = [];
  let sentCount = 0;
  const recentFingerprints = new Map<string, number>();

  function shouldSend(fp: string, nowMs: number): boolean {
    if (sentCount >= MAX_REPORTS_PER_SESSION) return false;
    const prev = recentFingerprints.get(fp);
    if (prev !== undefined && nowMs - prev < REPORT_DEDUP_WINDOW_MS) return false;
    recentFingerprints.set(fp, nowMs);
    if (recentFingerprints.size > 100) {
      for (const [k, ts] of recentFingerprints.entries()) {
        if (nowMs - ts >= REPORT_DEDUP_WINDOW_MS) recentFingerprints.delete(k);
      }
    }
    sentCount += 1;
    return true;
  }

  function push(entry: {
    kind: TelemetryKind;
    code?: string;
    message: unknown;
    source?: string;
    nowMs?: number;
  }): { entry: TelemetryEntry; sendToServer: boolean } {
    const nowMs = entry.nowMs ?? Date.now();
    const clean: TelemetryEntry = {
      ts: new Date(nowMs).toISOString(),
      kind: entry.kind,
      code: scrubSensitiveText(entry.code || '', 64),
      message: scrubSensitiveText(entry.message, 280) || 'Unknown error',
      source: scrubSourceLocation(entry.source || ''),
    };
    entries.push(clean);
    if (entries.length > maxEntries) {
      entries = entries.slice(entries.length - maxEntries);
    }
    const fp = `${clean.kind}:${clean.code}:${clean.message.slice(0, 80)}`;
    return { entry: clean, sendToServer: shouldSend(fp, nowMs) };
  }

  function load(initial: TelemetryEntry[]): void {
    entries = initial.slice(-maxEntries);
  }

  function list(): TelemetryEntry[] {
    return entries.slice();
  }

  function clear(): void {
    entries = [];
  }

  return { push, load, list, clear };
}

const ring = createTelemetryRing(MAX_RING_ENTRIES);
let globalsInstalled = false;

function readRingFromSession(): TelemetryEntry[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.sessionStorage.getItem(DIAG_RING_SESSION_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is TelemetryEntry => Boolean(x && typeof x === 'object' && typeof x.kind === 'string' && typeof x.message === 'string'))
      .slice(-MAX_RING_ENTRIES);
  } catch {
    return [];
  }
}

function saveRingToSession(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(DIAG_RING_SESSION_KEY, JSON.stringify(ring.list()));
  } catch {
    /* ignore quota/private-mode errors */
  }
}

function sendBeaconReport(entry: TelemetryEntry): void {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return;
  if (navigator.onLine === false) return;
  // Skip noisy reports when running on localhost dev servers unless explicitly testing
  const body = JSON.stringify({
    kind: entry.kind,
    code: entry.code,
    message: entry.message,
    source: entry.source,
    appVersion: APP_VERSION,
    online: true,
  });
  try {
    if (typeof navigator.sendBeacon === 'function') {
      const blob = new Blob([body], { type: 'application/json' });
      if (navigator.sendBeacon('./api/report', blob)) return;
    }
    void fetch('./api/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
      credentials: 'same-origin',
    }).catch(() => {});
  } catch {
    /* Never throw from error reporter */
  }
}

/**
 * Records a scrubbed client error in the local diagnostic ring buffer and optionally
 * sends a rate-limited, deduplicated beacon to `POST /api/report`.
 */
export function recordClientError(
  kind: TelemetryKind,
  message: unknown,
  opts?: { code?: string; source?: string; skipBeacon?: boolean }
): TelemetryEntry {
  const { entry, sendToServer } = ring.push({
    kind,
    code: opts?.code,
    message,
    source: opts?.source,
  });
  saveRingToSession();
  if (sendToServer && !opts?.skipBeacon) {
    sendBeaconReport(entry);
  }
  return entry;
}

export function getDiagnosticEntries(): TelemetryEntry[] {
  return ring.list();
}

export function installGlobalErrorHandlers(): void {
  if (globalsInstalled || typeof window === 'undefined') return;
  globalsInstalled = true;
  ring.load(readRingFromSession());

  window.addEventListener('error', (event) => {
    const errObj = event.error;
    const msg =
      event.message ||
      (errObj instanceof Error ? errObj.message : String(errObj || 'Script error'));
    // Ignore opaque cross-origin "Script error." noise unless it has a message
    if (msg === 'Script error.' && !event.filename) return;
    const src = event.filename
      ? `${event.filename}${event.lineno ? `:${event.lineno}` : ''}`
      : '';
    recordClientError('js_error', msg, {
      code: errObj instanceof Error ? errObj.name : 'Error',
      source: src,
    });
  });

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    const code =
      reason && typeof reason === 'object' && 'code' in reason && typeof (reason as { code?: unknown }).code === 'string'
        ? (reason as { code: string }).code
        : reason instanceof Error
          ? reason.name
          : 'UnhandledRejection';
    const msg = reason instanceof Error ? reason.message : String(reason || 'Unhandled promise rejection');
    // Skip soft auth cancellations
    if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') return;
    recordClientError('unhandled_rejection', msg, { code });
  });
}

export interface DiagnosticReportMeta {
  appVersion?: string;
  online?: boolean;
  authSignedIn?: boolean;
  syncState?: string;
  hasActiveTrip?: boolean;
  host?: string;
  userAgent?: string;
  viewport?: string;
  entries?: TelemetryEntry[];
}

export function buildDiagnosticReportText(meta: DiagnosticReportMeta = {}): string {
  const entries = meta.entries ?? ring.list();
  const ua = scrubSensitiveText(meta.userAgent || (typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown'), 160);
  const host = scrubSensitiveText(meta.host || (typeof window !== 'undefined' ? window.location.hostname : 'unknown'), 80);
  const online = meta.online ?? (typeof navigator !== 'undefined' ? navigator.onLine !== false : true);
  const viewport =
    meta.viewport ||
    (typeof window !== 'undefined' ? `${window.innerWidth}x${window.innerHeight}` : 'unknown');

  const lines = [
    'Trip Pocket Guide — Diagnostic Report (PII scrubbed)',
    `Timestamp: ${new Date().toISOString()}`,
    `Version: ${meta.appVersion || APP_VERSION}`,
    `Host: ${host}`,
    `Online: ${online ? 'yes' : 'no'}`,
    `Auth signed in: ${meta.authSignedIn ? 'yes' : 'no'}`,
    `Sync state: ${meta.syncState || 'idle'}`,
    `Active trip loaded: ${meta.hasActiveTrip ? 'yes' : 'no'}`,
    `Viewport: ${viewport}`,
    `User-Agent: ${ua}`,
    `Recent errors (${entries.length}):`,
  ];

  if (!entries.length) {
    lines.push('  (none recorded in this session)');
  } else {
    for (const e of entries) {
      const codePart = e.code ? ` [${e.code}]` : '';
      const srcPart = e.source ? ` (${e.source})` : '';
      lines.push(`  - ${e.ts} ${e.kind}${codePart}: ${e.message}${srcPart}`);
    }
  }
  return lines.join('\n');
}
