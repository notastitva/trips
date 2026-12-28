import { TRIP_CODE_RE, normalizeTripCode } from './stateSchema.ts';

export type InviteKind = 'email';
export type InviteStatus = 'pending' | 'accepted' | 'declined' | 'revoked';

export const INVITE_ID_RE = /^e_[a-f0-9]{64}$/;
export const INVITE_TOKEN_RE = /^[a-f0-9]{64}$/;
export const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,63}$/;
export const INVITE_DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const INVITE_MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const MAX_PENDING_INVITES = 30;
export const MAX_GROUP_MEMBERS = 12;
export const SUGGESTED_EMAILS_KEY_PREFIX = 'tpg_suggested_emails_v1_';
export const SENT_INVITE_DRAFTS_KEY_PREFIX = 'tpg_invite_drafts_v1_';
export const INBOX_EMAIL_HASH_PREFIX = 'tpg-inbox-v1:';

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

export interface InboxInviteRecord {
  tripCode: string;
  inviteId: string;
  tripTitle: string;
  ownerDisplayName: string;
  dateLabel: string;
  status: InviteStatus;
  createdAtMs: number;
  expiresAtMs: number;
  updatedAtMs: number;
}

export interface SentInviteDraft {
  email: string;
  inboxHash: string;
  emailSent?: boolean;
  emailReason?: string;
  savedAtMs: number;
}

export interface PendingInvitePayload {
  tripCode: string;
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
 * Domain-separated global inbox email hash matching Firestore Rules
 * `hashing.sha256('tpg-inbox-v1:' + email.lower()).toHexString().lower()`.
 * Distinct prefix from per-trip `e_<sha256(tripCode:email)>`.
 */
export async function computeInboxEmailHash(email: string): Promise<string> {
  const norm = normalizeInviteEmail(email);
  if (!norm) throw new Error('Enter a valid Google email address.');
  return sha256Hex(`${INBOX_EMAIL_HASH_PREFIX}${norm}`);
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
 * Parses user-pasted Join input: accepts a bare trip code or a `?join=` URL.
 */
export function parseJoinInput(raw: string): PendingInvitePayload | null {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;

  // 1. Query link (either full URL or `?join=...`)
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

  // 2. Bare trip code (must not be a URL or arbitrary query/fragment string)
  if (/[:/?#=&.\s]/.test(trimmed)) return null;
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
  const status: InviteStatus | null =
    d.status === 'pending' || d.status === 'accepted' || d.status === 'declined' || d.status === 'revoked'
      ? d.status
      : null;
  if (d.kind !== 'email' || !status) return null;
  if (typeof d.targetHash !== 'string' || !INVITE_TOKEN_RE.test(d.targetHash)) return null;
  if (id !== `e_${d.targetHash}`) return null;

  return {
    id,
    kind: 'email',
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

export function sanitizeInboxInviteDoc(tripCode: string, raw: unknown): InboxInviteRecord | null {
  const cleanCode = normalizeTripCode(tripCode);
  if (!TRIP_CODE_RE.test(cleanCode) || !raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, unknown>;
  if (normalizeTripCode(typeof d.tripCode === 'string' ? d.tripCode : '') !== cleanCode) return null;
  const inviteId = typeof d.inviteId === 'string' ? d.inviteId : '';
  if (!/^e_[a-f0-9]{64}$/.test(inviteId)) return null;
  const status: InviteStatus | null =
    d.status === 'pending' || d.status === 'accepted' || d.status === 'declined' || d.status === 'revoked'
      ? d.status
      : null;
  if (!status) return null;
  const tripTitle = typeof d.tripTitle === 'string' ? d.tripTitle.trim().slice(0, 100) : '';
  const ownerDisplayName = typeof d.ownerDisplayName === 'string' ? d.ownerDisplayName.trim().slice(0, 80) : '';
  if (!tripTitle || !ownerDisplayName) return null;
  return {
    tripCode: cleanCode,
    inviteId,
    tripTitle,
    ownerDisplayName,
    dateLabel: typeof d.dateLabel === 'string' ? d.dateLabel.trim().slice(0, 80) : '',
    status,
    createdAtMs: toMs(d.createdAt),
    expiresAtMs: toMs(d.expiresAt),
    updatedAtMs: toMs(d.updatedAt),
  };
}

export function canResendPendingInvite(inv: TripInviteRecord, nowMs = Date.now()): boolean {
  if (inv.kind !== 'email') return false;
  if (inv.status === 'pending' && inv.expiresAtMs > nowMs) return true;
  return false;
}

export function canReissueInvite(inv: TripInviteRecord, nowMs = Date.now()): boolean {
  if (inv.kind !== 'email') return false;
  if (inv.status === 'declined' || inv.status === 'revoked') return true;
  return inv.status === 'pending' && inv.expiresAtMs > 0 && inv.expiresAtMs <= nowMs;
}

export function isInviteAlreadyActiveMember(inv: TripInviteRecord | undefined, memberUids: string[]): boolean {
  if (!inv || inv.status !== 'accepted' || !inv.acceptedByUid) return false;
  return memberUids.includes(inv.acceptedByUid);
}

/**
 * Builds a free mailto: invite request URL so organizers can email a pending
 * Google invite directly from their mail app (fallback when automated SMTP/API is unset).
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
    `You can also open the app and check "Invitations for You" after signing in with Google.\n` +
    (cleanCode ? `Trip code: ${cleanCode}\n\n` : '') +
    `Your spot stays Pending until you confirm and join.`;
  return `mailto:${encodeURIComponent(cleanEmail)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

interface MiniStorageAdapter {
  get: (key: string) => string | null;
  set: (key: string, value: string) => void;
  remove?: (key: string) => void;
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

export function sentInviteDraftsStorageKey(ownerUid: string, tripCode: string): string {
  const cleanUid = String(ownerUid || 'anon').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128) || 'anon';
  const cleanCode = normalizeTripCode(tripCode).replace(/[^A-Z0-9-]/g, '').slice(0, 32) || 'LOCAL';
  return `${SENT_INVITE_DRAFTS_KEY_PREFIX}${cleanUid}_${cleanCode}`;
}

export function loadSentInviteDrafts(
  storage: MiniStorageAdapter,
  ownerUid: string,
  tripCode: string
): Record<string, SentInviteDraft> {
  if (!ownerUid || !tripCode) return {};
  try {
    const raw = storage.get(sentInviteDraftsStorageKey(ownerUid, tripCode));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, SentInviteDraft> = {};
    for (const [invId, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (!/^e_[a-f0-9]{64}$/.test(invId) || !val || typeof val !== 'object') continue;
      const obj = val as Record<string, unknown>;
      const email = normalizeInviteEmail(typeof obj.email === 'string' ? obj.email : '');
      const inboxHash = typeof obj.inboxHash === 'string' && INVITE_TOKEN_RE.test(obj.inboxHash) ? obj.inboxHash : '';
      if (!email) continue;
      out[invId] = {
        email,
        inboxHash,
        ...(obj.emailSent === true ? { emailSent: true } : {}),
        ...(typeof obj.emailReason === 'string' && /^[a-z_]{1,40}$/.test(obj.emailReason)
          ? { emailReason: obj.emailReason }
          : {}),
        savedAtMs: typeof obj.savedAtMs === 'number' && Number.isFinite(obj.savedAtMs) ? obj.savedAtMs : 0,
      };
    }
    return out;
  } catch {
    return {};
  }
}

export function saveSentInviteDraft(
  storage: MiniStorageAdapter,
  ownerUid: string,
  tripCode: string,
  inviteId: string,
  draft: SentInviteDraft
): Record<string, SentInviteDraft> {
  const current = loadSentInviteDrafts(storage, ownerUid, tripCode);
  const email = normalizeInviteEmail(draft.email);
  if (!ownerUid || !tripCode || !/^e_[a-f0-9]{64}$/.test(inviteId) || !email) return current;
  const next: Record<string, SentInviteDraft> = {
    ...current,
    [inviteId]: {
      email,
      inboxHash: INVITE_TOKEN_RE.test(draft.inboxHash) ? draft.inboxHash : '',
      ...(draft.emailSent === true ? { emailSent: true } : {}),
      ...(typeof draft.emailReason === 'string' && /^[a-z_]{1,40}$/.test(draft.emailReason)
        ? { emailReason: draft.emailReason }
        : {}),
      savedAtMs: draft.savedAtMs || Date.now(),
    },
  };
  try {
    storage.set(sentInviteDraftsStorageKey(ownerUid, tripCode), JSON.stringify(next));
  } catch {
    /* ignore quota errors */
  }
  return next;
}

export function removeSentInviteDraft(
  storage: MiniStorageAdapter,
  ownerUid: string,
  tripCode: string,
  inviteId: string
): Record<string, SentInviteDraft> {
  const current = loadSentInviteDrafts(storage, ownerUid, tripCode);
  if (!current[inviteId]) return current;
  const next = { ...current };
  delete next[inviteId];
  try {
    if (Object.keys(next).length) {
      storage.set(sentInviteDraftsStorageKey(ownerUid, tripCode), JSON.stringify(next));
    } else if (storage.remove) {
      storage.remove(sentInviteDraftsStorageKey(ownerUid, tripCode));
    } else {
      storage.set(sentInviteDraftsStorageKey(ownerUid, tripCode), '{}');
    }
  } catch {
    /* ignore quota errors */
  }
  return next;
}

export function clearTripSentInviteDrafts(storage: MiniStorageAdapter, ownerUid: string, tripCode: string): void {
  if (!ownerUid || !tripCode) return;
  const key = sentInviteDraftsStorageKey(ownerUid, tripCode);
  try {
    if (storage.remove) storage.remove(key);
    else storage.set(key, '{}');
  } catch {
    /* ignore */
  }
}
