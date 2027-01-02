/**
 * Shared HTTP utilities for Vercel serverless functions under /api/*.
 * Prefixed with "_" so Vercel does not expose it as an HTTP endpoint.
 */

export function getHeader(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string
): string {
  if (!headers) return '';
  const raw = headers[name] ?? headers[name.toLowerCase()];
  return (Array.isArray(raw) ? raw[0] : raw || '').trim();
}

export function getHeaderIp(headers?: Record<string, string | string[] | undefined>): string {
  if (!headers) return 'unknown';
  const vercelFirst = getHeader(headers, 'x-vercel-forwarded-for').split(',')[0]?.trim();
  if (vercelFirst) return vercelFirst;
  const cleanReal = getHeader(headers, 'x-real-ip');
  if (cleanReal) return cleanReal;
  const fwdParts = getHeader(headers, 'x-forwarded-for')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (fwdParts.length) return fwdParts[fwdParts.length - 1];
  return 'unknown';
}

export function isOriginAllowed(headers?: Record<string, string | string[] | undefined>): boolean {
  if (!headers) return !(process.env.ALLOWED_ORIGINS || '').trim();
  const fetchSite = getHeader(headers, 'sec-fetch-site').toLowerCase();
  if (fetchSite === 'cross-site') {
    return false;
  }
  const allowlistRaw = (process.env.ALLOWED_ORIGINS || '').trim();
  if (!allowlistRaw) return true;
  const origin = getHeader(headers, 'origin');
  if (!origin) return fetchSite === 'same-origin';
  const allowed = allowlistRaw
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  return allowed.includes(origin);
}

export function extractBearerToken(
  headers: Record<string, string | string[] | undefined> | undefined
): string {
  const authHeader = getHeader(headers, 'authorization');
  return authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
}

export function checkSlidingWindowRateLimit(
  store: Map<string, number[]>,
  key: string,
  maxRequests: number,
  windowMs: number,
  now = Date.now(),
  pruneThreshold = 500
): boolean {
  const prev = (store.get(key) || []).filter((ts) => now - ts < windowMs);
  if (prev.length >= maxRequests) {
    store.set(key, prev);
    return true;
  }
  prev.push(now);
  store.set(key, prev);
  if (store.size > pruneThreshold) {
    for (const [k, list] of store.entries()) {
      if (!list.length || now - list[list.length - 1] >= windowMs) {
        store.delete(k);
      }
    }
  }
  return false;
}
