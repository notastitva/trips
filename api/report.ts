import { metric } from '@vercel/functions';
import { getHeaderIp, isOriginAllowed } from './ai.ts';
import { scrubSensitiveText, scrubSourceLocation } from '../src/shared/telemetry.ts';

const MAX_REPORT_BODY_BYTES = 16 * 1024;
const MAX_CSP_REPORTS_PER_BATCH = 20;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQUESTS = 30;
const ALLOWED_REPORT_KINDS = new Set([
  'js_error',
  'unhandled_rejection',
  'auth_error',
  'firestore_error',
  'cloud_load_error',
  'sw_error',
  'vault_error',
]);

const ipHits = new Map<string, number[]>();

export function isReportRateLimited(ip: string): boolean {
  const now = Date.now();
  const prev = (ipHits.get(ip) || []).filter((ts) => now - ts < RATE_WINDOW_MS);
  if (prev.length >= RATE_MAX_REQUESTS) {
    ipHits.set(ip, prev);
    return true;
  }
  prev.push(now);
  ipHits.set(ip, prev);
  if (ipHits.size > 500) {
    for (const [key, list] of ipHits.entries()) {
      if (!list.length || now - list[list.length - 1] >= RATE_WINDOW_MS) {
        ipHits.delete(key);
      }
    }
  }
  return false;
}

export interface ReportHandlerResult {
  status: number;
  body: Record<string, unknown> | null;
  logEntry?: Record<string, unknown>;
  /** Every entry to log when a browser batches several CSP reports into one request. */
  logEntries?: Record<string, unknown>[];
}

interface VercelLikeRequest {
  method?: string;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string };
  [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array | string>;
}

interface VercelLikeResponse {
  status: (code: number) => VercelLikeResponse;
  json: (data: unknown) => void;
  end?: () => void;
  setHeader: (name: string, value: string) => void;
}

function getHeader(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string
): string {
  if (!headers) return '';
  const raw = headers[name] ?? headers[name.toLowerCase()];
  return (Array.isArray(raw) ? raw[0] : raw || '').trim();
}

export function isCspContentType(headers?: Record<string, string | string[] | undefined>): boolean {
  const ct = getHeader(headers, 'content-type').toLowerCase();
  return ct.includes('application/csp-report') || ct.includes('application/reports+json');
}

export function handleReportRequest(
  payload: unknown,
  headers?: Record<string, string | string[] | undefined>
): ReportHandlerResult {
  if (!payload || typeof payload !== 'object') {
    return { status: 400, body: { error: 'Invalid report payload.' } };
  }

  // 1. Browser CSP violation reports (legacy report-uri & Reporting API array)
  if (Array.isArray(payload)) {
    // Browsers batch reports, and can mix CSP violations with other types (deprecation, intervention…)
    const logEntries: Record<string, unknown>[] = [];
    for (const item of payload as Array<{ type?: unknown; body?: Record<string, unknown> } | null>) {
      if (logEntries.length >= MAX_CSP_REPORTS_PER_BATCH) break;
      if (!item || item.type !== 'csp-violation' || !item.body || typeof item.body !== 'object') continue;
      const b = item.body;
      const logEntry = {
        ts: new Date().toISOString(),
        level: 'warn',
        event: 'csp_violation',
        directive: scrubSensitiveText(b.effectiveDirective || b.violatedDirective || '', 64),
        blockedUri: scrubSourceLocation(b.blockedURL || b.blockedUri || ''),
        documentUri: scrubSourceLocation(b.documentURL || b.documentUri || ''),
        disposition: scrubSensitiveText(b.disposition || 'report', 24),
      };
      metric('csp.violation', 1, {
        directive: String(logEntry.directive || 'unknown').slice(0, 40),
      });
      logEntries.push(logEntry);
    }
    if (logEntries.length) {
      return { status: 204, body: null, logEntry: logEntries[0], logEntries };
    }
    return { status: 400, body: { error: 'Unsupported report array.' } };
  }

  const obj = payload as Record<string, unknown>;
  if (obj['csp-report'] && typeof obj['csp-report'] === 'object') {
    const r = obj['csp-report'] as Record<string, unknown>;
    const logEntry = {
      ts: new Date().toISOString(),
      level: 'warn',
      event: 'csp_violation',
      directive: scrubSensitiveText(r['effective-directive'] || r['violated-directive'] || '', 64),
      blockedUri: scrubSourceLocation(r['blocked-uri'] || ''),
      documentUri: scrubSourceLocation(r['document-uri'] || ''),
      disposition: scrubSensitiveText(r['disposition'] || 'report', 24),
    };
    metric('csp.violation', 1, {
      directive: String(logEntry.directive || 'unknown').slice(0, 40),
    });
    return { status: 204, body: null, logEntry };
  }

  // Also ignore non-CSP browsers sending report payloads with wrong content type
  if (isCspContentType(headers)) {
    return { status: 400, body: { error: 'Malformed CSP report.' } };
  }

  // 2. App client diagnostic/error reports
  const kind = scrubSensitiveText(obj.kind || '', 32);
  if (!ALLOWED_REPORT_KINDS.has(kind)) {
    return { status: 400, body: { error: 'Unsupported report kind.' } };
  }

  const message = scrubSensitiveText(obj.message || '', 280);
  if (!message) {
    return { status: 400, body: { error: 'Report message is required.' } };
  }

  const code = scrubSensitiveText(obj.code || '', 64);
  const source = scrubSourceLocation(obj.source || '');
  const appVersion = scrubSensitiveText(obj.appVersion || '', 24);
  const online = obj.online === false ? false : true;

  const logEntry = {
    ts: new Date().toISOString(),
    level: 'error',
    event: 'client_error',
    kind,
    code,
    message,
    source,
    appVersion,
    online,
  };

  metric('client.report', 1, {
    kind,
  });

  return { status: 204, body: null, logEntry };
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('Report payload exceeds maximum allowed size (16 KB).');
    this.name = 'PayloadTooLargeError';
  }
}

async function readReportBody(req: VercelLikeRequest): Promise<unknown> {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body, 'utf8') > MAX_REPORT_BODY_BYTES) {
        throw new PayloadTooLargeError();
      }
      return JSON.parse(req.body);
    }
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(req.body)) {
      if (req.body.byteLength > MAX_REPORT_BODY_BYTES) {
        throw new PayloadTooLargeError();
      }
      return JSON.parse(req.body.toString('utf8'));
    }
    const serialized = JSON.stringify(req.body);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_REPORT_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    return req.body;
  }

  if (typeof req[Symbol.asyncIterator] === 'function') {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req as AsyncIterable<Uint8Array | string>) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
      totalBytes += buf.byteLength;
      if (totalBytes > MAX_REPORT_BODY_BYTES) {
        throw new PayloadTooLargeError();
      }
      chunks.push(buf);
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    return raw ? JSON.parse(raw) : {};
  }

  return {};
}

export default async function handler(req: VercelLikeRequest, res: VercelLikeResponse): Promise<void> {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ error: 'Method not allowed. Use POST.' });
    return;
  }

  const fetchSite = getHeader(req.headers, 'sec-fetch-site').toLowerCase();
  if (fetchSite === 'cross-site') {
    res.status(403).json({ error: 'Cross-site reports are not allowed.' });
    return;
  }
  // Browsers omit Origin on CSP violation reports; require strict Origin check on app error reports
  if (!isCspContentType(req.headers) && !isOriginAllowed(req.headers)) {
    res.status(403).json({ error: 'Origin not allowed.' });
    return;
  }

  const clientIp = getHeaderIp(req.headers) || String(req.socket?.remoteAddress || 'unknown');
  if (isReportRateLimited(clientIp)) {
    res.status(429).json({ error: 'Too many reports — please pause briefly.' });
    return;
  }

  try {
    let body: unknown;
    try {
      body = await readReportBody(req);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        res.status(413).json({ error: err.message });
        return;
      }
      res.status(400).json({ error: 'Malformed JSON body.' });
      return;
    }

    const result = handleReportRequest(body, req.headers);
    for (const entry of result.logEntries ?? (result.logEntry ? [result.logEntry] : [])) {
      console.log(JSON.stringify(entry));
    }
    const endFn = res.end;
    if (result.status === 204 && typeof endFn === 'function') {
      res.status(204);
      endFn.call(res);
      return;
    }
    res.status(result.status).json(result.body || {});
  } catch (err) {
    console.error(
      JSON.stringify({
        ts: new Date().toISOString(),
        level: 'error',
        event: 'report_handler_error',
        message: scrubSensitiveText(err instanceof Error ? err.message : String(err || ''), 200),
      })
    );
    res.status(500).json({ error: 'Could not record report.' });
  }
}
