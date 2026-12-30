export const CURRENCY_SYMBOL = '₹';
export const CURRENCY_CODE = 'INR';
export const CURRENCY_LOCALE = 'en-IN';
export const MAX_COLLABORATORS = 12;
export const MAX_TRAVELERS = 20;
export const MAX_TRIP_DAYS = 60;
export const DEFAULT_BUDGET_CAP = 50000;
export const TRIP_CODE_RE = /^[A-Z0-9\-]{6,32}$/;

export const TRAVELER_COLORS = [
  '#0d9488',
  '#d97706',
  '#0284c7',
  '#7c3aed',
  '#db2777',
  '#059669',
  '#ea580c',
  '#4f46e5',
  '#0891b2',
  '#65a30d',
  '#e11d48',
  '#475569',
] as const;

export const LEG_ACCENT_COLORS = [
  '#0d9488',
  '#0284c7',
  '#d97706',
  '#7c3aed',
  '#059669',
  '#db2777',
  '#ea580c',
  '#4f46e5',
] as const;

export const VIBE_OPTIONS = [
  { id: 'cafes', label: 'Cafes & Food' },
  { id: 'sunset', label: 'Sunset & Beach' },
  { id: 'heritage', label: 'Heritage & Culture' },
  { id: 'nature', label: 'Nature & Scenic' },
  { id: 'adventure', label: 'Adventure & Treks' },
  { id: 'scuba', label: 'Water Sports & Lagoon' },
  { id: 'nightlife', label: 'Nightlife & Bars' },
  { id: 'shopping', label: 'Markets & Shopping' },
  { id: 'wellness', label: 'Slow & Relaxed' },
  { id: 'family', label: 'Family & Kids' },
] as const;

export type BookingType = 'flight' | 'train' | 'bus' | 'ferry' | 'cab' | 'stay' | 'permit' | 'activity' | 'other';
export type SplitMode = 'equal' | 'selected' | 'exact' | 'shares';
export type StopSlot = 'Morning' | 'Afternoon' | 'Evening' | 'Night';
export type TripPace = 'relaxed' | 'balanced' | 'packed';

export interface Traveler {
  id: string;
  name: string;
  uid?: string;
  color: string;
  isGuest: boolean;
  isFormer?: boolean;
}

export interface TripLeg {
  id: string;
  name: string;
  startDay: number;
  endDay: number;
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  accentColor: string;
  lat?: number;
  lon?: number;
  marine?: boolean;
  cashHeavy?: boolean;
  notes?: string;
}

export interface BookingItem {
  id: string;
  type: BookingType;
  label: string;
  provider?: string;
  pnr?: string;
  from?: string;
  to?: string;
  destination?: string;
  date: string; // YYYY-MM-DD
  endDate?: string; // YYYY-MM-DD (for stays or overnight travel)
  startTime?: string; // HH:MM
  endTime?: string; // HH:MM
  address?: string;
  baggageNote?: string;
  transferNote?: string;
  cost: number;
  prepaid: boolean;
  paidBy?: string; // travelerId
  legId?: string;
  day?: number;
  notes?: string;
}

export interface StayTier {
  id: string;
  title: string;
  est: number;
  note?: string;
}

export interface StayItem {
  id: string;
  legId: string;
  title: string;
  scope: string;
  checkIn: string; // YYYY-MM-DD
  checkOut: string; // YYYY-MM-DD
  address?: string;
  bookingRef?: string;
  est: number;
  tiers?: StayTier[];
  selectedTierId?: string;
  prepaid: boolean;
  paidBy?: string;
}

export interface MapLinkSpec {
  label: string;
  query: string;
}

export interface TripStop {
  id: string;
  slot: StopSlot;
  time: string;
  title: string;
  desc: string;
  highlights: string[];
  maps: MapLinkSpec[];
  est: number;
  estNote?: string;
  tags: string[];
  transitAfter?: string;
  bookingId?: string;
  legId?: string;
  isCustom?: boolean;
  day?: number;
  mapQuery?: string;
}

export interface DayChecklistItem {
  id: string;
  text: string;
}

export interface TripDay {
  day: number;
  date: string; // YYYY-MM-DD
  shortDate: string; // e.g. Mar 6
  fullDate: string; // e.g. Sat, Mar 6, 2027
  legId: string;
  region: string;
  title: string;
  isTransitDay?: boolean;
  stops: TripStop[];
  checklist: DayChecklistItem[];
}

export interface PhaseChecklistItem {
  id: string;
  checkType: 'master' | 'packing' | 'day-item';
  day?: number;
  text: string;
}

export interface PhaseChecklistGroup {
  id: string;
  label: string;
  legId?: string;
  items: PhaseChecklistItem[];
}

export interface PhaseChecklist {
  id: 'pre' | 'mid' | 'end';
  label: string;
  subtitle: string;
  groups: PhaseChecklistGroup[];
}

export interface TripRule {
  id: string;
  title: string;
  desc: string;
  legId?: string;
}

export interface TripMilestone {
  id: string;
  date: string; // YYYY-MM-DD
  label: string;
  legId?: string;
}

export interface PaymentBucket {
  id: string;
  label: string;
  csvLabel: string;
  isCash?: boolean;
  legId?: string;
}

export interface SpendCategory {
  id: string;
  label: string;
  barClass: '' | 'is-amber' | 'is-stone';
}

export interface WalletFieldSpec {
  key: string;
  label: string;
  placeholder: string;
  isPhone?: boolean;
  bookingId?: string;
}

export interface ExperienceFilter {
  id: string;
  label: string;
}

export interface TripPreferences {
  vibes: string[];
  pace: TripPace;
  mustDos: string;
  constraints: string;
  perLegNotes: Record<string, string>;
}

export interface TripDefinition {
  id: string;
  schemaVersion: 3;
  title: string;
  shortTitle: string;
  dateLabel: string;
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  totalDays: number;
  defaultBudgetCap: number;
  defaultCashBuffer: string;
  travelers: Traveler[];
  legs: TripLeg[];
  bookings: BookingItem[];
  stays: StayItem[];
  days: TripDay[];
  phaseChecklists: PhaseChecklist[];
  rules: TripRule[];
  weatherBackupNote: string;
  milestones: TripMilestone[];
  experienceFilters: ExperienceFilter[];
  paymentBuckets: PaymentBucket[];
  spendCategories: SpendCategory[];
  walletFields: WalletFieldSpec[];
  emergencyFields: WalletFieldSpec[];
  preferences: TripPreferences;
  calendarName: string;
  calendarProdId: string;
  calendarUidPrefix: string;
  createdAt: number;
  updatedAt: number;
}

export interface ExpensePayer {
  travelerId: string;
  amount: number;
}

export interface ExpenseShare {
  travelerId: string;
  amount?: number; // exact mode
  shares?: number; // shares mode
}

export interface ExpenseEntry {
  id: string;
  linkedItemId?: string;
  title: string;
  day: number; // 0 for pre-trip / fixed stays
  legId?: string;
  category: string;
  paymentMode: string;
  amount: number;
  payers: ExpensePayer[];
  splitMode: SplitMode;
  participants: ExpenseShare[];
  note?: string;
  createdByUid?: string;
  updatedByUid?: string;
  createdAt: number;
  updatedAt: number;
}

export interface SettlementEntry {
  id: string;
  fromTravelerId: string;
  toTravelerId: string;
  amount: number;
  method?: string;
  note?: string;
  settledAt: number;
  createdByUid?: string;
  updatedByUid?: string;
}

export interface CustomPackingItem {
  id: string;
  text: string;
  phase?: 'pre' | 'mid' | 'end';
}

export interface TripProgress {
  version: 3;
  activeTab: 'itinerary' | 'logistics' | 'budget' | 'group';
  activeDay: number;
  showAllDays: boolean;
  activeFilter: string;
  climateLegId: string;
  protocolOpen: boolean;
  packingOpen: boolean;
  lastAutoOpenedDate: string;
  budgetCap: number;
  cashBuffer: string;
  selectedStayTiers: Record<string, string>;
  checkedStops: Record<string, boolean>;
  checkedDayItems: Record<string, boolean>;
  checkedMaster: Record<string, boolean>;
  checkedPacking: Record<string, boolean>;
  wallet: Record<string, string>;
  paymentModes: Record<string, string>;
  stopNotes: Record<string, string>;
  skippedStops: Record<string, boolean>;
  stopOrder: Record<string, string[]>;
  customStops: TripStop[];
  customPacking: CustomPackingItem[];
  lastCalExportedAt?: number;
}

export interface TripSummaryMeta {
  id: string;
  title: string;
  dateLabel: string;
  startDate?: string;
  endDate?: string;
  legsLabel: string;
  totalDays: number;
  travelerCount: number;
  cloudCode?: string;
  ownerUid?: string;
  updatedAt: number;
}

export interface TripHubIndex {
  activeTripId: string;
  trips: TripSummaryMeta[];
}

export interface ImportedDayDraft {
  day: number;
  title?: string;
  stops: TripStop[];
  checklist?: string[];
}

export interface TripWizardDraft {
  step: 1 | 2 | 3 | 4 | 5;
  adaptTripId?: string;
  ownerUid?: string;
  inputMode?: 'bookings' | 'text';
  sourceText?: string;
  textParseSource?: 'ai' | 'offline';
  textParseSummary?: string;
  textMissingFields?: string[];
  importedDays?: ImportedDayDraft[];
  title: string;
  startDate: string;
  endDate: string;
  manualLocations: string[];
  bookings: BookingItem[];
  budgetCap: number;
  cashBuffer: string;
  hasCashHeavyLeg: boolean;
  travelers: Traveler[];
  pendingInviteEmails?: string[]; // Local-only raw emails queued during wizard creation; hashed in Firestore on submit
  preferences: TripPreferences;
  uploadedDocIds: string[];
  updatedAt: number;
}

/* ---------- Date & ID Utilities ---------- */

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function isValidIsoDate(s: unknown): s is string {
  if (typeof s !== 'string' || !ISO_DATE_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function addDaysIso(isoDate: string, offsetDays: number): string {
  if (!isValidIsoDate(isoDate)) return isoDate;
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + offsetDays));
  return (
    dt.getUTCFullYear() +
    '-' +
    String(dt.getUTCMonth() + 1).padStart(2, '0') +
    '-' +
    String(dt.getUTCDate()).padStart(2, '0')
  );
}

export function diffDaysIso(startIso: string, endIso: string): number {
  if (!isValidIsoDate(startIso) || !isValidIsoDate(endIso)) return 0;
  const [sy, sm, sd] = startIso.split('-').map(Number);
  const [ey, em, ed] = endIso.split('-').map(Number);
  return Math.round((Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / 86_400_000);
}

export function formatShortDate(isoDate: string): string {
  if (!isValidIsoDate(isoDate)) return isoDate || '';
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return `${MONTH_SHORT[dt.getUTCMonth()]} ${dt.getUTCDate()}`;
}

export function formatFullDate(isoDate: string): string {
  if (!isValidIsoDate(isoDate)) return isoDate || '';
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return `${DAY_SHORT[dt.getUTCDay()]}, ${MONTH_SHORT[dt.getUTCMonth()]} ${dt.getUTCDate()}, ${dt.getUTCFullYear()}`;
}

export function formatDateRangeLabel(startIso: string, endIso: string, totalDays: number): string {
  if (!isValidIsoDate(startIso) || !isValidIsoDate(endIso)) {
    return `${totalDays} ${totalDays === 1 ? 'Day' : 'Days'}`;
  }
  const [sy, sm, sd] = startIso.split('-').map(Number);
  const [ey, em, ed] = endIso.split('-').map(Number);
  const nights = Math.max(0, totalDays - 1);
  const dur = `${nights}N / ${totalDays}D`;
  if (sy === ey && sm === em) {
    return `${MONTH_SHORT[sm - 1]} ${sd}–${ed}, ${sy} · ${dur}`;
  }
  if (sy === ey) {
    return `${MONTH_SHORT[sm - 1]} ${sd} – ${MONTH_SHORT[em - 1]} ${ed}, ${sy} · ${dur}`;
  }
  return `${MONTH_SHORT[sm - 1]} ${sd}, ${sy} – ${MONTH_SHORT[em - 1]} ${ed}, ${ey} · ${dur}`;
}

export function todayIsoDate(): string {
  const now = new Date();
  return (
    now.getFullYear() +
    '-' +
    String(now.getMonth() + 1).padStart(2, '0') +
    '-' +
    String(now.getDate()).padStart(2, '0')
  );
}

export function makeSafeId(prefix: string): string {
  const cleanPrefix = String(prefix || 'id').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 12) || 'id';
  const rand =
    typeof globalThis !== 'undefined' && globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 10)
      : Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  return `${cleanPrefix}_${rand}`;
}

export function slugifyPrefix(label: string): string {
  const clean = String(label || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 4);
  return clean.length >= 2 ? clean : 'TRP';
}

export function getDefaultSpendCategories(): SpendCategory[] {
  return [
    { id: 'stays', label: 'Stays', barClass: '' },
    { id: 'flights', label: 'Travel & Transit', barClass: '' },
    { id: 'dining', label: 'Food & Cafes', barClass: 'is-amber' },
    { id: 'activities', label: 'Activities & Sightseeing', barClass: 'is-amber' },
    { id: 'extras', label: 'Local Transport & Extras', barClass: 'is-stone' },
  ];
}

export function getDefaultPaymentBuckets(hasCashHeavy = false): PaymentBucket[] {
  const buckets: PaymentBucket[] = [
    { id: 'prepaid', label: 'Pre-Paid', csvLabel: 'Already Paid Online (Pre-Paid)' },
    { id: 'upi_card', label: 'UPI / Card', csvLabel: 'On-Trip UPI / Card' },
  ];
  if (hasCashHeavy) {
    buckets.push({ id: 'cash', label: 'Cash', csvLabel: 'Local Cash', isCash: true });
  } else {
    buckets.push({ id: 'cash', label: 'Cash', csvLabel: 'Cash', isCash: true });
  }
  return buckets;
}

export function getDefaultProgress(trip?: Partial<TripDefinition>): TripProgress {
  const firstLegId = trip?.legs?.[0]?.id || '';
  return {
    version: 3,
    activeTab: 'itinerary',
    activeDay: 1,
    showAllDays: false,
    activeFilter: 'all',
    climateLegId: firstLegId,
    protocolOpen: false,
    packingOpen: false,
    lastAutoOpenedDate: '',
    budgetCap: trip?.defaultBudgetCap ?? DEFAULT_BUDGET_CAP,
    cashBuffer: trip?.defaultCashBuffer ?? '2000',
    selectedStayTiers: {},
    checkedStops: {},
    checkedDayItems: {},
    checkedMaster: {},
    checkedPacking: {},
    wallet: {},
    paymentModes: {},
    stopNotes: {},
    skippedStops: {},
    stopOrder: {},
    customStops: [],
    customPacking: [],
  };
}

export function createTraveler(name: string, index: number, opts?: { id?: string; uid?: string; isGuest?: boolean }): Traveler {
  return {
    id: opts?.id || makeSafeId('tr'),
    name: String(name || 'Traveler').trim().slice(0, 40) || 'Traveler',
    ...(opts?.uid ? { uid: String(opts.uid).slice(0, 128) } : {}),
    color: TRAVELER_COLORS[index % TRAVELER_COLORS.length],
    isGuest: opts?.isGuest ?? !opts?.uid,
  };
}

/* ---------- Sanitizers ---------- */

const VALID_BOOKING_TYPES = new Set<BookingType>([
  'flight',
  'train',
  'bus',
  'ferry',
  'cab',
  'stay',
  'permit',
  'activity',
  'other',
]);
const VALID_SLOTS = new Set<StopSlot>(['Morning', 'Afternoon', 'Evening', 'Night']);
const VALID_SPLIT_MODES = new Set<SplitMode>(['equal', 'selected', 'exact', 'shares']);

function clampStr(v: unknown, maxLen: number): string {
  return String(v == null ? '' : v).trim().slice(0, maxLen);
}

function clampInt(v: unknown, min: number, max: number, fallback = min): number {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function sanitizeTravelers(raw: unknown): Traveler[] {
  if (!Array.isArray(raw)) return [createTraveler('Me', 0, { id: 'tr_me', isGuest: false })];
  const seen = new Set<string>();
  const out: Traveler[] = [];
  for (let i = 0; i < raw.length && out.length < MAX_TRAVELERS; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const name = clampStr(obj.name, 40);
    if (!name) continue;
    let id = clampStr(obj.id, 40).replace(/[^a-zA-Z0-9_\-]/g, '');
    if (!id || seen.has(id)) id = makeSafeId('tr');
    seen.add(id);
    const uid = clampStr(obj.uid, 128).replace(/[^a-zA-Z0-9_\-]/g, '');
    const color = /^#[0-9a-fA-F]{6}$/.test(clampStr(obj.color, 10))
      ? clampStr(obj.color, 10)
      : TRAVELER_COLORS[out.length % TRAVELER_COLORS.length];
    out.push({
      id,
      name,
      ...(uid ? { uid } : {}),
      color,
      isGuest: Boolean(obj.isGuest ?? !uid),
      ...(obj.isFormer === true ? { isFormer: true } : {}),
    });
  }
  return out.length ? out : [createTraveler('Me', 0, { id: 'tr_me', isGuest: false })];
}

/**
 * Keeps legacy unverified (`!uid`) travelers strictly read-only when referenced
 * by an existing expense or settlement so historical "Who Paid What" math stays intact.
 * Unreferenced unverified guest entries are dropped on JSON backup restore.
 */
export function pruneUnreferencedGuestTravelers(
  travelers: Traveler[],
  expenses: Record<string, ExpenseEntry>,
  settlements: Record<string, SettlementEntry>
): { travelers: Traveler[]; droppedCount: number } {
  const referencedIds = new Set<string>();
  for (const ex of Object.values(expenses)) {
    for (const p of ex.payers || []) referencedIds.add(p.travelerId);
    for (const p of ex.participants || []) referencedIds.add(p.travelerId);
  }
  for (const st of Object.values(settlements)) {
    referencedIds.add(st.fromTravelerId);
    referencedIds.add(st.toTravelerId);
  }

  let droppedCount = 0;
  const kept: Traveler[] = [];
  for (let i = 0; i < travelers.length; i++) {
    const t = travelers[i];
    const isVerifiedOrMe = Boolean(t.uid) || t.id === 'tr_me' || i === 0;
    if (isVerifiedOrMe) {
      kept.push(t);
    } else if (referencedIds.has(t.id)) {
      kept.push({ ...t, isGuest: true, isFormer: true });
    } else {
      droppedCount += 1;
    }
  }
  return {
    travelers: kept.length ? kept : [createTraveler('Me', 0, { id: 'tr_me', isGuest: false })],
    droppedCount,
  };
}

export function sanitizeBookingItem(raw: unknown): BookingItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const typeRaw = clampStr(obj.type, 16).toLowerCase() as BookingType;
  const type = VALID_BOOKING_TYPES.has(typeRaw) ? typeRaw : 'other';
  const label = clampStr(obj.label || obj.provider || obj.destination || type, 120);
  if (!label) return null;
  const date = isValidIsoDate(obj.date) ? obj.date : '';
  const endDate = isValidIsoDate(obj.endDate) ? obj.endDate : undefined;
  const id = clampStr(obj.id, 40).replace(/[^a-zA-Z0-9_\-]/g, '') || makeSafeId('bk');
  const cost = clampInt(obj.cost, 0, 50_000_000, 0);
  const startTime = /^\d{2}:\d{2}$/.test(clampStr(obj.startTime, 5)) ? clampStr(obj.startTime, 5) : undefined;
  const endTime = /^\d{2}:\d{2}$/.test(clampStr(obj.endTime, 5)) ? clampStr(obj.endTime, 5) : undefined;
  const day = obj.day !== undefined && obj.day !== null ? clampInt(obj.day, 0, MAX_TRIP_DAYS, 0) : undefined;

  return {
    id,
    type,
    label,
    ...(obj.provider ? { provider: clampStr(obj.provider, 80) } : {}),
    ...(obj.pnr ? { pnr: clampStr(obj.pnr, 80) } : {}),
    ...(obj.from ? { from: clampStr(obj.from, 60) } : {}),
    ...(obj.to ? { to: clampStr(obj.to, 60) } : {}),
    ...(obj.destination ? { destination: clampStr(obj.destination, 80) } : {}),
    date,
    ...(endDate ? { endDate } : {}),
    ...(startTime ? { startTime } : {}),
    ...(endTime ? { endTime } : {}),
    ...(obj.address ? { address: clampStr(obj.address, 200) } : {}),
    ...(obj.baggageNote ? { baggageNote: clampStr(obj.baggageNote, 160) } : {}),
    ...(obj.transferNote ? { transferNote: clampStr(obj.transferNote, 160) } : {}),
    cost,
    prepaid: obj.prepaid !== false,
    ...(obj.paidBy ? { paidBy: clampStr(obj.paidBy, 40) } : {}),
    ...(obj.legId ? { legId: clampStr(obj.legId, 40) } : {}),
    ...(day !== undefined ? { day } : {}),
    ...(obj.notes ? { notes: clampStr(obj.notes, 240) } : {}),
  };
}

export function sanitizeExpenseEntry(raw: unknown, maxDays = MAX_TRIP_DAYS): ExpenseEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const id = clampStr(obj.id, 48).replace(/[^a-zA-Z0-9_\-]/g, '') || makeSafeId('ex');
  const title = clampStr(obj.title, 120) || 'Trip Expense';
  const amount = clampInt(obj.amount, 0, 50_000_000, 0);
  const splitModeRaw = clampStr(obj.splitMode, 16) as SplitMode;
  const splitMode = VALID_SPLIT_MODES.has(splitModeRaw) ? splitModeRaw : 'equal';

  const rawPayers = Array.isArray(obj.payers) ? obj.payers.slice(0, MAX_TRAVELERS) : [];
  const payers: ExpensePayer[] = [];
  for (const p of rawPayers) {
    if (!p || typeof p !== 'object') continue;
    const po = p as Record<string, unknown>;
    const tid = clampStr(po.travelerId, 40).replace(/[^a-zA-Z0-9_\-]/g, '');
    if (!tid) continue;
    payers.push({ travelerId: tid, amount: clampInt(po.amount, 0, 50_000_000, 0) });
  }

  const rawParticipants = Array.isArray(obj.participants) ? obj.participants.slice(0, MAX_TRAVELERS) : [];
  const participants: ExpenseShare[] = [];
  for (const p of rawParticipants) {
    if (!p || typeof p !== 'object') continue;
    const po = p as Record<string, unknown>;
    const tid = clampStr(po.travelerId, 40).replace(/[^a-zA-Z0-9_\-]/g, '');
    if (!tid) continue;
    const shareObj: ExpenseShare = { travelerId: tid };
    if (po.amount !== undefined) shareObj.amount = clampInt(po.amount, 0, 50_000_000, 0);
    if (po.shares !== undefined) shareObj.shares = Math.max(0, Math.min(100, Number(po.shares) || 0));
    participants.push(shareObj);
  }

  const now = Date.now();
  const createdAt = Number.isFinite(Number(obj.createdAt)) ? Math.round(Number(obj.createdAt)) : now;
  const rawUpdatedAt = Number.isFinite(Number(obj.updatedAt)) ? Math.round(Number(obj.updatedAt)) : now;
  return {
    id,
    ...(obj.linkedItemId ? { linkedItemId: clampStr(obj.linkedItemId, 48) } : {}),
    title,
    day: clampInt(obj.day, 0, maxDays, 1),
    ...(obj.legId ? { legId: clampStr(obj.legId, 40) } : {}),
    category: clampStr(obj.category, 32) || 'extras',
    paymentMode: clampStr(obj.paymentMode, 32) || 'upi_card',
    amount,
    payers,
    splitMode,
    participants,
    ...(obj.note ? { note: clampStr(obj.note, 260) } : {}),
    ...(obj.createdByUid ? { createdByUid: clampStr(obj.createdByUid, 128) } : {}),
    ...(obj.updatedByUid ? { updatedByUid: clampStr(obj.updatedByUid, 128) } : {}),
    createdAt,
    updatedAt: Math.max(createdAt, rawUpdatedAt),
  };
}

export function sanitizeSettlementEntry(raw: unknown): SettlementEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const fromTravelerId = clampStr(obj.fromTravelerId, 40).replace(/[^a-zA-Z0-9_\-]/g, '');
  const toTravelerId = clampStr(obj.toTravelerId, 40).replace(/[^a-zA-Z0-9_\-]/g, '');
  const amount = clampInt(obj.amount, 1, 50_000_000, 0);
  if (!fromTravelerId || !toTravelerId || fromTravelerId === toTravelerId || amount <= 0) return null;
  const id = clampStr(obj.id, 48).replace(/[^a-zA-Z0-9_\-]/g, '') || makeSafeId('st');
  return {
    id,
    fromTravelerId,
    toTravelerId,
    amount,
    ...(obj.method ? { method: clampStr(obj.method, 32) } : {}),
    ...(obj.note ? { note: clampStr(obj.note, 180) } : {}),
    settledAt: Number.isFinite(Number(obj.settledAt)) ? Number(obj.settledAt) : Date.now(),
    ...(obj.createdByUid ? { createdByUid: clampStr(obj.createdByUid, 128) } : {}),
    ...(obj.updatedByUid ? { updatedByUid: clampStr(obj.updatedByUid, 128) } : {}),
  };
}

export function sanitizeTripDefinition(raw: unknown): TripDefinition | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const id = clampStr(obj.id, 48).replace(/[^a-zA-Z0-9_\-]/g, '') || makeSafeId('trip');
  const title = clampStr(obj.title, 100) || 'My Trip';
  const startDate = isValidIsoDate(obj.startDate) ? obj.startDate : todayIsoDate();
  const rawEndDate = isValidIsoDate(obj.endDate) ? obj.endDate : addDaysIso(startDate, 2);
  const diff = diffDaysIso(startDate, rawEndDate);
  const totalDays = Math.max(1, Math.min(MAX_TRIP_DAYS, diff >= 0 ? diff + 1 : 1));
  const endDate = addDaysIso(startDate, totalDays - 1);
  const travelers = sanitizeTravelers(obj.travelers);

  const rawLegs = Array.isArray(obj.legs) ? obj.legs.slice(0, 20) : [];
  const legs: TripLeg[] = rawLegs
    .filter((l): l is Record<string, unknown> => Boolean(l && typeof l === 'object'))
    .map((l, idx) => {
      const sd = clampInt(l.startDay, 1, totalDays, 1);
      const ed = clampInt(l.endDay, sd, totalDays, sd);
      return {
        id: clampStr(l.id, 40).replace(/[^a-zA-Z0-9_\-]/g, '') || makeSafeId('leg'),
        name: clampStr(l.name, 60) || `Stop ${idx + 1}`,
        startDay: sd,
        endDay: ed,
        startDate: isValidIsoDate(l.startDate) ? l.startDate : addDaysIso(startDate, sd - 1),
        endDate: isValidIsoDate(l.endDate) ? l.endDate : addDaysIso(startDate, ed - 1),
        accentColor: /^#[0-9a-fA-F]{6}$/.test(clampStr(l.accentColor, 10))
          ? clampStr(l.accentColor, 10)
          : LEG_ACCENT_COLORS[idx % LEG_ACCENT_COLORS.length],
        ...(typeof l.lat === 'number' && Number.isFinite(l.lat) ? { lat: l.lat } : {}),
        ...(typeof l.lon === 'number' && Number.isFinite(l.lon) ? { lon: l.lon } : {}),
        ...(l.marine ? { marine: true } : {}),
        ...(l.cashHeavy ? { cashHeavy: true } : {}),
        ...(l.notes ? { notes: clampStr(l.notes, 200) } : {}),
      };
    });

  if (!legs.length) {
    legs.push({
      id: 'leg_main',
      name: title,
      startDay: 1,
      endDay: totalDays,
      startDate,
      endDate,
      accentColor: LEG_ACCENT_COLORS[0],
    });
  }

  const bookings = (Array.isArray(obj.bookings) ? obj.bookings.slice(0, 60) : [])
    .map(sanitizeBookingItem)
    .filter((b): b is BookingItem => Boolean(b));

  const stays: StayItem[] = (Array.isArray(obj.stays) ? obj.stays.slice(0, 30) : [])
    .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
    .map((s) => {
      const checkIn = isValidIsoDate(s.checkIn) ? s.checkIn : startDate;
      const checkOut = isValidIsoDate(s.checkOut) ? s.checkOut : endDate;
      const rawTiers = Array.isArray(s.tiers) ? s.tiers.slice(0, 5) : undefined;
      const tiers = rawTiers
        ? rawTiers
            .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === 'object'))
            .map((t, i) => ({
              id: clampStr(t.id, 32).replace(/[^a-zA-Z0-9_\-]/g, '') || `tier_${i + 1}`,
              title: clampStr(t.title, 100) || `Option ${i + 1}`,
              est: clampInt(t.est, 0, 50_000_000, 0),
              ...(t.note ? { note: clampStr(t.note, 140) } : {}),
            }))
        : undefined;
      return {
        id: clampStr(s.id, 40).replace(/[^a-zA-Z0-9_\-]/g, '') || makeSafeId('stay'),
        legId: clampStr(s.legId, 40) || legs[0].id,
        title: clampStr(s.title, 120) || 'Stay',
        scope: clampStr(s.scope, 80) || `${formatShortDate(checkIn)} – ${formatShortDate(checkOut)}`,
        checkIn,
        checkOut,
        ...(s.address ? { address: clampStr(s.address, 200) } : {}),
        ...(s.bookingRef ? { bookingRef: clampStr(s.bookingRef, 60) } : {}),
        est: clampInt(s.est, 0, 50_000_000, 0),
        ...(tiers && tiers.length ? { tiers } : {}),
        ...(s.selectedTierId ? { selectedTierId: clampStr(s.selectedTierId, 32) } : {}),
        prepaid: s.prepaid !== false,
        ...(s.paidBy ? { paidBy: clampStr(s.paidBy, 40) } : {}),
      };
    });

  const rawDays = Array.isArray(obj.days) ? obj.days.slice(0, MAX_TRIP_DAYS) : [];
  const days: TripDay[] = [];
  for (let d = 1; d <= totalDays; d++) {
    const iso = addDaysIso(startDate, d - 1);
    const matchingLeg = legs.find((l) => d >= l.startDay && d <= l.endDay) || legs[legs.length - 1];
    const rawDay = rawDays.find((rd) => rd && typeof rd === 'object' && Number((rd as Record<string, unknown>).day) === d) as
      | Record<string, unknown>
      | undefined;

    const rawStops = Array.isArray(rawDay?.stops) ? (rawDay!.stops as unknown[]).slice(0, 20) : [];
    const stops: TripStop[] = rawStops
      .filter((st): st is Record<string, unknown> => Boolean(st && typeof st === 'object'))
      .map((st, idx) => {
        const slotRaw = clampStr(st.slot, 16) as StopSlot;
        const slot = VALID_SLOTS.has(slotRaw) ? slotRaw : (['Morning', 'Afternoon', 'Evening', 'Night'][idx % 4] as StopSlot);
        const maps = Array.isArray(st.maps)
          ? (st.maps as unknown[])
              .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
              .slice(0, 4)
              .map((m) => ({
                label: clampStr(m.label, 48) || 'Open in Maps',
                query: clampStr(m.query, 140) || matchingLeg.name,
              }))
          : [{ label: 'Open in Maps', query: `${clampStr(st.title, 80)} ${matchingLeg.name}` }];
        const highlights = Array.isArray(st.highlights)
          ? (st.highlights as unknown[]).map((h) => clampStr(h, 120)).filter(Boolean).slice(0, 6)
          : [];
        const tags = Array.isArray(st.tags)
          ? (st.tags as unknown[]).map((t) => clampStr(t, 28).toLowerCase()).filter(Boolean).slice(0, 4)
          : ['cafes'];
        return {
          id: clampStr(st.id, 40).replace(/[^a-zA-Z0-9_\-]/g, '') || `d${d}_s${idx + 1}`,
          slot,
          time: clampStr(st.time, 36) || 'Flexible',
          title: clampStr(st.title, 140) || 'Planned stop',
          desc: clampStr(st.desc, 360) || '',
          highlights,
          maps,
          est: clampInt(st.est, 0, 50_000_000, 0),
          ...(st.estNote ? { estNote: clampStr(st.estNote, 160) } : {}),
          tags: tags.length ? tags : ['cafes'],
          ...(st.transitAfter ? { transitAfter: clampStr(st.transitAfter, 140) } : {}),
          ...(st.bookingId ? { bookingId: clampStr(st.bookingId, 40) } : {}),
          legId: clampStr(st.legId, 40) || matchingLeg.id,
        };
      });

    const rawChecks = Array.isArray(rawDay?.checklist) ? (rawDay!.checklist as unknown[]).slice(0, 12) : [];
    const checklist = rawChecks
      .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
      .map((c, idx) => ({
        id: clampStr(c.id, 40).replace(/[^a-zA-Z0-9_\-]/g, '') || `d${d}_c${idx + 1}`,
        text: clampStr(c.text, 160),
      }))
      .filter((c) => Boolean(c.text));

    days.push({
      day: d,
      date: iso,
      shortDate: formatShortDate(iso),
      fullDate: formatFullDate(iso),
      legId: matchingLeg.id,
      region: clampStr(rawDay?.region, 60) || matchingLeg.name,
      title: clampStr(rawDay?.title, 140) || `Day ${d} — ${formatShortDate(iso)} · ${matchingLeg.name}`,
      ...(rawDay?.isTransitDay ? { isTransitDay: true } : {}),
      stops,
      checklist,
    });
  }

  const rawPhases = Array.isArray(obj.phaseChecklists) ? obj.phaseChecklists : [];
  const phaseChecklists: PhaseChecklist[] = (['pre', 'mid', 'end'] as const).map((phaseId) => {
    const found = rawPhases.find((p) => p && typeof p === 'object' && (p as Record<string, unknown>).id === phaseId) as
      | Record<string, unknown>
      | undefined;
    const defaultLabel = phaseId === 'pre' ? 'Pre-Trip' : phaseId === 'mid' ? 'Mid-Trip' : 'End of Trip';
    const defaultSub =
      phaseId === 'pre'
        ? 'Bookings, permits & packing before takeoff'
        : phaseId === 'mid'
          ? 'On-the-ground logistics & timing reminders'
          : 'Wrap-up, check-out & return transfers';
    const rawGroups = Array.isArray(found?.groups) ? (found!.groups as unknown[]).slice(0, 12) : [];
    const groups: PhaseChecklistGroup[] = rawGroups
      .filter((g): g is Record<string, unknown> => Boolean(g && typeof g === 'object'))
      .map((g, gi) => {
        const items = (Array.isArray(g.items) ? (g.items as unknown[]).slice(0, 40) : [])
          .filter((it): it is Record<string, unknown> => Boolean(it && typeof it === 'object'))
          .map((it, ii) => {
            const ctRaw = clampStr(it.checkType, 16);
            const checkType: 'master' | 'packing' | 'day-item' =
              ctRaw === 'master' || ctRaw === 'packing' || ctRaw === 'day-item' ? ctRaw : 'packing';
            return {
              id: clampStr(it.id, 40).replace(/[^a-zA-Z0-9_\-]/g, '') || `${phaseId}_${gi}_${ii}`,
              checkType,
              ...(it.day !== undefined ? { day: clampInt(it.day, 1, totalDays, 1) } : {}),
              text: clampStr(it.text, 180),
            };
          })
          .filter((it) => Boolean(it.text));
        return {
          id: clampStr(g.id, 40).replace(/[^a-zA-Z0-9_\-]/g, '') || `${phaseId}_g${gi + 1}`,
          label: clampStr(g.label, 80) || defaultLabel,
          ...(g.legId ? { legId: clampStr(g.legId, 40) } : {}),
          items,
        };
      })
      .filter((g) => g.items.length > 0);
    return {
      id: phaseId,
      label: clampStr(found?.label, 32) || defaultLabel,
      subtitle: clampStr(found?.subtitle, 120) || defaultSub,
      groups,
    };
  });

  const rules: TripRule[] = (Array.isArray(obj.rules) ? obj.rules.slice(0, 12) : [])
    .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
    .map((r, i) => ({
      id: clampStr(r.id, 32).replace(/[^a-zA-Z0-9_\-]/g, '') || `rule_${i + 1}`,
      title: clampStr(r.title, 80) || 'Important Note',
      desc: clampStr(r.desc, 260),
      ...(r.legId ? { legId: clampStr(r.legId, 40) } : {}),
    }))
    .filter((r) => Boolean(r.desc));

  const milestones: TripMilestone[] = (Array.isArray(obj.milestones) ? obj.milestones.slice(0, 20) : [])
    .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
    .map((m, i) => ({
      id: clampStr(m.id, 32).replace(/[^a-zA-Z0-9_\-]/g, '') || `ms_${i + 1}`,
      date: isValidIsoDate(m.date) ? m.date : startDate,
      label: clampStr(m.label, 120),
      ...(m.legId ? { legId: clampStr(m.legId, 40) } : {}),
    }))
    .filter((m) => Boolean(m.label))
    .sort((a, b) => a.date.localeCompare(b.date));

  const experienceFilters: ExperienceFilter[] = (
    Array.isArray(obj.experienceFilters) && obj.experienceFilters.length
      ? obj.experienceFilters.slice(0, 10)
      : [{ id: 'all', label: 'All Stops' }, ...VIBE_OPTIONS.slice(0, 5)]
  )
    .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object'))
    .map((f) => ({ id: clampStr(f.id, 28).toLowerCase(), label: clampStr(f.label, 36) }))
    .filter((f) => Boolean(f.id && f.label));
  if (!experienceFilters.some((f) => f.id === 'all')) {
    experienceFilters.unshift({ id: 'all', label: 'All Stops' });
  }

  const hasCashHeavy = legs.some((l) => l.cashHeavy);
  const paymentBuckets: PaymentBucket[] =
    Array.isArray(obj.paymentBuckets) && obj.paymentBuckets.length
      ? (obj.paymentBuckets as unknown[])
          .slice(0, 6)
          .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object'))
          .map((p) => ({
            id: clampStr(p.id, 24).replace(/[^a-zA-Z0-9_]/g, '') || 'upi_card',
            label: clampStr(p.label, 28) || 'Payment',
            csvLabel: clampStr(p.csvLabel, 60) || clampStr(p.label, 28) || 'Payment',
            ...(p.isCash ? { isCash: true } : {}),
            ...(p.legId ? { legId: clampStr(p.legId, 40) } : {}),
          }))
      : getDefaultPaymentBuckets(hasCashHeavy);

  const spendCategories: SpendCategory[] =
    Array.isArray(obj.spendCategories) && obj.spendCategories.length
      ? (obj.spendCategories as unknown[])
          .slice(0, 8)
          .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
          .map((c) => {
            const bc = clampStr(c.barClass, 16);
            return {
              id: clampStr(c.id, 24) || 'extras',
              label: clampStr(c.label, 40) || 'Other',
              barClass: bc === 'is-amber' || bc === 'is-stone' ? bc : '',
            };
          })
      : getDefaultSpendCategories();

  const walletFields: WalletFieldSpec[] = (Array.isArray(obj.walletFields) ? obj.walletFields.slice(0, 24) : [])
    .filter((w): w is Record<string, unknown> => Boolean(w && typeof w === 'object'))
    .map((w, i) => ({
      key: clampStr(w.key, 40).replace(/[^a-zA-Z0-9_]/g, '') || `wf_${i + 1}`,
      label: clampStr(w.label, 80) || 'Booking Detail',
      placeholder: clampStr(w.placeholder, 120) || 'Enter reference or details',
      ...(w.isPhone ? { isPhone: true } : {}),
      ...(w.bookingId ? { bookingId: clampStr(w.bookingId, 40) } : {}),
    }));

  const emergencyFields: WalletFieldSpec[] = (Array.isArray(obj.emergencyFields) ? obj.emergencyFields.slice(0, 12) : [])
    .filter((w): w is Record<string, unknown> => Boolean(w && typeof w === 'object'))
    .map((w, i) => ({
      key: clampStr(w.key, 40).replace(/[^a-zA-Z0-9_]/g, '') || `ef_${i + 1}`,
      label: clampStr(w.label, 80) || 'Emergency Contact',
      placeholder: clampStr(w.placeholder, 120) || 'Phone number',
      isPhone: w.isPhone !== false,
    }));

  const rawPrefs = (obj.preferences && typeof obj.preferences === 'object' ? obj.preferences : {}) as Record<string, unknown>;
  const paceRaw = clampStr(rawPrefs.pace, 16);
  const perLegNotesRaw =
    rawPrefs.perLegNotes && typeof rawPrefs.perLegNotes === 'object' && !Array.isArray(rawPrefs.perLegNotes)
      ? (rawPrefs.perLegNotes as Record<string, unknown>)
      : {};
  const perLegNotes: Record<string, string> = {};
  for (const [k, v] of Object.entries(perLegNotesRaw).slice(0, 20)) {
    const clean = clampStr(v, 500);
    if (clean) perLegNotes[clampStr(k, 40)] = clean;
  }

  const now = Date.now();
  const dateLabel = clampStr(obj.dateLabel, 80) || formatDateRangeLabel(startDate, endDate, totalDays);
  const shortTitle = clampStr(obj.shortTitle, 60) || title.slice(0, 40);

  return {
    id,
    schemaVersion: 3,
    title,
    shortTitle,
    dateLabel,
    startDate,
    endDate,
    totalDays,
    defaultBudgetCap: clampInt(obj.defaultBudgetCap, 1000, 50_000_000, DEFAULT_BUDGET_CAP),
    defaultCashBuffer: String(obj.defaultCashBuffer ?? '2000').replace(/[^0-9]/g, '').slice(0, 10) || '0',
    travelers,
    legs,
    bookings,
    stays,
    days,
    phaseChecklists,
    rules,
    weatherBackupNote: clampStr(obj.weatherBackupNote, 400),
    milestones,
    experienceFilters,
    paymentBuckets,
    spendCategories,
    walletFields,
    emergencyFields,
    preferences: {
      vibes: Array.isArray(rawPrefs.vibes) ? rawPrefs.vibes.map((v) => clampStr(v, 28)).filter(Boolean).slice(0, 12) : [],
      pace: paceRaw === 'relaxed' || paceRaw === 'packed' ? paceRaw : 'balanced',
      mustDos: clampStr(rawPrefs.mustDos, 1200),
      constraints: clampStr(rawPrefs.constraints, 800),
      perLegNotes,
    },
    calendarName: clampStr(obj.calendarName, 100) || `${title} (${dateLabel})`,
    calendarProdId: clampStr(obj.calendarProdId, 100) || '-//Trip Pocket Guide//Planner//EN',
    calendarUidPrefix: clampStr(obj.calendarUidPrefix, 48) || `${id}-`,
    createdAt: Number.isFinite(Number(obj.createdAt)) ? Number(obj.createdAt) : now,
    updatedAt: Number.isFinite(Number(obj.updatedAt)) ? Number(obj.updatedAt) : now,
  };
}
