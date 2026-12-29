import type { TripDefinition, TripProgress } from './tripModel.ts';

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

export interface TripLabelLookup {
  stops: Map<string, { title: string; day: number }>;
  checklistItems: Map<string, { text: string; day?: number }>;
  walletFields: Map<string, string>;
  stays: Map<string, string>;
  paymentBuckets: Map<string, string>;
  travelers: Map<string, string>;
  packingItems: Map<string, string>;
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

export function formatActivityTimeOnly(ms: number): string {
  if (!ms || !Number.isFinite(ms)) return '';
  try {
    return new Date(ms).toLocaleTimeString('en-IN', {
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

export function actorInitials(name: string): string {
  const parts = String(name || 'M')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!parts.length) return 'M';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0] || ''}${parts[parts.length - 1][0] || ''}`.toUpperCase();
}

function truncateLabel(raw: string, max = 52): string {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

function humanizeSnakeKey(raw: string): string {
  const key = String(raw || '').trim();
  if (!key) return '';
  if (/^d\d+[_-]s\d+$/i.test(key)) return '';
  if (/^(cs|cp|st|ex|tr|lg|bk|item|chk|ms|pk|fl)_[a-z0-9]+$/i.test(key)) return '';
  return key
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

/**
 * Builds an in-memory ID -> human-readable label map from a TripDefinition and
 * optional TripProgress (custom stops / custom packing items).
 */
export function buildTripLabelLookup(
  plan: TripDefinition | null | undefined,
  progress?: Partial<Pick<TripProgress, 'customStops' | 'customPacking'>> | null
): TripLabelLookup {
  const stops = new Map<string, { title: string; day: number }>();
  const checklistItems = new Map<string, { text: string; day?: number }>();
  const walletFields = new Map<string, string>();
  const stays = new Map<string, string>();
  const paymentBuckets = new Map<string, string>();
  const travelers = new Map<string, string>();
  const packingItems = new Map<string, string>();

  if (plan) {
    for (const d of plan.days || []) {
      for (const s of d.stops || []) {
        if (s.id && s.title) stops.set(s.id, { title: truncateLabel(s.title), day: d.day });
      }
      for (const item of d.checklist || []) {
        if (item.id && item.text) checklistItems.set(item.id, { text: truncateLabel(item.text), day: d.day });
      }
    }
    for (const phase of plan.phaseChecklists || []) {
      for (const grp of phase.groups || []) {
        for (const item of grp.items || []) {
          if (!item.id || !item.text) continue;
          if (item.checkType === 'packing') {
            packingItems.set(item.id, truncateLabel(item.text));
          } else {
            checklistItems.set(item.id, { text: truncateLabel(item.text), day: item.day });
          }
        }
      }
    }
    for (const wf of plan.walletFields || []) {
      if (wf.key && wf.label) walletFields.set(wf.key, truncateLabel(wf.label, 42));
    }
    for (const ef of plan.emergencyFields || []) {
      if (ef.key && ef.label) walletFields.set(ef.key, truncateLabel(ef.label, 42));
    }
    for (const st of plan.stays || []) {
      if (st.id && st.title) stays.set(st.id, truncateLabel(st.title, 42));
    }
    for (const pb of plan.paymentBuckets || []) {
      if (pb.id && pb.label) paymentBuckets.set(pb.id, truncateLabel(pb.label, 32));
    }
    for (const tr of plan.travelers || []) {
      if (tr.id && tr.name) travelers.set(tr.id, truncateLabel(tr.name, 36));
    }
  }

  for (const cs of progress?.customStops || []) {
    if (cs.id && cs.title) stops.set(cs.id, { title: truncateLabel(cs.title), day: cs.day ?? 0 });
  }
  for (const cp of progress?.customPacking || []) {
    if (cp.id && cp.text) packingItems.set(cp.id, truncateLabel(cp.text));
  }

  return { stops, checklistItems, walletFields, stays, paymentBuckets, travelers, packingItems };
}

function formatStopRef(key: string, lookup: TripLabelLookup): string {
  const stop = lookup.stops.get(key);
  if (stop) return stop.day > 0 ? `${stop.title} (Day ${stop.day})` : stop.title;
  const m = /^d(\d+)_s\d+$/i.exec(key);
  if (m) return `a Day ${m[1]} stop`;
  return 'a stop';
}

function formatChecklistRef(key: string, lookup: TripLabelLookup): string {
  const item = lookup.checklistItems.get(key);
  if (item) return `"${item.text}"`;
  const m = /^d(\d+)_/i.exec(key);
  if (m) return `a Day ${m[1]} checklist item`;
  return 'a checklist item';
}

function formatPackingRef(key: string, lookup: TripLabelLookup): string {
  const text = lookup.packingItems.get(key);
  if (text) return `"${text}"`;
  return 'a packing item';
}

function formatWalletRef(key: string, lookup: TripLabelLookup): string {
  const label = lookup.walletFields.get(key);
  if (label) return label;
  const nice = humanizeSnakeKey(key);
  return nice ? nice : 'a booking detail';
}

/**
 * Generates concise, natural-language activity text for progress subcollection diffs.
 * Avoids exposing raw Firestore document IDs or keys like `d2_s1` or `hotel_pin`.
 */
export function describeProgressActivity(
  sub: string,
  val: Record<string, unknown> | undefined,
  prevVal: Record<string, unknown> | undefined,
  lookup: TripLabelLookup,
  op: 'add' | 'update' | 'remove'
): string {
  const doc = val || prevVal || {};

  if (sub === 'stopNotes') {
    const stopId = String(doc.stopId || '');
    const target = stopId ? formatStopRef(stopId, lookup) : 'a stop';
    if (op === 'remove') return `Cleared note on ${target}`;
    return op === 'add' ? `Added note on ${target}` : `Updated note on ${target}`;
  }

  if (sub === 'wallet') {
    const fieldKey = String(doc.fieldKey || '');
    const label = formatWalletRef(fieldKey, lookup);
    if (op === 'remove') return `Cleared ${label}`;
    return op === 'add' ? `Added ${label}` : `Updated ${label}`;
  }

  if (sub === 'customStops') {
    const title = truncateLabel(String(doc.title || '')) || 'custom stop';
    const day = Number(doc.day);
    const daySuffix = Number.isFinite(day) && day > 0 ? ` (Day ${day})` : '';
    if (op === 'remove') return `Removed custom stop "${title}"${daySuffix}`;
    return op === 'add' ? `Added stop "${title}"${daySuffix}` : `Updated stop "${title}"${daySuffix}`;
  }

  if (sub === 'customPacking') {
    const text = truncateLabel(String(doc.text || doc.label || '')) || 'item';
    if (op === 'remove') return `Removed packing item "${text}"`;
    return op === 'add' ? `Added packing item "${text}"` : `Updated packing item "${text}"`;
  }

  if (sub === 'progressFlags') {
    const kind = String(doc.kind || doc.flagKind || '');
    const key = String(doc.key || '');
    const boolVal = op === 'remove' ? false : typeof doc.boolVal === 'boolean' ? doc.boolVal : true;

    if (kind === 'checked_stop') {
      const target = formatStopRef(key, lookup);
      return boolVal ? `Checked off ${target}` : `Unchecked ${target}`;
    }
    if (kind === 'skipped_stop') {
      const target = formatStopRef(key, lookup);
      return boolVal ? `Skipped ${target}` : `Restored ${target}`;
    }
    if (kind === 'stop_order') {
      const dayNum = Number(key);
      return Number.isFinite(dayNum) && dayNum > 0
        ? `Reordered stops on Day ${dayNum}`
        : 'Reordered itinerary stops';
    }
    if (kind === 'checked_packing') {
      const target = formatPackingRef(key, lookup);
      return boolVal ? `Packed ${target}` : `Unpacked ${target}`;
    }
    if (kind === 'checked_day_item' || kind === 'checked_master') {
      const target = formatChecklistRef(key, lookup);
      return boolVal ? `Completed ${target}` : `Unchecked ${target}`;
    }
    if (kind === 'stay_tier') {
      const stayName = lookup.stays.get(key) || humanizeSnakeKey(key) || 'stay';
      const tier = truncateLabel(String(doc.strVal || ''), 28);
      if (op === 'remove') return `Cleared stay tier for ${stayName}`;
      return tier ? `Selected ${tier} for ${stayName}` : `Updated stay tier for ${stayName}`;
    }
    if (kind === 'payment_mode') {
      const bucket = lookup.paymentBuckets.get(String(doc.strVal || ''));
      const stopName = lookup.stops.get(key)?.title;
      if (op === 'remove') return stopName ? `Cleared payment method for ${stopName}` : 'Cleared a payment method';
      return stopName
        ? `Set payment method${bucket ? ` (${bucket})` : ''} for ${stopName}`
        : `Updated payment method${bucket ? ` to ${bucket}` : ''}`;
    }
    return op === 'remove' ? 'Updated trip progress' : 'Updated trip progress';
  }

  return op === 'remove' ? 'Removed trip update' : 'Updated trip plan';
}

/**
 * Rewrites legacy robotic activity/outbox summaries (e.g. "Added stop check (d2_s1)")
 * into natural language at render time so older already-stored rows look clean too.
 */
export function humanizeActivitySummary(summary: string, lookup: TripLabelLookup): string {
  const raw = String(summary || '').trim();
  if (!raw) return '';

  // Legacy progressFlags: "(Added|Updated|Removed) <kind> (<key>)" or bare "<kind> (<key>)"
  const stopCheckMatch = /^(?:(Added|Updated|Removed)\s+)?stop check\s*\(([^)]+)\)$/i.exec(raw);
  if (stopCheckMatch) {
    const verb = (stopCheckMatch[1] || 'Added').toLowerCase();
    const target = formatStopRef(stopCheckMatch[2].trim(), lookup);
    if (verb === 'removed') return `Unchecked ${target}`;
    return verb === 'updated' ? `Updated ${target}` : `Checked off ${target}`;
  }

  const stopSkipMatch = /^(?:(Added|Updated|Removed)\s+)?stop skip\s*\(([^)]+)\)$/i.exec(raw);
  if (stopSkipMatch) {
    const verb = (stopSkipMatch[1] || 'Added').toLowerCase();
    const target = formatStopRef(stopSkipMatch[2].trim(), lookup);
    return verb === 'removed' ? `Restored ${target}` : `Skipped ${target}`;
  }

  const stopOrderMatch = /^(?:(Added|Updated|Removed)\s+)?stop order\s*\(([^)]+)\)$/i.exec(raw);
  if (stopOrderMatch) {
    const dayNum = Number(stopOrderMatch[2].trim());
    return Number.isFinite(dayNum) && dayNum > 0
      ? `Reordered stops on Day ${dayNum}`
      : 'Reordered itinerary stops';
  }

  const stopNoteMatch = /^(?:(Added|Updated|Removed)\s+)?stop note\s*\(([^)]+)\)$/i.exec(raw);
  if (stopNoteMatch) {
    const verb = (stopNoteMatch[1] || 'Updated').toLowerCase();
    const target = formatStopRef(stopNoteMatch[2].trim(), lookup);
    if (verb === 'removed') return `Cleared note on ${target}`;
    return verb === 'added' ? `Added note on ${target}` : `Updated note on ${target}`;
  }

  const bookingRefMatch = /^(?:(Added|Updated|Removed)\s+)?booking ref\s*\(([^)]+)\)$/i.exec(raw);
  if (bookingRefMatch) {
    const verb = (bookingRefMatch[1] || 'Updated').toLowerCase();
    const label = formatWalletRef(bookingRefMatch[2].trim(), lookup);
    if (verb === 'removed') return `Cleared ${label}`;
    return verb === 'added' ? `Added ${label}` : `Updated ${label}`;
  }

  const packingCheckMatch = /^(?:(Added|Updated|Removed)\s+)?packing check\s*\(([^)]+)\)$/i.exec(raw);
  if (packingCheckMatch) {
    const verb = (packingCheckMatch[1] || 'Added').toLowerCase();
    const target = formatPackingRef(packingCheckMatch[2].trim(), lookup);
    return verb === 'removed' ? `Unpacked ${target}` : `Packed ${target}`;
  }

  const checklistMatch = /^(?:(Added|Updated|Removed)\s+)?checked (?:day item|master)\s*\(([^)]+)\)$/i.exec(raw);
  if (checklistMatch) {
    const verb = (checklistMatch[1] || 'Added').toLowerCase();
    const target = formatChecklistRef(checklistMatch[2].trim(), lookup);
    return verb === 'removed' ? `Unchecked ${target}` : `Completed ${target}`;
  }

  const stayTierMatch = /^(?:(Added|Updated|Removed)\s+)?stay tier\s*\(([^)]+)\)$/i.exec(raw);
  if (stayTierMatch) {
    const stayName = lookup.stays.get(stayTierMatch[2].trim()) || humanizeSnakeKey(stayTierMatch[2].trim()) || 'stay';
    return `Updated stay tier for ${stayName}`;
  }

  const paymentModeMatch = /^(?:(Added|Updated|Removed)\s+)?payment mode\s*\(([^)]+)\)$/i.exec(raw);
  if (paymentModeMatch) {
    const stopName = lookup.stops.get(paymentModeMatch[2].trim())?.title;
    return stopName ? `Updated payment method for ${stopName}` : 'Updated payment method';
  }

  const bareCustomStop = /^custom stop\s+"(.+)"$/i.exec(raw);
  if (bareCustomStop) return `Added stop "${bareCustomStop[1]}"`;

  const barePackingItem = /^packing item\s+"(.+)"$/i.exec(raw);
  if (barePackingItem) return `Added packing item "${barePackingItem[1]}"`;

  // Also strip trailing raw "(d2_s1)" style parentheticals if any other pattern slips through
  return raw.replace(/\s*\(d\d+_s\d+\)/gi, '').trim();
}

export function humanizeOutboxSubLabel(opType: string, targetCollection: string): string {
  const col = String(targetCollection || '').trim();
  const isDel = opType === 'delete';
  if (col === 'expenses') return isDel ? 'Expense removal' : 'Expense';
  if (col === 'settlements') return isDel ? 'Settlement undo' : 'Settlement';
  if (col === 'stopNotes') return isDel ? 'Note cleared' : 'Stop note';
  if (col === 'wallet') return isDel ? 'Booking ref cleared' : 'Booking reference';
  if (col === 'customStops') return isDel ? 'Custom stop removed' : 'Custom stop';
  if (col === 'customPacking') return isDel ? 'Packing item removed' : 'Packing item';
  if (col === 'progressFlags') return 'Trip progress';
  if (col === 'meta/progress') return 'Budget & settings';
  if (col === 'meta/plan' || col === 'planEntries' || col === 'planStops') return 'Itinerary plan';
  return isDel ? 'Removal' : 'Trip update';
}

export interface ActivityDateGroup {
  label: string;
  events: ActivityEvent[];
}

function dayStartMs(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/**
 * Groups activity events by calendar date in local time: Today, Yesterday, or "28 Dec".
 */
export function groupEventsByDate(events: ActivityEvent[], nowMs = Date.now()): ActivityDateGroup[] {
  const todayStart = dayStartMs(nowMs);
  const yesterdayStart = todayStart - 86_400_000;
  const groups: ActivityDateGroup[] = [];
  const byLabel = new Map<string, ActivityDateGroup>();

  for (const ev of events) {
    let label = 'Earlier';
    if (ev.createdAtMs && Number.isFinite(ev.createdAtMs)) {
      const evDay = dayStartMs(ev.createdAtMs);
      if (evDay === todayStart) label = 'Today';
      else if (evDay === yesterdayStart) label = 'Yesterday';
      else {
        const nowYear = new Date(nowMs).getFullYear();
        const evYear = new Date(ev.createdAtMs).getFullYear();
        try {
          label = new Date(ev.createdAtMs).toLocaleDateString('en-IN', {
            day: 'numeric',
            month: 'short',
            ...(evYear !== nowYear ? { year: 'numeric' } : {}),
          });
        } catch {
          label = 'Earlier';
        }
      }
    }
    let grp = byLabel.get(label);
    if (!grp) {
      grp = { label, events: [] };
      byLabel.set(label, grp);
      groups.push(grp);
    }
    grp.events.push(ev);
  }
  return groups;
}

