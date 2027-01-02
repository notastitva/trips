import {
  addDaysIso,
  formatDateRangeLabel,
  formatShortDate,
  getDefaultProgress,
  isValidIsoDate,
  makeSafeId,
  sanitizeExpenseEntry,
  sanitizeSettlementEntry,
  sanitizeTripDefinition,
  todayIsoDate,
  type ExpenseEntry,
  type SettlementEntry,
  type TripDefinition,
  type TripHubIndex,
  type TripProgress,
  type TripSummaryMeta,
  type TripWizardDraft,
} from './tripModel.ts';

export const HUB_INDEX_KEY = 'tpg_hub_index_v3';
export const THEME_KEY = 'tpg_theme_v1';
export const WEATHER_CACHE_KEY = 'tpg_weather_cache_v1';
export const CLOUD_HINT_KEY = 'tpg_cloud_was_signed_in_v1';
export const WIZARD_DRAFT_KEY = 'tpg_wizard_draft_v1';

const PLAN_PREFIX = 'tpg_plan_v3_';
const PROGRESS_PREFIX = 'tpg_progress_v3_';
const EXPENSES_PREFIX = 'tpg_expenses_v3_';
const SETTLEMENTS_PREFIX = 'tpg_settlements_v3_';

export interface StorageAdapter {
  get: (key: string) => string | null;
  set: (key: string, value: string) => void;
  remove?: (key: string) => void;
}

export function createBrowserStorageAdapter(): StorageAdapter {
  const memory: Record<string, string> = {};
  return {
    get(key) {
      try {
        const val = window.localStorage.getItem(key);
        return val !== null ? val : memory[key] || null;
      } catch {
        return memory[key] || null;
      }
    },
    set(key, value) {
      memory[key] = value;
      try {
        window.localStorage.setItem(key, value);
      } catch {
        /* Handled by SafeStorage quota warning in controller */
      }
    },
    remove(key) {
      delete memory[key];
      try {
        window.localStorage.removeItem(key);
      } catch {
        /* ignore */
      }
    },
  };
}

export function buildSummaryMeta(trip: TripDefinition, cloudCode?: string, ownerUid?: string): TripSummaryMeta {
  const activeCount = trip.travelers.filter((t) => !t.isFormer).length || trip.travelers.length || 1;
  return {
    id: trip.id,
    title: trip.title,
    dateLabel: trip.dateLabel,
    ...(trip.startDate ? { startDate: trip.startDate } : {}),
    ...(trip.endDate ? { endDate: trip.endDate } : {}),
    legsLabel: trip.legs.map((l) => l.name).join(' → '),
    totalDays: trip.totalDays,
    travelerCount: activeCount,
    ...(cloudCode ? { cloudCode } : {}),
    ...(ownerUid ? { ownerUid } : {}),
    updatedAt: trip.updatedAt || Date.now(),
  };
}

/**
 * Returns only the trips visible to the given signed-in Google UID.
 * When signed out (empty/null UID), returns [] so private bookings, PNRs, and expenses
 * stay locked on shared devices without deleting offline caches.
 */
export function filterTripsForUser(
  trips: TripSummaryMeta[],
  currentUid: string | null | undefined,
  memberCloudCodes?: ReadonlySet<string>
): TripSummaryMeta[] {
  const uid = String(currentUid || '').trim();
  if (!uid) return [];
  return trips.filter((t) => {
    if (t.ownerUid && t.ownerUid === uid) return true;
    if (t.cloudCode && memberCloudCodes?.has(t.cloudCode)) return true;
    // Do not expose trips owned by a different UID
    if (t.ownerUid && t.ownerUid !== uid) return false;
    // Do not expose cloud-synced trips unless membership is confirmed
    if (t.cloudCode) return false;
    // Unowned legacy local-only trips (pre-isolation) remain inaccessible once signed out;
    // once signed in, allow the user to see/adopt them only if no other ownerUid exists.
    return true;
  });
}

export function loadHubIndex(store: StorageAdapter): TripHubIndex {
  try {
    const raw = store.get(HUB_INDEX_KEY);
    if (!raw) return { activeTripId: '', trips: [] };
    const parsed = JSON.parse(raw) as Partial<TripHubIndex>;
    const trips = Array.isArray(parsed.trips)
      ? parsed.trips.filter((t) => Boolean(t && typeof t.id === 'string' && typeof t.title === 'string'))
      : [];
    const activeTripId =
      typeof parsed.activeTripId === 'string' && trips.some((t) => t.id === parsed.activeTripId)
        ? parsed.activeTripId
        : trips[0]?.id || '';
    return { activeTripId, trips };
  } catch {
    return { activeTripId: '', trips: [] };
  }
}

export function saveHubIndex(store: StorageAdapter, index: TripHubIndex): void {
  store.set(HUB_INDEX_KEY, JSON.stringify(index));
}

export function loadTripPlan(store: StorageAdapter, tripId: string): TripDefinition | null {
  if (!tripId) return null;
  try {
    const raw = store.get(PLAN_PREFIX + tripId);
    if (!raw) return null;
    return sanitizeTripDefinition(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function saveTripPlan(
  store: StorageAdapter,
  trip: TripDefinition,
  cloudCode?: string,
  ownerUid?: string
): void {
  store.set(PLAN_PREFIX + trip.id, JSON.stringify(trip));
  const index = loadHubIndex(store);
  const existingIdx = index.trips.findIndex((t) => t.id === trip.id);
  const existingCloud = existingIdx >= 0 ? index.trips[existingIdx].cloudCode : undefined;
  const existingOwner = existingIdx >= 0 ? index.trips[existingIdx].ownerUid : undefined;
  const meta = buildSummaryMeta(
    trip,
    cloudCode !== undefined ? cloudCode : existingCloud,
    ownerUid !== undefined ? ownerUid : existingOwner
  );
  if (existingIdx >= 0) {
    index.trips[existingIdx] = meta;
  } else {
    index.trips.unshift(meta);
  }
  index.trips.sort((a, b) => b.updatedAt - a.updatedAt);
  if (!index.activeTripId) index.activeTripId = trip.id;
  saveHubIndex(store, index);
}

export function setActiveTripId(store: StorageAdapter, tripId: string): void {
  const index = loadHubIndex(store);
  index.activeTripId = tripId;
  saveHubIndex(store, index);
}

export function updateTripCloudCode(store: StorageAdapter, tripId: string, cloudCode: string): void {
  const index = loadHubIndex(store);
  const meta = index.trips.find((t) => t.id === tripId);
  if (meta) {
    meta.cloudCode = cloudCode || undefined;
    saveHubIndex(store, index);
  }
}

export function updateTripOwnerUid(store: StorageAdapter, tripId: string, ownerUid: string): void {
  const index = loadHubIndex(store);
  const meta = index.trips.find((t) => t.id === tripId);
  if (meta && ownerUid) {
    meta.ownerUid = ownerUid;
    saveHubIndex(store, index);
  }
}

export function loadTripProgress(store: StorageAdapter, trip: TripDefinition): TripProgress {
  const base = getDefaultProgress(trip);
  try {
    const raw = store.get(PROGRESS_PREFIX + trip.id);
    if (!raw) return base;
    const parsed = JSON.parse(raw) as Partial<TripProgress>;
    if (!parsed || typeof parsed !== 'object') return base;
    return {
      ...base,
      ...parsed,
      version: 3,
      activeTab:
        parsed.activeTab === 'itinerary' ||
        parsed.activeTab === 'logistics' ||
        parsed.activeTab === 'budget' ||
        parsed.activeTab === 'group'
          ? parsed.activeTab
          : base.activeTab,
      activeDay:
        Number(parsed.activeDay) >= 1 && Number(parsed.activeDay) <= trip.totalDays
          ? Math.round(Number(parsed.activeDay))
          : 1,
      budgetCap: Number.isFinite(Number(parsed.budgetCap)) && Number(parsed.budgetCap) >= 1000
        ? Math.round(Number(parsed.budgetCap))
        : base.budgetCap,
      cashBuffer: String(parsed.cashBuffer ?? base.cashBuffer).replace(/[^0-9]/g, '').slice(0, 10),
      selectedStayTiers: parsed.selectedStayTiers && typeof parsed.selectedStayTiers === 'object' ? parsed.selectedStayTiers : {},
      checkedStops: parsed.checkedStops && typeof parsed.checkedStops === 'object' ? parsed.checkedStops : {},
      checkedDayItems: parsed.checkedDayItems && typeof parsed.checkedDayItems === 'object' ? parsed.checkedDayItems : {},
      checkedMaster: parsed.checkedMaster && typeof parsed.checkedMaster === 'object' ? parsed.checkedMaster : {},
      checkedPacking: parsed.checkedPacking && typeof parsed.checkedPacking === 'object' ? parsed.checkedPacking : {},
      wallet: parsed.wallet && typeof parsed.wallet === 'object' ? parsed.wallet : {},
      paymentModes: parsed.paymentModes && typeof parsed.paymentModes === 'object' ? parsed.paymentModes : {},
      stopNotes: parsed.stopNotes && typeof parsed.stopNotes === 'object' ? parsed.stopNotes : {},
      skippedStops: parsed.skippedStops && typeof parsed.skippedStops === 'object' ? parsed.skippedStops : {},
      stopOrder: parsed.stopOrder && typeof parsed.stopOrder === 'object' ? parsed.stopOrder : {},
      customStops: Array.isArray(parsed.customStops) ? parsed.customStops : [],
      customPacking: Array.isArray(parsed.customPacking) ? parsed.customPacking : [],
    };
  } catch {
    return base;
  }
}

export function saveTripProgress(store: StorageAdapter, tripId: string, progress: TripProgress): void {
  store.set(PROGRESS_PREFIX + tripId, JSON.stringify(progress));
}

export function loadTripExpenses(store: StorageAdapter, tripId: string, maxDays = 60): Record<string, ExpenseEntry> {
  try {
    const raw = store.get(EXPENSES_PREFIX + tripId);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, ExpenseEntry> = {};
    for (const [k, v] of Object.entries(parsed || {})) {
      const clean = sanitizeExpenseEntry(v, maxDays);
      if (clean) out[clean.id || k] = clean;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveTripExpenses(store: StorageAdapter, tripId: string, expenses: Record<string, ExpenseEntry>): void {
  store.set(EXPENSES_PREFIX + tripId, JSON.stringify(expenses));
}

export function loadTripSettlements(store: StorageAdapter, tripId: string): Record<string, SettlementEntry> {
  try {
    const raw = store.get(SETTLEMENTS_PREFIX + tripId);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, SettlementEntry> = {};
    for (const [k, v] of Object.entries(parsed || {})) {
      const clean = sanitizeSettlementEntry(v);
      if (clean) out[clean.id || k] = clean;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveTripSettlements(
  store: StorageAdapter,
  tripId: string,
  settlements: Record<string, SettlementEntry>
): void {
  store.set(SETTLEMENTS_PREFIX + tripId, JSON.stringify(settlements));
}

export function deleteTripData(store: StorageAdapter, tripId: string): TripHubIndex {
  store.remove?.(PLAN_PREFIX + tripId);
  store.remove?.(PROGRESS_PREFIX + tripId);
  store.remove?.(EXPENSES_PREFIX + tripId);
  store.remove?.(SETTLEMENTS_PREFIX + tripId);
  const index = loadHubIndex(store);
  index.trips = index.trips.filter((t) => t.id !== tripId);
  if (index.activeTripId === tripId) {
    index.activeTripId = index.trips[0]?.id || '';
  }
  saveHubIndex(store, index);
  return index;
}

export function loadWizardDraft(store: StorageAdapter): TripWizardDraft | null {
  try {
    const raw = store.get(WIZARD_DRAFT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<TripWizardDraft>;
    if (!parsed || typeof parsed !== 'object') return null;
    const rawStep = Math.round(Number(parsed.step) || 1);
    const step = (Math.max(1, Math.min(5, rawStep)) as 1 | 2 | 3 | 4 | 5);
    return {
      ...(parsed as TripWizardDraft),
      step,
      inputMode: parsed.inputMode === 'text' ? 'text' : 'bookings',
      manualLocations: Array.isArray(parsed.manualLocations) ? parsed.manualLocations : [],
      bookings: Array.isArray(parsed.bookings) ? parsed.bookings : [],
      travelers: Array.isArray(parsed.travelers) ? parsed.travelers : [],
      uploadedDocIds: Array.isArray(parsed.uploadedDocIds) ? parsed.uploadedDocIds : [],
    };
  } catch {
    return null;
  }
}

export function saveWizardDraft(store: StorageAdapter, draft: TripWizardDraft | null): void {
  if (!draft) {
    store.remove?.(WIZARD_DRAFT_KEY);
    return;
  }
  store.set(WIZARD_DRAFT_KEY, JSON.stringify(draft));
}

export interface FullTripBackupBundle {
  format: 'trip-pocket-guide-backup';
  schemaVersion: 3;
  exportedAt: string;
  plan: TripDefinition;
  progress: TripProgress;
  expenses: Record<string, ExpenseEntry>;
  settlements: Record<string, SettlementEntry>;
}

export function createBackupBundle(
  plan: TripDefinition,
  progress: TripProgress,
  expenses: Record<string, ExpenseEntry>,
  settlements: Record<string, SettlementEntry>
): FullTripBackupBundle {
  return {
    format: 'trip-pocket-guide-backup',
    schemaVersion: 3,
    exportedAt: new Date().toISOString(),
    plan,
    progress,
    expenses,
    settlements,
  };
}

export function parseBackupBundle(raw: string): FullTripBackupBundle | null {
  try {
    const parsed = JSON.parse(raw) as Partial<FullTripBackupBundle>;
    if (!parsed || typeof parsed !== 'object') return null;
    const plan = sanitizeTripDefinition(parsed.plan);
    if (!plan) return null;
    const baseProg = getDefaultProgress(plan);
    const progress: TripProgress = {
      ...baseProg,
      ...(parsed.progress && typeof parsed.progress === 'object' ? parsed.progress : {}),
      version: 3,
    };
    const expenses: Record<string, ExpenseEntry> = {};
    for (const [k, v] of Object.entries(parsed.expenses || {})) {
      const clean = sanitizeExpenseEntry(v, plan.totalDays);
      if (clean) expenses[clean.id || k] = clean;
    }
    const settlements: Record<string, SettlementEntry> = {};
    for (const [k, v] of Object.entries(parsed.settlements || {})) {
      const clean = sanitizeSettlementEntry(v);
      if (clean) settlements[clean.id || k] = clean;
    }
    return {
      format: 'trip-pocket-guide-backup',
      schemaVersion: 3,
      exportedAt: typeof parsed.exportedAt === 'string' ? parsed.exportedAt : new Date().toISOString(),
      plan,
      progress,
      expenses,
      settlements,
    };
  } catch {
    return null;
  }
}

export function cloneTripAsTemplate(
  source: TripDefinition,
  opts?: { title?: string; startDate?: string; nowMs?: number }
): TripDefinition {
  const nowMs = opts?.nowMs ?? Date.now();
  const newStart =
    opts?.startDate && isValidIsoDate(opts.startDate) ? opts.startDate : todayIsoDate();
  const totalDays = Math.max(1, source.totalDays || source.days.length || 1);
  const newEnd = addDaysIso(newStart, totalDays - 1);
  const rawTitle = (opts?.title || `${source.title} (Copy)`).trim().slice(0, 100);

  const clonedDays = source.days.map((day, idx) => {
    const dDate = addDaysIso(newStart, idx);
    return {
      ...day,
      day: idx + 1,
      date: dDate,
      dateShort: formatShortDate(dDate),
      stops: day.stops.map((st) => ({ ...st, tags: [...(st.tags || [])] })),
      checklist: day.checklist.map((c) => ({ ...c })),
    };
  });

  const clonedBookings = source.bookings.map((b, idx) => ({
    ...b,
    id: makeSafeId('bk'),
    date: addDaysIso(newStart, Math.min(idx, Math.max(0, totalDays - 1))),
    endDate: undefined,
    pnr: undefined,
    prepaid: false,
  }));

  const clonedTravelers = source.travelers
    .filter((t) => !t.isFormer)
    .map((t) => ({ ...t }));

  return sanitizeTripDefinition({
    ...source,
    id: makeSafeId('trip'),
    title: rawTitle || 'Cloned Trip',
    startDate: newStart,
    endDate: newEnd,
    dateLabel: formatDateRangeLabel(newStart, newEnd, totalDays),
    totalDays,
    days: clonedDays,
    bookings: clonedBookings,
    travelers: clonedTravelers.length ? clonedTravelers : source.travelers.slice(0, 1).map((t) => ({ ...t })),
    createdAt: nowMs,
    updatedAt: nowMs,
  })!;
}

