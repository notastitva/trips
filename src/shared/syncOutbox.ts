import { TRIP_CODE_RE, normalizeTripCode } from './stateSchema.ts';
import type { SyncTargetCollection } from './syncMerge.ts';

export const OUTBOX_STORAGE_PREFIX = 'tpg_outbox_v1_';
export const APPLIED_OPS_STORAGE_PREFIX = 'tpg_applied_ops_v1_';
export const MAX_OUTBOX_OPS = 200;
export const MAX_APPLIED_OP_IDS = 500;
export const MAX_UPDATE_BUNDLE_BYTES = 512 * 1024; // 512 KB

export interface OutboxOp {
  opId: string;
  opType: 'upsert' | 'delete';
  targetCollection: SyncTargetCollection;
  targetDocId: string;
  summary: string;
  baseValue: Record<string, unknown> | null;
  proposedValue: Record<string, unknown> | null;
  authorUid: string;
  authorName: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface OfflineUpdateBundle {
  format: 'tpg-offline-updates';
  formatVersion: 1;
  tripCode: string;
  exportedByUid: string;
  exportedByName: string;
  exportedAtMs: number;
  ops: OutboxOp[];
}

interface MiniStorage {
  get: (key: string) => string | null;
  set: (key: string, value: string) => void;
  remove?: (key: string) => void;
}

const VALID_COLLECTIONS = new Set<string>([
  'meta/plan',
  'meta/progress',
  'planEntries',
  'planStops',
  'expenses',
  'settlements',
  'stopNotes',
  'wallet',
  'customStops',
  'customPacking',
  'progressFlags',
]);

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export function makeOutboxOpId(): string {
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
  return `op_${Date.now().toString(36)}_${rand}`;
}

export function outboxStorageKey(uid: string, tripCode: string): string {
  const cleanUid = String(uid || 'anon').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128) || 'anon';
  const cleanCode = normalizeTripCode(tripCode).replace(/[^A-Z0-9-]/g, '').slice(0, 32) || 'LOCAL';
  return `${OUTBOX_STORAGE_PREFIX}${cleanUid}_${cleanCode}`;
}

export function appliedOpsStorageKey(tripCode: string): string {
  const cleanCode = normalizeTripCode(tripCode).replace(/[^A-Z0-9-]/g, '').slice(0, 32) || 'LOCAL';
  return `${APPLIED_OPS_STORAGE_PREFIX}${cleanCode}`;
}

function sanitizeOutboxOp(raw: unknown): OutboxOp | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const opId = typeof o.opId === 'string' && SAFE_ID_RE.test(o.opId) ? o.opId : '';
  const opType = o.opType === 'upsert' || o.opType === 'delete' ? o.opType : null;
  const targetCollection =
    typeof o.targetCollection === 'string' && VALID_COLLECTIONS.has(o.targetCollection)
      ? (o.targetCollection as SyncTargetCollection)
      : null;
  const targetDocId = typeof o.targetDocId === 'string' && SAFE_ID_RE.test(o.targetDocId) ? o.targetDocId : '';
  const authorUid = typeof o.authorUid === 'string' ? o.authorUid.trim().slice(0, 128) : '';
  if (!opId || !opType || !targetCollection || !targetDocId || !authorUid) return null;

  const baseValue =
    o.baseValue && typeof o.baseValue === 'object' && !Array.isArray(o.baseValue)
      ? (o.baseValue as Record<string, unknown>)
      : null;
  const proposedValue =
    o.proposedValue && typeof o.proposedValue === 'object' && !Array.isArray(o.proposedValue)
      ? (o.proposedValue as Record<string, unknown>)
      : null;

  const now = Date.now();
  return {
    opId,
    opType,
    targetCollection,
    targetDocId,
    summary: typeof o.summary === 'string' ? o.summary.trim().slice(0, 140) : `${targetCollection}/${targetDocId}`,
    baseValue,
    proposedValue: opType === 'delete' ? null : proposedValue,
    authorUid,
    authorName: typeof o.authorName === 'string' ? o.authorName.trim().slice(0, 80) : 'Collaborator',
    createdAtMs: typeof o.createdAtMs === 'number' && Number.isFinite(o.createdAtMs) ? o.createdAtMs : now,
    updatedAtMs: typeof o.updatedAtMs === 'number' && Number.isFinite(o.updatedAtMs) ? o.updatedAtMs : now,
  };
}

export function loadOutbox(storage: MiniStorage, uid: string, tripCode: string): OutboxOp[] {
  if (!uid || !tripCode) return [];
  try {
    const raw = storage.get(outboxStorageKey(uid, tripCode));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(sanitizeOutboxOp)
      .filter((x): x is OutboxOp => Boolean(x))
      .slice(-MAX_OUTBOX_OPS);
  } catch {
    return [];
  }
}

export function saveOutbox(storage: MiniStorage, uid: string, tripCode: string, ops: OutboxOp[]): void {
  if (!uid || !tripCode) return;
  const key = outboxStorageKey(uid, tripCode);
  try {
    if (!ops.length) {
      if (storage.remove) storage.remove(key);
      else storage.set(key, '[]');
      return;
    }
    storage.set(key, JSON.stringify(ops.slice(-MAX_OUTBOX_OPS)));
  } catch {
    /* ignore quota errors */
  }
}

/**
 * Adds an offline mutation to the outbox, coalescing consecutive edits targeting the
 * same (targetCollection, targetDocId) while preserving the ORIGINAL baseValue so
 * 3-way merge remains accurate across multiple offline edits.
 */
export function coalesceOutboxOp(existing: OutboxOp[], nextOp: OutboxOp): OutboxOp[] {
  const idx = existing.findIndex(
    (op) => op.targetCollection === nextOp.targetCollection && op.targetDocId === nextOp.targetDocId
  );
  if (idx < 0) {
    return [...existing, nextOp].slice(-MAX_OUTBOX_OPS);
  }
  const prev = existing[idx];
  const merged: OutboxOp = {
    ...nextOp,
    // Keep original opId if still pending locally, preserve original baseValue!
    opId: prev.opId,
    baseValue: prev.baseValue,
    createdAtMs: prev.createdAtMs,
    updatedAtMs: Math.max(prev.updatedAtMs, nextOp.updatedAtMs),
  };
  // If created offline and then deleted offline before ever syncing, drop both cleanly
  if (prev.baseValue === null && nextOp.opType === 'delete') {
    return existing.filter((_, i) => i !== idx);
  }
  const copy = existing.slice();
  copy[idx] = merged;
  return copy;
}

export function enqueueOutboxOp(storage: MiniStorage, uid: string, tripCode: string, op: OutboxOp): OutboxOp[] {
  const next = coalesceOutboxOp(loadOutbox(storage, uid, tripCode), op);
  saveOutbox(storage, uid, tripCode, next);
  return next;
}

export function dequeueOutboxOp(storage: MiniStorage, uid: string, tripCode: string, opId: string): OutboxOp[] {
  const next = loadOutbox(storage, uid, tripCode).filter((op) => op.opId !== opId);
  saveOutbox(storage, uid, tripCode, next);
  return next;
}

export function clearOutbox(storage: MiniStorage, uid: string, tripCode: string): void {
  saveOutbox(storage, uid, tripCode, []);
}

export function loadAppliedOpIds(storage: MiniStorage, tripCode: string): string[] {
  if (!tripCode) return [];
  try {
    const raw = storage.get(appliedOpsStorageKey(tripCode));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((id): id is string => typeof id === 'string' && SAFE_ID_RE.test(id))
      .slice(-MAX_APPLIED_OP_IDS);
  } catch {
    return [];
  }
}

export function hasAppliedOpId(storage: MiniStorage, tripCode: string, opId: string): boolean {
  return loadAppliedOpIds(storage, tripCode).includes(opId);
}

export function recordAppliedOpId(storage: MiniStorage, tripCode: string, opId: string): void {
  if (!tripCode || !SAFE_ID_RE.test(opId)) return;
  const current = loadAppliedOpIds(storage, tripCode);
  if (current.includes(opId)) return;
  const next = [...current, opId].slice(-MAX_APPLIED_OP_IDS);
  try {
    storage.set(appliedOpsStorageKey(tripCode), JSON.stringify(next));
  } catch {
    /* ignore */
  }
}

/**
 * Builds a minimal delta bundle (.tpg-updates.json) containing ONLY the user's queued
 * outbox edits — never local Vault documents or raw invite emails.
 */
export function buildOfflineUpdateBundle(
  tripCode: string,
  exportedByUid: string,
  exportedByName: string,
  ops: OutboxOp[]
): OfflineUpdateBundle {
  const code = normalizeTripCode(tripCode);
  if (!TRIP_CODE_RE.test(code)) throw new Error('Invalid trip code.');
  return {
    format: 'tpg-offline-updates',
    formatVersion: 1,
    tripCode: code,
    exportedByUid: String(exportedByUid || '').slice(0, 128),
    exportedByName: String(exportedByName || 'Collaborator').trim().slice(0, 80) || 'Collaborator',
    exportedAtMs: Date.now(),
    ops: ops.slice(-MAX_OUTBOX_OPS),
  };
}

export function parseOfflineUpdateBundle(
  rawJson: string,
  expectedTripCode: string
): { ok: true; bundle: OfflineUpdateBundle } | { ok: false; error: string } {
  if (!rawJson || typeof rawJson !== 'string') {
    return { ok: false, error: 'Empty update file.' };
  }
  const byteLen = new TextEncoder().encode(rawJson).byteLength;
  if (byteLen > MAX_UPDATE_BUNDLE_BYTES) {
    return { ok: false, error: 'Update file exceeds the 512 KB safety limit.' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, error: 'Invalid JSON update file.' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Invalid update bundle format.' };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.format !== 'tpg-offline-updates' || obj.formatVersion !== 1) {
    return { ok: false, error: 'Not a recognized Trip Pocket Guide offline update file (.tpg-updates.json).' };
  }
  const code = normalizeTripCode(typeof obj.tripCode === 'string' ? obj.tripCode : '');
  const expected = normalizeTripCode(expectedTripCode);
  if (!TRIP_CODE_RE.test(code)) {
    return { ok: false, error: 'Update file has an invalid trip code.' };
  }
  if (expected && code !== expected) {
    return { ok: false, error: `Update file is for trip ${code}, not active trip ${expected}.` };
  }
  const rawOps = Array.isArray(obj.ops) ? obj.ops : [];
  if (rawOps.length > MAX_OUTBOX_OPS) {
    return { ok: false, error: `Too many updates in one file (max ${MAX_OUTBOX_OPS}).` };
  }
  const ops = rawOps.map(sanitizeOutboxOp).filter((x): x is OutboxOp => Boolean(x));
  if (!ops.length) {
    return { ok: false, error: 'No valid offline updates found in this file.' };
  }
  return {
    ok: true,
    bundle: {
      format: 'tpg-offline-updates',
      formatVersion: 1,
      tripCode: code,
      exportedByUid: typeof obj.exportedByUid === 'string' ? obj.exportedByUid.slice(0, 128) : '',
      exportedByName: typeof obj.exportedByName === 'string' ? obj.exportedByName.trim().slice(0, 80) : 'Collaborator',
      exportedAtMs: typeof obj.exportedAtMs === 'number' && Number.isFinite(obj.exportedAtMs) ? obj.exportedAtMs : Date.now(),
      ops,
    },
  };
}
