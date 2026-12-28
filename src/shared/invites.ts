import { TRIP_CODE_RE, normalizeTripCode } from './stateSchema.ts';

export type InviteKind = 'email' | 'phone';
export type InviteStatus = 'pending' | 'accepted' | 'revoked';

export const INVITE_ID_RE = /^[ep]_[a-f0-9]{64}$/;
export const INVITE_TOKEN_RE = /^[a-f0-9]{64}$/;
export const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,63}$/;
export const E164_PHONE_RE = /^\+[1-9][0-9]{7,14}$/;
export const INVITE_DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const INVITE_MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const MAX_PENDING_INVITES = 30;
export const MAX_GROUP_MEMBERS = 12;
export const SUGGESTED_EMAILS_KEY_PREFIX = 'tpg_suggested_emails_v1_';

export interface TripInviteRecord {
  id: string;
  kind: InviteKind;
  targetHash: string;
  displayHint: string;
  label: string;
  status: InviteStatus;
  createdByUid: string;
  acceptedByUid: string;
  createdAtMs: number;
  expiresAtMs: number;
}

export interface PendingInvitePayload {
  tripCode: string;
  secretToken?: string; // present only for phone-link invites
}

/**
 * Normalizes and validates an email address for Google Sign-In allowlist invites.
 */
export function normalizeInviteEmail(raw: string): string | null {
  const clean = String(raw || '').trim().toLowerCase();
  if (!clean || clean.length > 320) return null;
  if (!EMAIL_RE.test(clean)) return null;
  return clean;
}

/**
 * Normalizes a contact number into E.164 format (+countrycode...).
 * Bare 10-digit Indian mobile numbers (starting with 6-9) default to +91.
 */
export function normalizePhoneE164(raw: string, defaultCountryCode = '+91'): string | null {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;

  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/[^0-9]/g, '');
  if (!digits) return null;

  let candidate: string;
  if (hasPlus) {
    candidate = `+${digits}`;
  } else if (digits.length === 10 && /^[6-9]/.test(digits) && defaultCountryCode === '+91') {
    candidate = `+91${digits}`;
  } else if (digits.startsWith('00') && digits.length >= 10) {
    candidate = `+${digits.slice(2)}`;
  } else if (digits.length >= 11 && digits.length <= 15) {
    candidate = `+${digits}`;
  } else {
    return null;
  }

  return E164_PHONE_RE.test(candidate) ? candidate : null;
}

/**
 * Masks an email address so raw PII is never stored in Firestore invite records.
 * Example: "priya.sharma@gmail.com" -> "pr•••@gmail.com"
 */
export function maskEmail(email: string): string {
  const norm = normalizeInviteEmail(email);
  if (!norm) return '•••';
  const [local, domain] = norm.split('@');
  const prefix = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return `${prefix}•••@${domain}`.slice(0, 80);
}

/**
 * Masks an E.164 phone number so raw PII is never stored in Firestore invite records.
 * Example: "+919876543210" -> "+91 ••••••3210"
 */
export function maskPhone(e164: string): string {
  const norm = normalizePhoneE164(e164);
  if (!norm) return '•••';
  const digits = norm.slice(1);
  if (digits.length <= 6) return `+•••${digits.slice(-2)}`;
  const last4 = digits.slice(-4);
  const cc = digits.startsWith('91') && digits.length === 12 ? '+91' : `+${digits.slice(0, digits.length - 10)}`;
  const hiddenLen = Math.max(4, Math.min(8, digits.length - cc.length + 1 - 4));
  return `${cc} ${'•'.repeat(hiddenLen)}${last4}`.slice(0, 32);
}

/**
 * Computes lowercase hex SHA-256 using Web Crypto (matching Firestore Rules
 * `hashing.sha256(str).toHexString().lower()`).
 */
export async function sha256Hex(input: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== 'function') {
    throw new Error('Secure hashing (crypto.subtle.digest) is unavailable in this environment.');
  }
  const bytes = new TextEncoder().encode(input);
  const digest = await subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Domain-separated email invite hash: prevents cross-trip hash correlation.
 */
export async function computeEmailInviteTargetHash(tripCode: string, email: string): Promise<string> {
  const code = normalizeTripCode(tripCode);
  const norm = normalizeInviteEmail(email);
  if (!TRIP_CODE_RE.test(code)) throw new Error('Invalid trip code.');
  if (!norm) throw new Error('Enter a valid Google email address.');
  return sha256Hex(`${code}:${norm}`);
}

export async function computeEmailInviteId(tripCode: string, email: string): Promise<string> {
  const hash = await computeEmailInviteTargetHash(tripCode, email);
  return `e_${hash}`;
}

/**
 * Generates a 256-bit CSPRNG secret token for single-use contact-number invite links.
 */
export function generateInviteSecretToken(): string {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== 'function') {
    throw new Error('Secure random generator (crypto.getRandomValues) is unavailable in this environment.');
  }
  const bytes = new Uint8Array(32);
  cryptoObj.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Domain-separated hash for a contact-number invite secret token.
 */
export async function computePhoneInviteTargetHash(tripCode: string, secretToken: string): Promise<string> {
  const code = normalizeTripCode(tripCode);
  const tok = String(secretToken || '').trim().toLowerCase();
  if (!TRIP_CODE_RE.test(code)) throw new Error('Invalid trip code.');
  if (!INVITE_TOKEN_RE.test(tok)) throw new Error('Invalid invite link token.');
  return sha256Hex(`${code}:phone:${tok}`);
}

export async function computePhoneInviteId(tripCode: string, secretToken: string): Promise<string> {
  const hash = await computePhoneInviteTargetHash(tripCode, secretToken);
  return `p_${hash}`;
}

/**
 * Builds an invite URL for a contact-number link with the secret in the URL fragment (`#invite=...`)
 * so it is never transmitted to web servers, proxies, CDN logs, or HTTP Referer headers.
 */
export function buildPhoneInviteUrl(baseOrigin: string, basePath: string, tripCode: string, secretToken: string): string {
  const code = normalizeTripCode(tripCode);
  const tok = String(secretToken || '').trim().toLowerCase();
  if (!TRIP_CODE_RE.test(code) || !INVITE_TOKEN_RE.test(tok)) {
    throw new Error('Invalid trip code or invite token.');
  }
  const safePath = basePath.startsWith('/') ? basePath : `/${basePath}`;
  return `${baseOrigin}${safePath}#invite=${encodeURIComponent(`${code}.${tok}`)}`;
}

/**
 * Builds an invite URL for an allowlisted Google email (trip code only; verified email checked server-side).
 */
export function buildEmailInviteUrl(baseOrigin: string, basePath: string, tripCode: string): string {
  const code = normalizeTripCode(tripCode);
  if (!TRIP_CODE_RE.test(code)) throw new Error('Invalid trip code.');
  const safePath = basePath.startsWith('/') ? basePath : `/${basePath}`;
  return `${baseOrigin}${safePath}?join=${encodeURIComponent(code)}`;
}

export function buildWhatsAppInviteUrl(phoneE164: string, tripTitle: string, inviteUrl: string): string {
  const norm = normalizePhoneE164(phoneE164);
  if (!norm) throw new Error('Enter a valid contact number.');
  const digits = norm.slice(1);
  const safeTitle = String(tripTitle || 'our trip').trim().slice(0, 60);
  const text = `You're invited to collaborate on "${safeTitle}" in Trip Pocket Guide. Sign in with Google to join (single-use private link): ${inviteUrl}`;
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`;
}

export function buildSmsInviteUrl(phoneE164: string, tripTitle: string, inviteUrl: string): string {
  const norm = normalizePhoneE164(phoneE164);
  if (!norm) throw new Error('Enter a valid contact number.');
  const safeTitle = String(tripTitle || 'our trip').trim().slice(0, 60);
  const text = `Join "${safeTitle}" on Trip Pocket Guide (single-use link, sign in with Google): ${inviteUrl}`;
  return `sms:${norm}?body=${encodeURIComponent(text)}`;
}

/**
 * Parses `#invite=<TRIPCODE>.<64-hex-token>` from a URL hash fragment.
 */
export function parseInviteFragment(hash: string): PendingInvitePayload | null {
  const clean = String(hash || '').replace(/^#/, '');
  if (!clean) return null;
  const params = new URLSearchParams(clean);
  const raw = params.get('invite') || '';
  const dotIdx = raw.indexOf('.');
  if (dotIdx <= 0) return null;
  const tripCode = normalizeTripCode(raw.slice(0, dotIdx));
  const secretToken = raw.slice(dotIdx + 1).trim().toLowerCase();
  if (!TRIP_CODE_RE.test(tripCode) || !INVITE_TOKEN_RE.test(secretToken)) return null;
  return { tripCode, secretToken };
}

/**
 * Parses `?join=<TRIPCODE>` from a URL search string.
 */
export function parseJoinSearch(search: string): PendingInvitePayload | null {
  try {
    const params = new URLSearchParams(String(search || ''));
    const code = normalizeTripCode(params.get('join') || '');
    if (!TRIP_CODE_RE.test(code)) return null;
    return { tripCode: code };
  } catch {
    return null;
  }
}

/**
 * Parses user-pasted Join input: accepts a bare trip code, a `?join=` URL, or a `#invite=` fragment link.
 */
export function parseJoinInput(raw: string): PendingInvitePayload | null {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;

  // 1. Direct fragment token (either full URL or bare `#invite=...`)
  const hashIdx = trimmed.indexOf('#');
  if (hashIdx >= 0) {
    const frag = parseInviteFragment(trimmed.slice(hashIdx));
    if (frag) return frag;
  }
  if (/^invite=/i.test(trimmed)) {
    const frag = parseInviteFragment(trimmed);
    if (frag) return frag;
  }

  // 2. Query link (either full URL or `?join=...`)
  const qIdx = trimmed.indexOf('?');
  if (qIdx >= 0) {
    const queryPart = trimmed.slice(qIdx).split('#')[0];
    const fromQuery = parseJoinSearch(queryPart);
    if (fromQuery) return fromQuery;
  }
  if (/^join=/i.test(trimmed)) {
    const fromQuery = parseJoinSearch(`?${trimmed}`);
    if (fromQuery) return fromQuery;
  }

  // 3. Bare `CODE.TOKEN` format
  const dotIdx = trimmed.indexOf('.');
  if (dotIdx > 0 && !trimmed.includes(' ') && !trimmed.includes('/')) {
    const code = normalizeTripCode(trimmed.slice(0, dotIdx));
    const tok = trimmed.slice(dotIdx + 1).trim().toLowerCase();
    if (TRIP_CODE_RE.test(code) && INVITE_TOKEN_RE.test(tok)) {
      return { tripCode: code, secretToken: tok };
    }
  }

  // 4. Bare trip code (must not be a URL or arbitrary query string)
  if (/[:/?#=&\s]/.test(trimmed)) return null;
  const code = normalizeTripCode(trimmed);
  if (TRIP_CODE_RE.test(code)) {
    return { tripCode: code };
  }
  return null;
}

export function sanitizeInviteLabel(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 40);
}

function toMs(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (val && typeof val === 'object') {
    const obj = val as { toMillis?: () => number; seconds?: number };
    if (typeof obj.toMillis === 'function') return obj.toMillis();
    if (typeof obj.seconds === 'number') return obj.seconds * 1000;
  }
  return 0;
}

export function sanitizeInviteDoc(id: string, raw: unknown): TripInviteRecord | null {
  if (!INVITE_ID_RE.test(id) || !raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, unknown>;
  const kind: InviteKind | null = d.kind === 'email' || d.kind === 'phone' ? d.kind : null;
  const status: InviteStatus | null =
    d.status === 'pending' || d.status === 'accepted' || d.status === 'revoked' ? d.status : null;
  if (!kind || !status) return null;
  if (typeof d.targetHash !== 'string' || !INVITE_TOKEN_RE.test(d.targetHash)) return null;
  if (id !== `${kind === 'email' ? 'e' : 'p'}_${d.targetHash}`) return null;

  return {
    id,
    kind,
    targetHash: d.targetHash,
    displayHint: typeof d.displayHint === 'string' ? d.displayHint.slice(0, 80) : '•••',
    label: typeof d.label === 'string' ? d.label.slice(0, 40) : '',
    status,
    createdByUid: typeof d.createdByUid === 'string' ? d.createdByUid.slice(0, 128) : '',
    acceptedByUid: typeof d.acceptedByUid === 'string' ? d.acceptedByUid.slice(0, 128) : '',
    createdAtMs: toMs(d.createdAt),
    expiresAtMs: toMs(d.expiresAt),
  };
}

/**
 * Builds a free mailto: invite request URL so organizers can email a pending
 * Google invite directly from their mail app (zero paid SMTP backend required).
 */
export function buildEmailInviteMailtoUrl(
  email: string,
  tripTitle: string,
  shareUrl: string,
  tripCode: string
): string {
  const cleanEmail = normalizeInviteEmail(email) || '';
  const cleanTitle = String(tripTitle || 'our trip').trim().slice(0, 80) || 'our trip';
  const cleanCode = normalizeTripCode(tripCode);
  const subject = `Join "${cleanTitle}" on Trip Pocket Guide`;
  const body =
    `Hi!\n\n` +
    `You're invited to join "${cleanTitle}" on Trip Pocket Guide.\n\n` +
    `Open this link and sign in with this exact Google account (${cleanEmail || 'your invited email'}) to confirm and join:\n` +
    `${shareUrl}\n\n` +
    (cleanCode ? `Trip code: ${cleanCode}\n\n` : '') +
    `Your spot stays Pending until you confirm and join.`;
  return `mailto:${encodeURIComponent(cleanEmail)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

interface MiniStorageAdapter {
  get: (key: string) => string | null;
  set: (key: string, value: string) => void;
}

const MAX_SUGGESTED_EMAILS = 20;

export function suggestedEmailsStorageKey(ownerUid: string): string {
  const cleanUid = String(ownerUid || 'anon').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128) || 'anon';
  return `${SUGGESTED_EMAILS_KEY_PREFIX}${cleanUid}`;
}

export function loadSuggestedEmails(storage: MiniStorageAdapter, ownerUid: string): string[] {
  try {
    const raw = storage.get(suggestedEmailsStorageKey(ownerUid));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      const norm = normalizeInviteEmail(typeof item === 'string' ? item : '');
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        out.push(norm);
      }
      if (out.length >= MAX_SUGGESTED_EMAILS) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function saveSuggestedEmail(storage: MiniStorageAdapter, ownerUid: string, rawEmail: string): string[] {
  const norm = normalizeInviteEmail(rawEmail);
  const current = loadSuggestedEmails(storage, ownerUid);
  if (!norm) return current;
  const next = [norm, ...current.filter((e) => e !== norm)].slice(0, MAX_SUGGESTED_EMAILS);
  try {
    storage.set(suggestedEmailsStorageKey(ownerUid), JSON.stringify(next));
  } catch {
    /* ignore quota errors */
  }
  return next;
}

export function removeSuggestedEmail(storage: MiniStorageAdapter, ownerUid: string, rawEmail: string): string[] {
  const norm = normalizeInviteEmail(rawEmail);
  const current = loadSuggestedEmails(storage, ownerUid);
  if (!norm) return current;
  const next = current.filter((e) => e !== norm);
  try {
    storage.set(suggestedEmailsStorageKey(ownerUid), JSON.stringify(next));
  } catch {
    /* ignore quota errors */
  }
  return next;
}
