import {
  DEFAULT_BUDGET_CAP,
  MAX_TRIP_DAYS,
  sanitizeTripDefinition,
  type BookingItem,
  type ExperienceFilter,
  type PaymentBucket,
  type PhaseChecklist,
  type SpendCategory,
  type StayItem,
  type Traveler,
  type TripDay,
  type TripDefinition,
  type TripLeg,
  type TripMilestone,
  type TripPace,
  type TripProgress,
  type TripRule,
  type TripStop,
  type WalletFieldSpec,
} from './tripModel.ts';

export const TRIP_DATA_SUBCOLLECTIONS = [
  'expenses',
  'settlements',
  'invites',
  'changeRequests',
  'activityLog',
  'planEntries',
  'planStops',
  'stopNotes',
  'wallet',
  'customStops',
  'customPacking',
  'progressFlags',
] as const;

const SAFE_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export function toSafeDocId(prefix: string, raw: string): string {
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || 'item';
  const body = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 100);
  const candidate = body ? `${cleanPrefix}_${body}` : `${cleanPrefix}_x`;
  return candidate.slice(0, 128);
}

function clampStr(v: unknown, max: number): string {
  return String(v == null ? '' : v).trim().slice(0, max);
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function clampStrList(raw: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((s) => clampStr(s, maxLen))
    .filter(Boolean)
    .slice(0, maxItems);
}

export interface PlanCoreDoc {
  id: string;
  schemaVersion: 3;
  title: string;
  shortTitle: string;
  dateLabel: string;
  startDate: string;
  endDate: string;
  totalDays: number;
  defaultBudgetCap: number;
  defaultCashBuffer: string;
  weatherBackupNote: string;
  calendarName: string;
  calendarProdId: string;
  calendarUidPrefix: string;
  pace: TripPace;
  vibes: string[];
  mustDos: string;
  constraints: string;
  createdAt: number;
  updatedAt: number;
}

export type PlanEntryKind =
  | 'traveler'
  | 'leg'
  | 'booking'
  | 'stay'
  | 'day'
  | 'rule'
  | 'milestone'
  | 'checklist_phase'
  | 'filter'
  | 'payment_bucket'
  | 'spend_category'
  | 'wallet_field'
  | 'emergency_field'
  | 'leg_note';

export interface PlanEntryDoc {
  id: string;
  kind: PlanEntryKind;
  sortOrder: number;
  payloadJson: string;
}

export interface PlanStopDoc {
  id: string;
  day: number;
  sortOrder: number;
  slot: 'Morning' | 'Afternoon' | 'Evening' | 'Night';
  time: string;
  title: string;
  desc: string;
  highlights: string[];
  tags: string[];
  mapLabels: string[];
  mapQueries: string[];
  est: number;
  estNote: string;
  transitAfter: string;
  bookingId: string;
  legId: string;
  isCustom: boolean;
}

export interface ProgressCoreDoc {
  version: number;
  activeDay: number;
  budgetCap: number;
  cashBuffer: string;
}

export interface StopNoteDoc {
  stopId: string;
  note: string;
}

export interface WalletEntryDoc {
  fieldKey: string;
  value: string;
}

export interface CustomStopDoc {
  id: string;
  day: number;
  slot: 'Morning' | 'Afternoon' | 'Evening' | 'Night';
  time: string;
  title: string;
  desc: string;
  highlights: string[];
  tags: string[];
  mapQuery: string;
  est: number;
  estNote: string;
  transitAfter: string;
  legId: string;
}

export interface CustomPackingDoc {
  id: string;
  text: string;
  phase: 'pre' | 'mid' | 'end';
}

export type ProgressFlagKind =
  | 'stay_tier'
  | 'checked_stop'
  | 'checked_day_item'
  | 'checked_master'
  | 'checked_packing'
  | 'payment_mode'
  | 'skipped_stop'
  | 'stop_order';

export interface ProgressFlagDoc {
  id: string;
  kind: ProgressFlagKind;
  key: string;
  boolVal: boolean;
  strVal: string;
  orderCsv: string;
}

const VALID_SLOTS = new Set(['Morning', 'Afternoon', 'Evening', 'Night']);
const EPOCH_MIN = 1577836800000;
const EPOCH_MAX = 4102444800000;

function safeEpochMs(v: unknown): number {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < EPOCH_MIN || n > EPOCH_MAX) {
    return Math.max(EPOCH_MIN, Math.min(EPOCH_MAX, Date.now()));
  }
  return n;
}

function serializeEntryPayload(obj: unknown, maxChars = 8000): string | null {
  const str = JSON.stringify(obj);
  return str.length <= maxChars ? str : null;
}

/**
 * Splits a TripDefinition into flat, strictly-typed Firestore documents:
 * - `/meta/plan` (PlanCoreDoc — scalars + bounded vibes array only)
 * - `/planEntries/{id}` (Travelers, legs, bookings, stays, days metadata, rules, checklists, etc.)
 * - `/planStops/{id}` (Day itinerary stops as flat documents with unrolled small string arrays)
 */
export function splitPlanForSubcollections(plan: TripDefinition): {
  core: PlanCoreDoc;
  entries: PlanEntryDoc[];
  stops: PlanStopDoc[];
} {
  const coreCreatedAt = safeEpochMs(plan.createdAt);
  const core: PlanCoreDoc = {
    id: toSafeDocId('trip', plan.id),
    schemaVersion: 3,
    title: clampStr(plan.title, 100) || 'My Trip',
    shortTitle: clampStr(plan.shortTitle, 60),
    dateLabel: clampStr(plan.dateLabel, 80),
    startDate: /^\d{4}-\d{2}-\d{2}$/.test(clampStr(plan.startDate, 16)) ? clampStr(plan.startDate, 16) : '',
    endDate: /^\d{4}-\d{2}-\d{2}$/.test(clampStr(plan.endDate, 16)) ? clampStr(plan.endDate, 16) : '',
    totalDays: clampInt(plan.totalDays, 1, MAX_TRIP_DAYS, 1),
    defaultBudgetCap: clampInt(plan.defaultBudgetCap, 0, 50_000_000, DEFAULT_BUDGET_CAP),
    defaultCashBuffer: String(plan.defaultCashBuffer ?? '').replace(/[^0-9]/g, '').slice(0, 16),
    weatherBackupNote: clampStr(plan.weatherBackupNote, 400),
    calendarName: clampStr(plan.calendarName, 120),
    calendarProdId: clampStr(plan.calendarProdId, 120),
    calendarUidPrefix: clampStr(plan.calendarUidPrefix, 64),
    pace:
      plan.preferences?.pace === 'relaxed' || plan.preferences?.pace === 'packed'
        ? plan.preferences.pace
        : 'balanced',
    vibes: clampStrList(plan.preferences?.vibes, 10, 28),
    mustDos: clampStr(plan.preferences?.mustDos, 1200),
    constraints: clampStr(plan.preferences?.constraints, 800),
    createdAt: coreCreatedAt,
    updatedAt: Math.max(coreCreatedAt, safeEpochMs(plan.updatedAt)),
  };
  // Preserve exact plan.id if already safe so local IDs stay stable
  if (SAFE_DOC_ID_RE.test(plan.id)) core.id = plan.id;

  const entries: PlanEntryDoc[] = [];
  const pushEntry = (prefix: string, rawId: string, kind: PlanEntryKind, sortOrder: number, payload: unknown) => {
    const id = toSafeDocId(prefix, rawId);
    const json = serializeEntryPayload(payload, 8000);
    if (!json) return;
    entries.push({ id, kind, sortOrder: clampInt(sortOrder, 0, 1000, 0), payloadJson: json });
  };

  plan.travelers.slice(0, 20).forEach((t, i) => pushEntry('tr', t.id || String(i), 'traveler', i, t));
  plan.legs.slice(0, 20).forEach((l, i) => pushEntry('lg', l.id || String(i), 'leg', i, l));
  plan.bookings.slice(0, 120).forEach((b, i) => pushEntry('bk', b.id || String(i), 'booking', i, b));
  plan.stays.slice(0, 60).forEach((s, i) => pushEntry('st', s.id || String(i), 'stay', i, s));
  plan.rules.slice(0, 20).forEach((r, i) => pushEntry('rl', r.id || String(i), 'rule', i, r));
  plan.milestones.slice(0, 30).forEach((m, i) => pushEntry('ms', m.id || String(i), 'milestone', i, m));
  plan.phaseChecklists.slice(0, 6).forEach((p, i) => pushEntry('pc', p.id || String(i), 'checklist_phase', i, p));
  plan.experienceFilters.slice(0, 16).forEach((f, i) => pushEntry('ef', f.id || String(i), 'filter', i, f));
  plan.paymentBuckets.slice(0, 10).forEach((b, i) => pushEntry('pb', b.id || String(i), 'payment_bucket', i, b));
  plan.spendCategories.slice(0, 12).forEach((c, i) => pushEntry('sc', c.id || String(i), 'spend_category', i, c));
  plan.walletFields.slice(0, 30).forEach((w, i) => pushEntry('wf', w.key || String(i), 'wallet_field', i, w));
  plan.emergencyFields.slice(0, 20).forEach((em, i) => pushEntry('em', em.key || String(i), 'emergency_field', i, em));

  Object.entries(plan.preferences?.perLegNotes || {})
    .slice(0, 20)
    .forEach(([legName, note], i) => {
      pushEntry('ln', `${i}_${legName}`, 'leg_note', i, { legName: clampStr(legName, 60), note: clampStr(note, 500) });
    });

  const stops: PlanStopDoc[] = [];
  plan.days.slice(0, MAX_TRIP_DAYS).forEach((d, dayIdx) => {
    const dayMeta = {
      day: d.day,
      date: d.date,
      shortDate: d.shortDate,
      fullDate: d.fullDate,
      legId: d.legId,
      region: d.region,
      title: d.title,
      ...(d.isTransitDay ? { isTransitDay: true } : {}),
      checklist: d.checklist.slice(0, 12),
    };
    pushEntry('dy', String(d.day), 'day', dayIdx, dayMeta);

    d.stops.slice(0, 24).forEach((s, stopIdx) => {
      const id = SAFE_DOC_ID_RE.test(s.id) ? s.id : toSafeDocId(`d${d.day}s`, `${stopIdx}_${s.title}`);
      const slot = (VALID_SLOTS.has(s.slot) ? s.slot : 'Afternoon') as PlanStopDoc['slot'];
      stops.push({
        id,
        day: clampInt(d.day, 1, MAX_TRIP_DAYS, 1),
        sortOrder: clampInt(stopIdx, 0, 100, 0),
        slot,
        time: clampStr(s.time, 36),
        title: clampStr(s.title, 140) || 'Stop',
        desc: clampStr(s.desc, 360),
        highlights: clampStrList(s.highlights, 6, 140),
        tags: clampStrList(s.tags, 4, 28),
        mapLabels: (Array.isArray(s.maps) ? s.maps : []).slice(0, 4).map((m) => clampStr(m.label, 40)),
        mapQueries: (Array.isArray(s.maps) ? s.maps : []).slice(0, 4).map((m) => clampStr(m.query, 200)),
        est: clampInt(s.est, 0, 50_000_000, 0),
        estNote: clampStr(s.estNote, 160),
        transitAfter: clampStr(s.transitAfter, 140),
        bookingId: clampStr(s.bookingId, 40),
        legId: clampStr(s.legId, 40),
        isCustom: Boolean(s.isCustom),
      });
    });
  });

  return { core, entries, stops };
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Reassembles a sanitized TripDefinition from `/meta/plan` core doc + `/planEntries` + `/planStops`.
 */
export function reassemblePlanFromSubcollections(
  core: Record<string, unknown>,
  entries: PlanEntryDoc[],
  stops: PlanStopDoc[]
): TripDefinition | null {
  const sortedEntries = entries.slice().sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
  const legs: TripLeg[] = [];
  const bookings: BookingItem[] = [];
  const stays: StayItem[] = [];
  const dayMetas: Array<Omit<TripDay, 'stops'>> = [];
  const rules: TripRule[] = [];
  const milestones: TripMilestone[] = [];
  const phaseChecklists: PhaseChecklist[] = [];
  const experienceFilters: ExperienceFilter[] = [];
  const paymentBuckets: PaymentBucket[] = [];
  const spendCategories: SpendCategory[] = [];
  const walletFields: WalletFieldSpec[] = [];
  const emergencyFields: WalletFieldSpec[] = [];
  const perLegNotes: Record<string, string> = {};

  const travelersById = new Map<string, Traveler>();
  for (const e of sortedEntries) {
    const parsed = safeJsonParse(e.payloadJson);
    if (!parsed || typeof parsed !== 'object') continue;
    if (e.kind === 'traveler') {
      const cand = parsed as Traveler;
      const key = typeof cand.id === 'string' && cand.id.trim() ? cand.id.trim() : e.id;
      const prev = travelersById.get(key);
      if (!prev) {
        travelersById.set(key, cand.isFormer ? { ...cand, uid: undefined, isFormer: true } : cand);
      } else {
        const mergedFormer = Boolean(prev.isFormer || cand.isFormer);
        travelersById.set(
          key,
          mergedFormer
            ? { ...prev, ...cand, id: prev.id || cand.id, uid: undefined, isFormer: true }
            : { ...prev, ...cand, id: prev.id || cand.id }
        );
      }
      continue;
    }
    if (e.kind === 'leg') legs.push(parsed as TripLeg);
    else if (e.kind === 'booking') bookings.push(parsed as BookingItem);
    else if (e.kind === 'stay') stays.push(parsed as StayItem);
    else if (e.kind === 'day') dayMetas.push(parsed as Omit<TripDay, 'stops'>);
    else if (e.kind === 'rule') rules.push(parsed as TripRule);
    else if (e.kind === 'milestone') milestones.push(parsed as TripMilestone);
    else if (e.kind === 'checklist_phase') phaseChecklists.push(parsed as PhaseChecklist);
    else if (e.kind === 'filter') experienceFilters.push(parsed as ExperienceFilter);
    else if (e.kind === 'payment_bucket') paymentBuckets.push(parsed as PaymentBucket);
    else if (e.kind === 'spend_category') spendCategories.push(parsed as SpendCategory);
    else if (e.kind === 'wallet_field') walletFields.push(parsed as WalletFieldSpec);
    else if (e.kind === 'emergency_field') emergencyFields.push(parsed as WalletFieldSpec);
    else if (e.kind === 'leg_note') {
      const ln = parsed as { legName?: string; note?: string };
      if (ln.legName && ln.note) perLegNotes[ln.legName] = ln.note;
    }
  }
  const travelers = Array.from(travelersById.values());

  const stopsByDay = new Map<number, TripStop[]>();
  for (const st of stops.slice().sort((a, b) => a.day - b.day || (a.sortOrder || 0) - (b.sortOrder || 0))) {
    const maps = st.mapQueries
      .map((query, idx) => ({ label: st.mapLabels[idx] || 'Open in Maps', query }))
      .filter((m) => Boolean(m.query));
    const list = stopsByDay.get(st.day) || [];
    list.push({
      id: st.id,
      slot: st.slot,
      time: st.time,
      title: st.title,
      desc: st.desc,
      highlights: st.highlights,
      maps,
      est: st.est,
      ...(st.estNote ? { estNote: st.estNote } : {}),
      tags: st.tags,
      ...(st.transitAfter ? { transitAfter: st.transitAfter } : {}),
      ...(st.bookingId ? { bookingId: st.bookingId } : {}),
      ...(st.legId ? { legId: st.legId } : {}),
      ...(st.isCustom ? { isCustom: true } : {}),
      day: st.day,
    });
    stopsByDay.set(st.day, list);
  }

  const days: TripDay[] = dayMetas
    .slice()
    .sort((a, b) => a.day - b.day)
    .map((dm) => ({
      ...dm,
      stops: stopsByDay.get(dm.day) || [],
      checklist: Array.isArray(dm.checklist) ? dm.checklist : [],
    }));

  return sanitizeTripDefinition({
    id: core.id,
    schemaVersion: 3,
    title: core.title,
    shortTitle: core.shortTitle,
    dateLabel: core.dateLabel,
    startDate: core.startDate,
    endDate: core.endDate,
    totalDays: core.totalDays,
    defaultBudgetCap: core.defaultBudgetCap,
    defaultCashBuffer: core.defaultCashBuffer,
    travelers,
    legs,
    bookings,
    stays,
    days,
    phaseChecklists,
    rules,
    weatherBackupNote: core.weatherBackupNote,
    milestones,
    experienceFilters,
    paymentBuckets,
    spendCategories,
    walletFields,
    emergencyFields,
    preferences: {
      vibes: Array.isArray(core.vibes) ? core.vibes : [],
      pace: core.pace === 'relaxed' || core.pace === 'packed' ? core.pace : 'balanced',
      mustDos: typeof core.mustDos === 'string' ? core.mustDos : '',
      constraints: typeof core.constraints === 'string' ? core.constraints : '',
      perLegNotes,
    },
    calendarName: core.calendarName,
    calendarProdId: core.calendarProdId,
    calendarUidPrefix: core.calendarUidPrefix,
    createdAt: core.createdAt,
    updatedAt: core.updatedAt,
  });
}

/**
 * Splits TripProgress into strictly-typed flat subcollection maps for 100% per-document rules validation.
 */
export function splitProgressForSubcollections(progress: TripProgress): {
  core: ProgressCoreDoc;
  stopNotes: Record<string, StopNoteDoc>;
  wallet: Record<string, WalletEntryDoc>;
  customStops: Record<string, CustomStopDoc>;
  customPacking: Record<string, CustomPackingDoc>;
  flags: Record<string, ProgressFlagDoc>;
} {
  const core: ProgressCoreDoc = {
    version: clampInt(progress.version, 1, 10, 3),
    activeDay: clampInt(progress.activeDay, 1, MAX_TRIP_DAYS, 1),
    budgetCap: clampInt(progress.budgetCap, 0, 50_000_000, DEFAULT_BUDGET_CAP),
    cashBuffer: String(progress.cashBuffer ?? '').replace(/[^0-9]/g, '').slice(0, 16),
  };

  const stopNotes: Record<string, StopNoteDoc> = {};
  for (const [k, v] of Object.entries(progress.stopNotes || {}).slice(0, 400)) {
    const stopId = clampStr(k, 80);
    const clean = clampStr(v, 1000);
    if (!stopId || !clean) continue;
    const id = toSafeDocId('sn', stopId);
    stopNotes[id] = { stopId, note: clean };
  }

  const wallet: Record<string, WalletEntryDoc> = {};
  for (const [k, v] of Object.entries(progress.wallet || {}).slice(0, 60)) {
    const fieldKey = clampStr(k, 60);
    const clean = clampStr(v, 240);
    if (!fieldKey || !clean) continue;
    const id = toSafeDocId('wl', fieldKey);
    wallet[id] = { fieldKey, value: clean };
  }

  const customStops: Record<string, CustomStopDoc> = {};
  for (const s of (progress.customStops || []).slice(0, 120)) {
    if (!s) continue;
    const cleanTitle = clampStr(s.title, 140);
    if (!cleanTitle) continue;
    const id = SAFE_DOC_ID_RE.test(s.id) ? s.id : toSafeDocId('cs', cleanTitle);
    const slot = (VALID_SLOTS.has(s.slot) ? s.slot : 'Afternoon') as CustomStopDoc['slot'];
    customStops[id] = {
      id,
      day: clampInt(s.day, 0, MAX_TRIP_DAYS, 1),
      slot,
      time: clampStr(s.time, 36),
      title: cleanTitle,
      desc: clampStr(s.desc, 360),
      highlights: clampStrList(s.highlights, 6, 140),
      tags: clampStrList(s.tags, 4, 28),
      mapQuery: clampStr(s.mapQuery || s.maps?.[0]?.query || '', 200),
      est: clampInt(s.est, 0, 50_000_000, 0),
      estNote: clampStr(s.estNote, 160),
      transitAfter: clampStr(s.transitAfter, 140),
      legId: clampStr(s.legId, 40),
    };
  }

  const customPacking: Record<string, CustomPackingDoc> = {};
  for (const p of (progress.customPacking || []).slice(0, 120)) {
    if (!p) continue;
    const cleanText = clampStr(p.text, 200);
    if (!cleanText) continue;
    const id = SAFE_DOC_ID_RE.test(p.id) ? p.id : toSafeDocId('cp', cleanText);
    const phase: CustomPackingDoc['phase'] =
      p.phase === 'mid' || p.phase === 'end' ? p.phase : 'pre';
    customPacking[id] = {
      id,
      text: cleanText,
      phase,
    };
  }

  const flags: Record<string, ProgressFlagDoc> = {};
  const addBoolFlags = (map: Record<string, boolean> | undefined, kind: ProgressFlagKind, prefix: string, limit: number) => {
    for (const [k, v] of Object.entries(map || {}).slice(0, limit)) {
      if (!v) continue;
      const key = clampStr(k, 80);
      if (!key) continue;
      const id = toSafeDocId(prefix, key);
      flags[id] = { id, kind, key, boolVal: true, strVal: '', orderCsv: '' };
    }
  };

  addBoolFlags(progress.checkedStops, 'checked_stop', 'ckst', 400);
  addBoolFlags(progress.checkedDayItems, 'checked_day_item', 'ckdi', 250);
  addBoolFlags(progress.checkedMaster, 'checked_master', 'ckms', 100);
  addBoolFlags(progress.checkedPacking, 'checked_packing', 'ckpk', 250);
  addBoolFlags(progress.skippedStops, 'skipped_stop', 'skst', 400);

  for (const [k, v] of Object.entries(progress.selectedStayTiers || {}).slice(0, 30)) {
    const key = clampStr(k, 80);
    const clean = clampStr(v, 64);
    if (!key || !clean) continue;
    const id = toSafeDocId('tier', key);
    flags[id] = { id, kind: 'stay_tier', key, boolVal: false, strVal: clean, orderCsv: '' };
  }

  for (const [k, v] of Object.entries(progress.paymentModes || {}).slice(0, 400)) {
    const key = clampStr(k, 80);
    const clean = clampStr(v, 40);
    if (!key || !clean) continue;
    const id = toSafeDocId('pm', key);
    flags[id] = { id, kind: 'payment_mode', key, boolVal: false, strVal: clean, orderCsv: '' };
  }

  for (const [k, arr] of Object.entries(progress.stopOrder || {}).slice(0, 60)) {
    if (!Array.isArray(arr) || !arr.length) continue;
    const key = clampStr(k, 40);
    if (!key) continue;
    const csv = arr
      .map((item) => clampStr(item, 64))
      .filter(Boolean)
      .slice(0, 40)
      .join(',')
      .slice(0, 1200);
    if (!csv) continue;
    const id = toSafeDocId('ord', key);
    flags[id] = { id, kind: 'stop_order', key, boolVal: false, strVal: '', orderCsv: csv };
  }

  return { core, stopNotes, wallet, customStops, customPacking, flags };
}

/**
 * Reassembles partial TripProgress fields from the strict per-item subcollections.
 */
export function reassembleProgressFromSubcollections(parts: {
  core?: Record<string, unknown> | null;
  stopNotes?: StopNoteDoc[];
  wallet?: WalletEntryDoc[];
  customStops?: CustomStopDoc[];
  customPacking?: CustomPackingDoc[];
  flags?: ProgressFlagDoc[];
}): Partial<TripProgress> {
  const out: Partial<TripProgress> = {};
  if (parts.core) {
    if (typeof parts.core.version === 'number') out.version = 3;
    if (typeof parts.core.activeDay === 'number') out.activeDay = parts.core.activeDay;
    if (typeof parts.core.budgetCap === 'number') out.budgetCap = parts.core.budgetCap;
    if (typeof parts.core.cashBuffer === 'string') out.cashBuffer = parts.core.cashBuffer;
  }

  if (parts.stopNotes) {
    const notes: Record<string, string> = {};
    for (const n of parts.stopNotes) {
      if (n.stopId && n.note) notes[n.stopId] = n.note;
    }
    out.stopNotes = notes;
  }

  if (parts.wallet) {
    const w: Record<string, string> = {};
    for (const entry of parts.wallet) {
      if (entry.fieldKey && entry.value) w[entry.fieldKey] = entry.value;
    }
    out.wallet = w;
  }

  if (parts.customStops) {
    out.customStops = parts.customStops.map((s) => ({
      id: s.id,
      day: s.day,
      slot: s.slot,
      time: s.time,
      title: s.title,
      desc: s.desc,
      highlights: Array.isArray(s.highlights) ? s.highlights : [],
      maps: s.mapQuery ? [{ label: 'Open in Maps', query: s.mapQuery }] : [],
      est: s.est,
      ...(s.estNote ? { estNote: s.estNote } : {}),
      tags: Array.isArray(s.tags) ? s.tags : [],
      ...(s.transitAfter ? { transitAfter: s.transitAfter } : {}),
      ...(s.legId ? { legId: s.legId } : {}),
      mapQuery: s.mapQuery,
      isCustom: true,
    }));
  }

  if (parts.customPacking) {
    out.customPacking = parts.customPacking.map((p) => ({
      id: p.id,
      text: p.text,
      phase: p.phase,
    }));
  }

  if (parts.flags) {
    const selectedStayTiers: Record<string, string> = {};
    const checkedStops: Record<string, boolean> = {};
    const checkedDayItems: Record<string, boolean> = {};
    const checkedMaster: Record<string, boolean> = {};
    const checkedPacking: Record<string, boolean> = {};
    const paymentModes: Record<string, string> = {};
    const skippedStops: Record<string, boolean> = {};
    const stopOrder: Record<string, string[]> = {};

    for (const f of parts.flags) {
      if (!f.key) continue;
      if (f.kind === 'stay_tier' && f.strVal) selectedStayTiers[f.key] = f.strVal;
      else if (f.kind === 'checked_stop' && f.boolVal) checkedStops[f.key] = true;
      else if (f.kind === 'checked_day_item' && f.boolVal) checkedDayItems[f.key] = true;
      else if (f.kind === 'checked_master' && f.boolVal) checkedMaster[f.key] = true;
      else if (f.kind === 'checked_packing' && f.boolVal) checkedPacking[f.key] = true;
      else if (f.kind === 'payment_mode' && f.strVal) paymentModes[f.key] = f.strVal;
      else if (f.kind === 'skipped_stop' && f.boolVal) skippedStops[f.key] = true;
      else if (f.kind === 'stop_order' && f.orderCsv) {
        stopOrder[f.key] = f.orderCsv.split(',').filter(Boolean);
      }
    }

    out.selectedStayTiers = selectedStayTiers;
    out.checkedStops = checkedStops;
    out.checkedDayItems = checkedDayItems;
    out.checkedMaster = checkedMaster;
    out.checkedPacking = checkedPacking;
    out.paymentModes = paymentModes;
    out.skippedStops = skippedStops;
    out.stopOrder = stopOrder;
  }

  return out;
}

/**
 * Computes exact document upserts and deletes between two keyed record maps
 * so only modified subcollection documents are written to Firestore.
 */
export function diffRecordMap<T>(
  prev: Record<string, T>,
  next: Record<string, T>
): { upserts: Array<[string, T]>; deletes: string[] } {
  const upserts: Array<[string, T]> = [];
  const deletes: string[] = [];

  for (const [id, val] of Object.entries(next)) {
    if (!(id in prev) || JSON.stringify(prev[id]) !== JSON.stringify(val)) {
      upserts.push([id, val]);
    }
  }
  for (const id of Object.keys(prev)) {
    if (!(id in next)) deletes.push(id);
  }
  return { upserts, deletes };
}
