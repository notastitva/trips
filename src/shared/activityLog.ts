export type ActivityCategory = 'people' | 'expenses' | 'plan' | 'conflicts' | 'sync';

export interface ActivityEvent {
  id: string;
  category: ActivityCategory;
  action: string;
  summary: string;
  detail: string;
  actorUid: string;
  actorName: string;
  createdAtMs: number;
}

const VALID_CATEGORIES = new Set<string>(['people', 'expenses', 'plan', 'conflicts', 'sync']);
const SAFE_EVENT_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;
const SAFE_ACTION_RE = /^[a-z0-9_]{1,48}$/;
const RAW_EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

/**
 * Strips raw email addresses from activity text so zero unmasked email PII
 * is ever written to Firestore /activityLog.
 */
export function scrubActivityText(raw: string, maxLen: number): string {
  const cleaned = String(raw || '')
    .replace(RAW_EMAIL_RE, (match) => {
      const [local, domain] = match.split('@');
      const prefix = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
      return `${prefix}•••@${domain}`;
    })
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, maxLen);
}

export function makeActivityEventId(): string {
  let rand = '';
  try {
    const buf = new Uint8Array(6);
    globalThis.crypto.getRandomValues(buf);
    rand = Array.from(buf)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    rand = Math.random().toString(16).slice(2, 14);
  }
  return `act_${Date.now().toString(36)}_${rand}`;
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

export function sanitizeActivityEventDoc(id: string, raw: unknown): ActivityEvent | null {
  if (!SAFE_EVENT_ID_RE.test(id) || !raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, unknown>;
  const category =
    typeof d.category === 'string' && VALID_CATEGORIES.has(d.category)
      ? (d.category as ActivityCategory)
      : null;
  const action = typeof d.action === 'string' && SAFE_ACTION_RE.test(d.action) ? d.action : '';
  const summary = scrubActivityText(typeof d.summary === 'string' ? d.summary : '', 160);
  const actorUid = typeof d.actorUid === 'string' ? d.actorUid.trim().slice(0, 128) : '';
  const actorName = scrubActivityText(typeof d.actorName === 'string' ? d.actorName : '', 80) || 'Member';
  if (!category || !action || !summary || !actorUid) return null;

  return {
    id,
    category,
    action,
    summary,
    detail: scrubActivityText(typeof d.detail === 'string' ? d.detail : '', 180),
    actorUid,
    actorName,
    createdAtMs: toMs(d.createdAt),
  };
}

export function filterActivityEvents(
  events: ActivityEvent[],
  filter: 'all' | ActivityCategory
): ActivityEvent[] {
  if (filter === 'all') return events;
  return events.filter((e) => e.category === filter);
}

export function formatActivityTimestamp(ms: number): string {
  if (!ms || !Number.isFinite(ms)) return '';
  try {
    return new Date(ms).toLocaleString('en-IN', {
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

export function categoryLabel(category: ActivityCategory): string {
  if (category === 'people') return 'People';
  if (category === 'expenses') return 'Expense';
  if (category === 'plan') return 'Plan';
  if (category === 'conflicts') return 'Conflict';
  return 'Sync';
}
