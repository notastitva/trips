import { createHash, createVerify } from 'node:crypto';
import { metric } from '@vercel/functions';
import { getHeaderIp, isOriginAllowed } from './ai.ts';
import { normalizeInviteEmail } from '../src/shared/invites.ts';
import { TRIP_CODE_RE, normalizeTripCode } from '../src/shared/stateSchema.ts';

const MAX_BODY_BYTES = 4 * 1024;
const RATE_WINDOW_MS = 10 * 60_000;
const RATE_MAX_PER_IP = 20;
const RATE_MAX_PER_UID = 10;
const BREVO_ENDPOINT = 'https://api.brevo.com/v3/smtp/email';
const GOOGLE_CERTS_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const DEFAULT_PROJECT_ID = 'delta-manifest-dv85f';
const DEFAULT_DATABASE_ID = 'trip-pocket-guide-db';

const ipHits = new Map<string, number[]>();
const uidHits = new Map<string, number[]>();
let certCache: { certs: Record<string, string>; expiresAt: number } | null = null;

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

export interface VerifiedFirebaseToken {
  uid: string;
  email: string;
  name?: string;
}

export interface InviteEmailDeps {
  fetchImpl?: typeof fetch;
  verifyIdToken?: (token: string, projectId: string) => Promise<VerifiedFirebaseToken | null>;
  nowMs?: () => number;
  env?: NodeJS.ProcessEnv;
}

export interface InviteEmailResult {
  status: number;
  body: Record<string, unknown>;
}

function getHeader(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string
): string {
  if (!headers) return '';
  const raw = headers[name] ?? headers[name.toLowerCase()];
  return (Array.isArray(raw) ? raw[0] : raw || '').trim();
}

function checkRateLimit(store: Map<string, number[]>, key: string, max: number, now: number): boolean {
  const prev = (store.get(key) || []).filter((ts) => now - ts < RATE_WINDOW_MS);
  if (prev.length >= max) {
    store.set(key, prev);
    return true;
  }
  prev.push(now);
  store.set(key, prev);
  if (store.size > 500) {
    for (const [k, list] of store.entries()) {
      if (!list.length || now - list[list.length - 1] >= RATE_WINDOW_MS) {
        store.delete(k);
      }
    }
  }
  return false;
}

export function resetInviteEmailRateLimits(): void {
  ipHits.clear();
  uidHits.clear();
}

function base64UrlDecode(input: string): Buffer {
  const padLen = (4 - (input.length % 4)) % 4;
  return Buffer.from(input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen), 'base64');
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function escapeHtmlServer(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const DEFAULT_ALLOWED_ORIGINS = [
  'https://trips-one-brown.vercel.app',
  'https://trips-ark-06a6.vercel.app',
  'https://trips-git-main-ark-06a6.vercel.app',
];

function getAllowedAppOrigins(env: NodeJS.ProcessEnv): string[] {
  const configured = (env.ALLOWED_APP_ORIGINS || env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return configured.length ? configured : DEFAULT_ALLOWED_ORIGINS;
}

function safeJoinUrl(raw: unknown, tripCode: string, env: NodeJS.ProcessEnv): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    const origin = parsed.origin;
    const isLocalDev =
      env.NODE_ENV !== 'production' &&
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
    const allowed = getAllowedAppOrigins(env);
    if (!isLocalDev && (parsed.protocol !== 'https:' || !allowed.includes(origin))) {
      return null;
    }
    const clean = new URL(`${origin}${parsed.pathname}`);
    clean.searchParams.set('join', tripCode);
    return clean.toString();
  } catch {
    return null;
  }
}

async function fetchGoogleCerts(fetchImpl: typeof fetch, nowMs: number): Promise<Record<string, string> | null> {
  if (certCache && certCache.expiresAt > nowMs) return certCache.certs;
  const resp = await fetchImpl(GOOGLE_CERTS_URL);
  if (!resp.ok) return null;
  const certs = (await resp.json()) as Record<string, string>;
  const cc = resp.headers.get('cache-control') || '';
  const match = cc.match(/max-age=(\d+)/i);
  const ttlSec = match ? Math.max(60, Math.min(86_400, Number(match[1]) || 3600)) : 3600;
  certCache = { certs, expiresAt: nowMs + ttlSec * 1000 };
  return certs;
}

export async function verifyFirebaseGoogleIdToken(
  token: string,
  projectId: string,
  fetchImpl: typeof fetch = fetch,
  nowMs = Date.now()
): Promise<VerifiedFirebaseToken | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(base64UrlDecode(parts[0]).toString('utf8')) as Record<string, unknown>;
    payload = JSON.parse(base64UrlDecode(parts[1]).toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }

  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) return null;
  const certs = await fetchGoogleCerts(fetchImpl, nowMs);
  const pem = certs?.[header.kid];
  if (!pem) return null;

  const verifier = createVerify('RSA-SHA256');
  verifier.update(`${parts[0]}.${parts[1]}`);
  verifier.end();
  const sigBuf = base64UrlDecode(parts[2]);
  if (!verifier.verify(pem, sigBuf)) return null;

  const nowSec = Math.floor(nowMs / 1000);
  if (payload.aud !== projectId) return null;
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) return null;
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) return null;
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 60) return null;
  if (typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 128) return null;
  if (payload.email_verified !== true || typeof payload.email !== 'string') return null;

  const fb = payload.firebase && typeof payload.firebase === 'object' ? (payload.firebase as Record<string, unknown>) : null;
  if (fb?.sign_in_provider !== 'google.com') return null;

  return {
    uid: payload.sub,
    email: payload.email.toLowerCase(),
    ...(typeof payload.name === 'string' ? { name: payload.name.trim().slice(0, 80) } : {}),
  };
}

interface FirestoreRestDoc {
  fields?: Record<
    string,
    {
      stringValue?: string;
      timestampValue?: string;
      mapValue?: {
        fields?: Record<
          string,
          {
            mapValue?: {
              fields?: Record<string, { stringValue?: string }>;
            };
          }
        >;
      };
    }
  >;
}

async function fetchFirestoreDoc(
  fetchImpl: typeof fetch,
  projectId: string,
  databaseId: string,
  docPath: string,
  bearerToken: string
): Promise<FirestoreRestDoc | null> {
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/${docPath}`;
  const resp = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${bearerToken}` },
  });
  if (!resp.ok) return null;
  return (await resp.json()) as FirestoreRestDoc;
}

function recordMetric(outcome: string): void {
  try {
    metric('invite.email', 1, { outcome });
  } catch {
    /* ignore outside Vercel runtime */
  }
}

export function buildInviteEmailContent(opts: {
  tripTitle: string;
  ownerDisplayName: string;
  dateLabel: string;
  tripCode: string;
  joinUrl: string;
  expiresAtMs: number;
}): { subject: string; text: string; html: string } {
  const title = opts.tripTitle.trim().slice(0, 100) || 'Trip';
  const organizer = opts.ownerDisplayName.trim().slice(0, 80) || 'A friend';
  const datePart = opts.dateLabel.trim().slice(0, 80);
  const expDate = new Date(opts.expiresAtMs).toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
  const subject = `${organizer} invited you to "${title}" on Trip Pocket Guide`;
  const text = [
    `Hi!`,
    ``,
    `${organizer} invited you to collaborate on "${title}"${datePart ? ` (${datePart})` : ''} in Trip Pocket Guide.`,
    ``,
    `Sign in with your invited Google account to confirm and join:`,
    opts.joinUrl,
    ``,
    `You can also open the app directly and check "Invitations for You" after signing in with Google.`,
    `Trip code: ${opts.tripCode}`,
    `This invitation stays Pending until you confirm (expires ${expDate}).`,
  ].join('\n');

  const safeTitle = escapeHtmlServer(title);
  const safeOrg = escapeHtmlServer(organizer);
  const safeDate = escapeHtmlServer(datePart);
  const safeCode = escapeHtmlServer(opts.tripCode);
  const safeUrl = escapeHtmlServer(opts.joinUrl);
  const safeExp = escapeHtmlServer(expDate);

  const html = `<!doctype html>
<html>
  <body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f8fafc;color:#0f172a;padding:24px;margin:0;">
    <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:16px;padding:24px;">
      <p style="font-size:12px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#0d9488;margin:0 0 8px;">Trip Pocket Guide</p>
      <h1 style="font-size:20px;line-height:1.3;margin:0 0 12px;">You're invited to &ldquo;${safeTitle}&rdquo;</h1>
      <p style="font-size:14px;line-height:1.5;color:#334155;margin:0 0 16px;">
        <strong>${safeOrg}</strong> invited you to plan together${safeDate ? ` · <span>${safeDate}</span>` : ''}.
        Your spot stays <strong>Pending</strong> until you confirm and join with your invited Google account.
      </p>
      <p style="margin:0 0 20px;">
        <a href="${safeUrl}" style="display:inline-block;background:#0d9488;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:12px 20px;border-radius:10px;">Review &amp; Join Trip</a>
      </p>
      <p style="font-size:12px;color:#64748b;line-height:1.5;margin:0;">
        You can also open Trip Pocket Guide and sign in with Google to view this invite under <strong>Invitations for You</strong>.<br/>
        Trip code: <strong>${safeCode}</strong> · Expires ${safeExp}.
      </p>
    </div>
  </body>
</html>`;

  return { subject, text, html };
}

export async function handleInviteEmailRequest(
  payload: unknown,
  headers?: Record<string, string | string[] | undefined>,
  deps: InviteEmailDeps = {}
): Promise<InviteEmailResult> {
  const env = deps.env || process.env;
  const fetchImpl = deps.fetchImpl || fetch;
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();

  const brevoKey = (env.BREVO_API_KEY || '').trim();
  const fromEmail = normalizeInviteEmail(env.INVITE_FROM_EMAIL || '');
  const fromName = (env.INVITE_FROM_NAME || 'Trip Pocket Guide').trim().slice(0, 60) || 'Trip Pocket Guide';

  if (!brevoKey || !fromEmail) {
    recordMetric('not_configured');
    return { status: 200, body: { sent: false, reason: 'not_configured' } };
  }

  const authHeader = getHeader(headers, 'authorization');
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!idToken || idToken.length > 4096) {
    recordMetric('unauthorized');
    return { status: 401, body: { error: 'Missing Google sign-in token.' } };
  }

  const projectId = (env.FIREBASE_PROJECT_ID || env.VITE_FIREBASE_PROJECT_ID || DEFAULT_PROJECT_ID).trim();
  const databaseId = (env.FIREBASE_DATABASE_ID || env.VITE_FIREBASE_DATABASE_ID || DEFAULT_DATABASE_ID).trim();
  const verifyFn = deps.verifyIdToken || ((tok, pid) => verifyFirebaseGoogleIdToken(tok, pid, fetchImpl, nowMs));
  const verified = await verifyFn(idToken, projectId);
  if (!verified) {
    recordMetric('unauthorized');
    return { status: 401, body: { error: 'Invalid or expired Google sign-in token.' } };
  }

  const ip = getHeaderIp(headers);
  if (checkRateLimit(ipHits, ip, RATE_MAX_PER_IP, nowMs) || checkRateLimit(uidHits, verified.uid, RATE_MAX_PER_UID, nowMs)) {
    recordMetric('rate_limited');
    return { status: 429, body: { error: 'Too many invite emails sent. Try again in a few minutes.' } };
  }

  if (!payload || typeof payload !== 'object') {
    return { status: 400, body: { error: 'Invalid request payload.' } };
  }
  const body = payload as Record<string, unknown>;
  const tripCode = normalizeTripCode(typeof body.tripCode === 'string' ? body.tripCode : '');
  const toEmail = normalizeInviteEmail(typeof body.toEmail === 'string' ? body.toEmail : '');
  if (!TRIP_CODE_RE.test(tripCode) || !toEmail) {
    return { status: 400, body: { error: 'Valid trip code and invitee email are required.' } };
  }

  const joinUrl = safeJoinUrl(body.joinUrl, tripCode, env);
  if (!joinUrl) {
    return { status: 400, body: { error: 'Join URL must match an allowed app origin.' } };
  }

  const tripDoc = await fetchFirestoreDoc(fetchImpl, projectId, databaseId, `trips/${tripCode}`, idToken);
  if (!tripDoc?.fields || tripDoc.fields.ownerUid?.stringValue !== verified.uid) {
    recordMetric('forbidden');
    return { status: 403, body: { error: 'Only the trip owner can send invite emails.' } };
  }

  const inviteId = `e_${sha256Hex(`${tripCode}:${toEmail}`)}`;
  const inviteDoc = await fetchFirestoreDoc(
    fetchImpl,
    projectId,
    databaseId,
    `trips/${tripCode}/invites/${inviteId}`,
    idToken
  );
  const invStatus = inviteDoc?.fields?.status?.stringValue || '';
  const invExpIso = inviteDoc?.fields?.expiresAt?.timestampValue || '';
  const invExpMs = invExpIso ? Date.parse(invExpIso) : 0;
  if (invStatus !== 'pending' || !invExpMs || Number.isNaN(invExpMs) || invExpMs <= nowMs) {
    recordMetric('invalid_invite');
    return { status: 409, body: { error: 'No active pending invite found for this email.' } };
  }

  const tripTitle = tripDoc.fields.title?.stringValue || 'Trip';
  const dateLabel = tripDoc.fields.dateLabel?.stringValue || '';
  const ownerProfileName =
    tripDoc.fields.memberProfiles?.mapValue?.fields?.[verified.uid]?.mapValue?.fields?.displayName?.stringValue || '';
  const ownerDisplayName = ownerProfileName.trim().slice(0, 80) || verified.name || 'Trip Organizer';

  const { subject, text, html } = buildInviteEmailContent({
    tripTitle,
    ownerDisplayName,
    dateLabel,
    tripCode,
    joinUrl,
    expiresAtMs: invExpMs || nowMs + 7 * 24 * 60 * 60 * 1000,
  });

  try {
    const resp = await fetchImpl(BREVO_ENDPOINT, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'api-key': brevoKey,
      },
      body: JSON.stringify({
        sender: { email: fromEmail, name: fromName },
        to: [{ email: toEmail }],
        replyTo: { email: verified.email, name: ownerDisplayName },
        subject,
        textContent: text,
        htmlContent: html,
      }),
    });

    if (!resp.ok) {
      let brevoCode = '';
      let brevoMsg = '';
      try {
        const errJson = (await resp.json()) as { code?: unknown; message?: unknown };
        brevoCode = typeof errJson?.code === 'string' ? errJson.code.slice(0, 64) : '';
        brevoMsg = typeof errJson?.message === 'string' ? errJson.message.slice(0, 200) : '';
      } catch {
        /* ignore non-JSON body */
      }
      const lower = `${brevoCode} ${brevoMsg}`.toLowerCase();
      const reason = /unrecognised ip|unauthorized ip|ip address|not authorized ip/.test(lower)
        ? 'ip_not_authorized'
        : /sender|from.*verif|not valid.*sender/.test(lower)
          ? 'sender_unverified'
          : resp.status === 401 || resp.status === 403
            ? 'api_key_invalid'
            : resp.status === 429
              ? 'rate_limited'
              : 'provider_error';
      recordMetric(reason);
      console.error(
        JSON.stringify({
          level: 'error',
          event: 'invite_email_failed',
          provider: 'brevo',
          status: resp.status,
          brevoCode: brevoCode || undefined,
          reason,
          tripCode,
        })
      );
      return { status: resp.status === 429 ? 429 : 502, body: { sent: false, reason } };
    }

    recordMetric('sent');
    console.info(
      JSON.stringify({
        level: 'info',
        event: 'invite_email_sent',
        provider: 'brevo',
        tripCode,
      })
    );
    return { status: 200, body: { sent: true, provider: 'brevo' } };
  } catch {
    recordMetric('provider_error');
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'invite_email_exception',
        provider: 'brevo',
        tripCode,
      })
    );
    return { status: 502, body: { sent: false, reason: 'provider_error' } };
  }
}

async function readJsonBody(req: VercelLikeRequest): Promise<{ ok: true; data: unknown } | { ok: false; status: number }> {
  if (req.body !== undefined) {
    const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    if (Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) return { ok: false, status: 413 };
    if (typeof req.body === 'string') {
      try {
        return { ok: true, data: JSON.parse(req.body) };
      } catch {
        return { ok: false, status: 400 };
      }
    }
    return { ok: true, data: req.body };
  }
  const chunks: Buffer[] = [];
  let total = 0;
  if (req[Symbol.asyncIterator]) {
    for await (const chunk of req as AsyncIterable<Uint8Array | string>) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_BODY_BYTES) return { ok: false, status: 413 };
      chunks.push(buf);
    }
  }
  if (!total) return { ok: false, status: 400 };
  try {
    return { ok: true, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
  } catch {
    return { ok: false, status: 400 };
  }
}

export default async function handler(req: VercelLikeRequest, res: VercelLikeResponse): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed.' });
    return;
  }

  if (!isOriginAllowed(req.headers)) {
    res.status(403).json({ error: 'Origin not allowed.' });
    return;
  }

  const parsed = await readJsonBody(req);
  if (!parsed.ok) {
    res.status(parsed.status).json({ error: parsed.status === 413 ? 'Payload too large.' : 'Invalid JSON.' });
    return;
  }

  const result = await handleInviteEmailRequest(parsed.data, req.headers);
  res.status(result.status).json(result.body);
}
