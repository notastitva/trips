import { metric } from '@vercel/functions';
import { getHeaderIp, isOriginAllowed } from './ai.ts';
import { verifyFirebaseGoogleIdToken, type VerifiedFirebaseToken } from './invite-email.ts';
import { convertGoogleOpeningHours } from '../src/shared/stopSchedule.ts';

const DEFAULT_PROJECT_ID = 'delta-manifest-dv85f';
const MAX_BODY_BYTES = 4 * 1024;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_PER_IP = 30;
const RATE_MAX_PER_UID = 25;
const DEFAULT_DAILY_DETAILS_LIMIT = 25; // Matches global 1,000/mo Enterprise cap ÷ 31 with headroom
const PLACE_ID_RE = /^[A-Za-z0-9_\-]{6,200}$/;
const SESSION_TOKEN_RE = /^[A-Za-z0-9_\-]{8,80}$/;

const ipHits = new Map<string, number[]>();
const uidHits = new Map<string, number[]>();
let dailyDetailsBucket = { dayKey: '', count: 0 };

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
  dailyDetailsBucket = { dayKey: '', count: 0 };
}

function emitPlacesMetric(action: string, outcome: string): void {
  try {
    metric('places.request', 1, { action, outcome });
  } catch {
    /* local dev / tests without Vercel runtime */
  }
}

function emitLog(event: string, data: Record<string, unknown>): void {
  console.log(JSON.stringify({ event, ...data }));
}

function getDailyLimit(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.PLACES_DAILY_SOFT_LIMIT);
  if (Number.isFinite(raw) && raw >= 1 && raw <= 500) return Math.floor(raw);
  return DEFAULT_DAILY_DETAILS_LIMIT;
}

function consumeDailyDetailQuota(nowMs: number, limit: number): boolean {
  const dayKey = new Date(nowMs).toISOString().slice(0, 10);
  if (dailyDetailsBucket.dayKey !== dayKey) {
    dailyDetailsBucket = { dayKey, count: 0 };
  }
  if (dailyDetailsBucket.count >= limit) return false;
  dailyDetailsBucket.count += 1;
  return true;
}

export async function handlePlacesRequest(
  rawBody: unknown,
  headers?: Record<string, string | string[] | undefined>,
  deps: PlacesDeps = {}
): Promise<PlacesResult> {
  const env = deps.env || process.env;
  const fetchImpl = deps.fetchImpl || fetch;
  const now = (deps.nowMs || Date.now)();
  const apiKey = String(env.GOOGLE_MAPS_API_KEY || '').trim();

  if (!isOriginAllowed(headers)) {
    emitPlacesMetric('guard', 'origin_denied');
    return { status: 403, body: { error: 'Cross-site requests are not allowed.' } };
  }

  const body = (rawBody && typeof rawBody === 'object' ? rawBody : {}) as Record<string, unknown>;
  const action = String(body.action || 'status').trim();

  if (action === 'status') {
    return { status: 200, body: { configured: Boolean(apiKey) } };
  }

  if (!apiKey) {
    emitPlacesMetric(action, 'unconfigured');
    return { status: 200, body: { configured: false, suggestions: [], place: null } };
  }

  const authHeader = getHeader(headers, 'authorization');
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!bearer) {
    emitPlacesMetric(action, 'missing_auth');
    return { status: 401, body: { error: 'Sign in with Google to search places.' } };
  }

  const projectId = String(env.FIREBASE_PROJECT_ID || DEFAULT_PROJECT_ID).trim();
  const verifier = deps.verifyIdToken || ((tok: string, pid: string) => verifyFirebaseGoogleIdToken(tok, pid, fetchImpl, now));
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
    const query = String(body.query || '').trim().slice(0, 120);
    if (query.length < 3) {
      return { status: 200, body: { configured: true, suggestions: [] } };
    }
    const regionHint = String(body.regionHint || '').trim().slice(0, 60);
    const sessionTokenRaw = String(body.sessionToken || '').trim();
    const sessionToken = SESSION_TOKEN_RE.test(sessionTokenRaw) ? sessionTokenRaw : undefined;
    const input = regionHint && !query.toLowerCase().includes(regionHint.toLowerCase())
      ? `${query}, ${regionHint}`
      : query;

    try {
      const payload: Record<string, unknown> = {
        input,
        languageCode: 'en',
        regionCode: 'in',
        includedRegionCodes: ['in'],
        ...(sessionToken ? { sessionToken } : {}),
      };
      const resp = await fetchImpl('https://places.googleapis.com/v1/places:autocomplete', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask':
            'suggestions.placePrediction.placeId,suggestions.placePrediction.text,suggestions.placePrediction.structuredFormat',
        },
        body: JSON.stringify(payload),
      });
      if (resp.status === 429) {
        emitPlacesMetric('autocomplete', 'quota_reached');
        return { status: 429, body: { error: 'Free daily place search cap reached. You can still enter details manually.' } };
      }
      if (!resp.ok) {
        emitLog('places_autocomplete_error', { status: resp.status });
        emitPlacesMetric('autocomplete', 'upstream_error');
        return { status: 502, body: { error: 'Place search unavailable right now.' } };
      }
      const data = (await resp.json()) as {
        suggestions?: Array<{
          placePrediction?: {
            placeId?: string;
            text?: { text?: string };
            structuredFormat?: {
              mainText?: { text?: string };
              secondaryText?: { text?: string };
            };
          };
        }>;
      };
      const suggestions = (data.suggestions || [])
        .map((s) => s.placePrediction)
        .filter((p): p is NonNullable<typeof p> => Boolean(p?.placeId && PLACE_ID_RE.test(p.placeId)))
        .slice(0, 5)
        .map((p) => ({
          placeId: p.placeId!,
          title: (p.structuredFormat?.mainText?.text || p.text?.text || '').slice(0, 120),
          subtitle: (p.structuredFormat?.secondaryText?.text || '').slice(0, 160),
        }))
        .filter((s) => Boolean(s.title));
      emitPlacesMetric('autocomplete', 'ok');
      return { status: 200, body: { configured: true, suggestions } };
    } catch {
      emitPlacesMetric('autocomplete', 'network_error');
      return { status: 502, body: { error: 'Place search unavailable right now.' } };
    }
  }

  if (action === 'details') {
    const placeId = String(body.placeId || '').trim();
    if (!PLACE_ID_RE.test(placeId)) {
      return { status: 400, body: { error: 'Invalid place selection.' } };
    }
    const dailyLimit = getDailyLimit(env);
    if (!consumeDailyDetailQuota(now, dailyLimit)) {
      emitPlacesMetric('details', 'soft_cap_reached');
      return { status: 429, body: { error: 'Daily Google Places lookup limit reached — add details manually to stay at ₹0.' } };
    }

    const sessionTokenRaw = String(body.sessionToken || '').trim();
    const qs = new URLSearchParams({ languageCode: 'en', regionCode: 'in' });
    if (SESSION_TOKEN_RE.test(sessionTokenRaw)) qs.set('sessionToken', sessionTokenRaw);

    try {
      const resp = await fetchImpl(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}?${qs.toString()}`, {
        method: 'GET',
        headers: {
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': 'id,displayName,formattedAddress,googleMapsUri,regularOpeningHours',
        },
      });
      if (resp.status === 429) {
        emitPlacesMetric('details', 'quota_reached');
        return { status: 429, body: { error: 'Free daily place lookup cap reached. Enter details manually.' } };
      }
      if (!resp.ok) {
        emitLog('places_details_error', { status: resp.status });
        emitPlacesMetric('details', 'upstream_error');
        return { status: 502, body: { error: 'Could not load place details right now.' } };
      }
      const data = (await resp.json()) as {
        id?: string;
        displayName?: { text?: string };
        formattedAddress?: string;
        googleMapsUri?: string;
        regularOpeningHours?: unknown;
      };
      const title = String(data.displayName?.text || '').trim().slice(0, 120);
      const address = String(data.formattedAddress || '').trim().slice(0, 180);
      const mapQuery = [title, address].filter(Boolean).join(', ').slice(0, 200);
      const openingHours = convertGoogleOpeningHours(data.regularOpeningHours);
      emitPlacesMetric('details', 'ok');
      return {
        status: 200,
        body: {
          configured: true,
          place: {
            placeId: data.id || placeId,
            title,
            address,
            mapQuery,
            googleMapsUri: typeof data.googleMapsUri === 'string' && data.googleMapsUri.startsWith('https://') ? data.googleMapsUri : '',
            openingHours,
          },
        },
      };
    } catch {
      emitPlacesMetric('details', 'network_error');
      return { status: 502, body: { error: 'Could not load place details right now.' } };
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
