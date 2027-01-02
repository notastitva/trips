import {
  DEFAULT_BUDGET_CAP,
  MAX_TRIP_DAYS,
  TRIP_CODE_RE,
  sanitizeExpenseEntry,
  sanitizeSettlementEntry,
  type ExpenseEntry,
  type SettlementEntry,
} from './tripModel.ts';

export { DEFAULT_BUDGET_CAP, TRIP_CODE_RE };

export const ALLOWED_PROGRESS_KEYS = [
  'version',
  'activeDay',
  'budgetCap',
  'cashBuffer',
  'selectedStayTiers',
  'checkedStops',
  'checkedDayItems',
  'checkedMaster',
  'checkedPacking',
  'wallet',
  'paymentModes',
  'stopNotes',
  'skippedStops',
  'stopOrder',
  'customStops',
  'customPacking',
] as const;

export function clampMap(raw: unknown, maxEntries: number): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries = Object.entries(raw as Record<string, unknown>).slice(0, maxEntries);
  const out: Record<string, unknown> = {};
  for (const [k, v] of entries) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export function sanitizeProgressForFirestore(raw: Record<string, unknown>): Record<string, unknown> {
  const version = Math.max(1, Math.min(10, Math.round(Number(raw.version) || 3)));
  const activeDay = Math.max(1, Math.min(MAX_TRIP_DAYS, Math.round(Number(raw.activeDay) || 1)));
  const budgetCap = Math.max(0, Math.min(50_000_000, Math.round(Number(raw.budgetCap) || DEFAULT_BUDGET_CAP)));
  const cashBuffer = String(raw.cashBuffer ?? '').replace(/[^0-9]/g, '').slice(0, 16);

  const customStops = Array.isArray(raw.customStops) ? raw.customStops.slice(0, 120) : [];
  const customPacking = Array.isArray(raw.customPacking) ? raw.customPacking.slice(0, 120) : [];

  const payload: Record<string, unknown> = {
    version,
    activeDay,
    budgetCap,
    cashBuffer,
    selectedStayTiers: clampMap(raw.selectedStayTiers, 30),
    checkedStops: clampMap(raw.checkedStops, 400),
    checkedDayItems: clampMap(raw.checkedDayItems, 250),
    checkedMaster: clampMap(raw.checkedMaster, 100),
    checkedPacking: clampMap(raw.checkedPacking, 250),
    wallet: clampMap(raw.wallet, 60),
    paymentModes: clampMap(raw.paymentModes, 400),
    stopNotes: clampMap(raw.stopNotes, 400),
    skippedStops: clampMap(raw.skippedStops, 400),
    stopOrder: clampMap(raw.stopOrder, 60),
    customStops,
    customPacking,
  };

  const strict: Record<string, unknown> = {};
  for (const key of ALLOWED_PROGRESS_KEYS) {
    if (payload[key] !== undefined) strict[key] = payload[key];
  }
  return strict;
}

function parseJsonArrayField(raw: unknown): unknown[] | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function sanitizeExpenseForFirestore(raw: unknown, maxDays = MAX_TRIP_DAYS): ExpenseEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const decodedPayers = parseJsonArrayField(obj.payersJson);
  const decodedParticipants = parseJsonArrayField(obj.participantsJson);
  if (decodedPayers === null && decodedParticipants === null) {
    return sanitizeExpenseEntry(raw, maxDays);
  }
  return sanitizeExpenseEntry(
    {
      ...obj,
      ...(decodedPayers !== null ? { payers: decodedPayers } : {}),
      ...(decodedParticipants !== null ? { participants: decodedParticipants } : {}),
    },
    maxDays
  );
}

/**
 * Serializes a sanitized ExpenseEntry for Firestore storage, replacing raw `payers` /
 * `participants` arrays with bounded JSON strings (`payersJson` / `participantsJson`,
 * 2..4000 chars each) so Firestore Rules enforce strict byte caps in O(1) CEL expressions.
 */
export function serializeExpenseForFirestore(clean: ExpenseEntry): Record<string, unknown> {
  const { payers, participants, ...rest } = clean;
  const payersJson = JSON.stringify(Array.isArray(payers) ? payers : []);
  const participantsJson = JSON.stringify(Array.isArray(participants) ? participants : []);
  return {
    ...rest,
    payersJson,
    participantsJson,
  };
}

export function sanitizeSettlementForFirestore(raw: unknown): SettlementEntry | null {
  return sanitizeSettlementEntry(raw);
}

/**
 * Generates an invite code using CSPRNG (`crypto.getRandomValues`) with rejection-free
 * 32-char alphabet masking (~60 bits of entropy).
 */
export function generateTripCode(prefix = 'TRP'): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const length = 12;
  const bytes = new Uint8Array(length);
  const cryptoObj = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes);
  } else {
    throw new Error('Secure random generator (crypto.getRandomValues) is unavailable in this environment.');
  }
  let suffix = '';
  for (let i = 0; i < length; i++) {
    suffix += alphabet[bytes[i] & 31];
  }
  const cleanPrefix = normalizeTripCode(prefix).slice(0, 10) || 'TRP';
  return `${cleanPrefix}-${suffix}`;
}

export function normalizeTripCode(raw: string): string {
  return String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9\-]/g, '')
    .slice(0, 32);
}

const SAFE_FIELD_KEY_RE = /^[A-Za-z0-9_\-]+$/;
const MAP_SECTIONS = new Set([
  'selectedStayTiers',
  'checkedStops',
  'checkedDayItems',
  'checkedMaster',
  'checkedPacking',
  'wallet',
  'paymentModes',
  'stopNotes',
  'skippedStops',
  'stopOrder',
]);

export interface StateDiffEntry {
  path: string;
  value: unknown;
  isDelete: boolean;
}

/**
 * Computes minimal Firestore dot-path updates between two sanitized progress payloads so
 * concurrent offline edits from different devices to distinct stops/notes never clobber each other.
 */
export function computeStateDiff(
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
  prefix = ''
): StateDiffEntry[] {
  const updates: StateDiffEntry[] = [];
  const base = prefix ? `${prefix}.` : '';

  for (const key of ALLOWED_PROGRESS_KEYS) {
    const prevVal = prev[key];
    const nextVal = next[key];
    if (JSON.stringify(prevVal) === JSON.stringify(nextVal)) continue;

    if (nextVal === undefined) {
      updates.push({ path: `${base}${key}`, value: undefined, isDelete: true });
      continue;
    }

    if (
      MAP_SECTIONS.has(key) &&
      prevVal &&
      nextVal &&
      typeof prevVal === 'object' &&
      typeof nextVal === 'object' &&
      !Array.isArray(prevVal) &&
      !Array.isArray(nextVal)
    ) {
      const prevMap = prevVal as Record<string, unknown>;
      const nextMap = nextVal as Record<string, unknown>;
      const allKeys = new Set([...Object.keys(prevMap), ...Object.keys(nextMap)]);
      const allSafe = Array.from(allKeys).every((k) => SAFE_FIELD_KEY_RE.test(k));

      if (allSafe) {
        for (const subKey of allKeys) {
          const pv = prevMap[subKey];
          const nv = nextMap[subKey];
          if (JSON.stringify(pv) === JSON.stringify(nv)) continue;
          if (nv === undefined) {
            updates.push({ path: `${base}${key}.${subKey}`, value: undefined, isDelete: true });
          } else {
            updates.push({ path: `${base}${key}.${subKey}`, value: nv, isDelete: false });
          }
        }
        continue;
      }
    }

    updates.push({ path: `${base}${key}`, value: nextVal, isDelete: false });
  }

  return updates;
}
