import { metric } from '@vercel/functions';
import { getHeaderIp, isOriginAllowed } from './ai.ts';
import { verifyFirebaseGoogleIdToken, type VerifiedFirebaseToken } from './invite-email.ts';

const DEFAULT_PROJECT_ID = 'delta-manifest-dv85f';
const MAX_BODY_BYTES = 4 * 1024;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_PER_IP = 30;
const RATE_MAX_PER_UID = 25;
const MAPPLS_AUTOSUGGEST_URL = 'https://search.mappls.com/search/places/autosuggest/json';
const MAPPLS_MAX_QUERY_LEN = 45; // Mappls returns 400 Bad Request for queries > 45 chars

const ipHits = new Map<string, number[]>();
const uidHits = new Map<string, number[]>();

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
  setHeader: (name: string, value: string) => void;
}

export interface PlacesDeps {
  fetchImpl?: typeof fetch;
  verifyIdToken?: (token: string, projectId: string) => Promise<VerifiedFirebaseToken | null>;
  nowMs?: () => number;
  env?: NodeJS.ProcessEnv;
}

export interface PlacesResult {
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

function isRateLimited(store: Map<string, number[]>, key: string, max: number, now: number): boolean {
  const prev = (store.get(key) || []).filter((ts) => now - ts < RATE_WINDOW_MS);
  if (prev.length >= max) {
    store.set(key, prev);
    return true;
  }
  prev.push(now);
  store.set(key, prev);
  if (store.size > 500) {
    for (const [k, list] of store.entries()) {
      if (!list.length || now - list[list.length - 1] >= RATE_WINDOW_MS) store.delete(k);
    }
  }
  return false;
}

export function resetPlacesRateLimits(): void {
  ipHits.clear();
  uidHits.clear();
}

function emitPlacesMetric(action: string, outcome: string): void {
  try {
    metric('places.request', 1, { action, outcome, provider: 'mappls' });
  } catch {
    /* local dev / tests without Vercel runtime */
  }
}

function emitLog(event: string, data: Record<string, unknown>): void {
  console.log(JSON.stringify({ event, ...data }));
}

export async function handlePlacesRequest(
  rawBody: unknown,
  headers?: Record<string, string | string[] | undefined>,
  deps: PlacesDeps = {}
): Promise<PlacesResult> {
  const env = deps.env || process.env;
  const fetchImpl = deps.fetchImpl || fetch;
  const now = (deps.nowMs || Date.now)();
  const apiKey = String(env.MAPPLS_API_KEY || '').trim();

  if (!isOriginAllowed(headers)) {
    emitPlacesMetric('guard', 'origin_denied');
    return { status: 403, body: { error: 'Cross-site requests are not allowed.' } };
  }

  const body = (rawBody && typeof rawBody === 'object' ? rawBody : {}) as Record<string, unknown>;
  const action = String(body.action || 'status').trim();

  if (action === 'status') {
    return { status: 200, body: { configured: Boolean(apiKey), provider: 'mappls' } };
  }

  if (!apiKey) {
    emitPlacesMetric(action, 'unconfigured');
    return { status: 200, body: { configured: false, provider: 'mappls', suggestions: [] } };
  }

  const authHeader = getHeader(headers, 'authorization');
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!bearer) {
    emitPlacesMetric(action, 'missing_auth');
    return { status: 401, body: { error: 'Sign in with Google to search places.' } };
  }

  const projectId = String(env.FIREBASE_PROJECT_ID || DEFAULT_PROJECT_ID).trim();
  const verifier =
    deps.verifyIdToken ||
    ((tok: string, pid: string) => verifyFirebaseGoogleIdToken(tok, pid, fetchImpl, now));
  const verified = await verifier(bearer, projectId);
  if (!verified?.uid) {
    emitPlacesMetric(action, 'invalid_auth');
    return { status: 401, body: { error: 'Invalid or expired Google session.' } };
  }

  const ip = getHeaderIp(headers);
  if (isRateLimited(ipHits, ip, RATE_MAX_PER_IP, now) || isRateLimited(uidHits, verified.uid, RATE_MAX_PER_UID, now)) {
    emitPlacesMetric(action, 'rate_limited');
    return { status: 429, body: { error: 'Too many place lookups — please pause briefly.' } };
  }

  if (action === 'autocomplete') {
    const rawQuery = String(body.query || '').trim();
    if (rawQuery.length < 3) {
      return { status: 200, body: { configured: true, provider: 'mappls', suggestions: [] } };
    }
    const regionHint = String(body.regionHint || '').trim();
    const combined =
      regionHint && !rawQuery.toLowerCase().includes(regionHint.toLowerCase()) && rawQuery.length + regionHint.length + 2 <= MAPPLS_MAX_QUERY_LEN
        ? `${rawQuery} ${regionHint}`
        : rawQuery;
    const query = combined.slice(0, MAPPLS_MAX_QUERY_LEN).trim();

    const qs = new URLSearchParams({
      query,
      access_token: apiKey,
    });

    try {
      const resp = await fetchImpl(`${MAPPLS_AUTOSUGGEST_URL}?${qs.toString()}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      if (resp.status === 429) {
        emitPlacesMetric('autocomplete', 'quota_reached');
        return { status: 429, body: { error: 'Mappls search limit reached. Enter the place manually.' } };
      }
      if (!resp.ok) {
        emitLog('mappls_autocomplete_error', { status: resp.status });
        emitPlacesMetric('autocomplete', 'upstream_error');
        return { status: 502, body: { error: 'Place search unavailable right now.' } };
      }
      const data = (await resp.json()) as {
        suggestedLocations?: Array<{
          eLoc?: string;
          mapplsPin?: string;
          placeName?: string;
          placeAddress?: string;
          type?: string;
        }>;
      };
      const suggestions = (data.suggestedLocations || [])
        .slice(0, 6)
        .map((item) => {
          const title = String(item.placeName || '').trim().slice(0, 120);
          const subtitle = String(item.placeAddress || '').trim().slice(0, 180);
          const mapQuery = [title, subtitle].filter(Boolean).join(', ').slice(0, 200);
          const placeId = String(item.eLoc || item.mapplsPin || title).trim().slice(0, 80);
          return { placeId, title, subtitle, mapQuery };
        })
        .filter((s) => Boolean(s.title));
      emitPlacesMetric('autocomplete', 'ok');
      return { status: 200, body: { configured: true, provider: 'mappls', suggestions } };
    } catch {
      emitPlacesMetric('autocomplete', 'network_error');
      return { status: 502, body: { error: 'Place search unavailable right now.' } };
    }
  }

  return { status: 400, body: { error: 'Unsupported action.' } };
}

async function readJsonBody(req: VercelLikeRequest): Promise<{ ok: true; value: unknown } | { ok: false }> {
  if (req.body !== undefined) {
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body, 'utf8') > MAX_BODY_BYTES) return { ok: false };
      try {
        return { ok: true, value: JSON.parse(req.body) };
      } catch {
        return { ok: false };
      }
    }
    return { ok: true, value: req.body };
  }
  if (!req[Symbol.asyncIterator]) return { ok: true, value: {} };
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Uint8Array | string>) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY_BYTES) return { ok: false };
    chunks.push(buf);
  }
  if (!size) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
  } catch {
    return { ok: false };
  }
}

export default async function handler(req: VercelLikeRequest, res: VercelLikeResponse): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed.' });
    return;
  }
  const parsed = await readJsonBody(req);
  if (!parsed.ok) {
    res.status(400).json({ error: 'Invalid request body.' });
    return;
  }
  const result = await handlePlacesRequest(parsed.value, req.headers);
  res.status(result.status).json(result.body);
}
