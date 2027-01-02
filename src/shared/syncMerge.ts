export const BUDGET_PROTECTED_FIELDS = ['budgetCap', 'cashBuffer'] as const;

export const OWNER_PROTECTED_COLLECTIONS = [
  'meta/plan',
  'planEntries',
  'planStops',
] as const;

export type SyncTargetCollection =
  | 'meta/plan'
  | 'meta/progress'
  | 'planEntries'
  | 'planStops'
  | 'expenses'
  | 'settlements'
  | 'stopNotes'
  | 'wallet'
  | 'customStops'
  | 'customPacking'
  | 'progressFlags';

export type ChangeRequestKind =
  | 'conflict'
  | 'budget_change'
  | 'plan_change'
  | 'coverage_change'
  | 'expense_conflict'
  | 'note_conflict';

export type ChangeRequestStatus = 'pending' | 'accepted' | 'rejected' | 'kept_both';

export interface ChangeRequestRecord {
  id: string;
  kind: ChangeRequestKind;
  targetCollection: SyncTargetCollection;
  targetDocId: string;
  summary: string;
  baseJson: string;
  currentJson: string;
  proposedJson: string;
  conflictFields: string[];
  status: ChangeRequestStatus;
  proposedByUid: string;
  proposedByName: string;
  resolvedByUid: string;
  resolutionNote: string;
  createdAtMs: number;
  updatedAtMs: number;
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

const VALID_KINDS = new Set<string>([
  'conflict',
  'budget_change',
  'plan_change',
  'coverage_change',
  'expense_conflict',
  'note_conflict',
]);

const VALID_STATUSES = new Set<string>(['pending', 'accepted', 'rejected', 'kept_both']);

const IGNORED_MERGE_KEYS = new Set([
  'updatedAt',
  'updatedAtServer',
  'updatedBy',
  'updatedByUid',
  'serverCreatedAt',
  'serverUpdatedAt',
  'activeDay',
  'activeTab',
]);

export const MAX_CHANGE_REQUEST_JSON_LEN = 8000;

export function isOwnerProtectedCollection(col: string): boolean {
  return (OWNER_PROTECTED_COLLECTIONS as readonly string[]).includes(col);
}

export function clampJsonPayload(val: unknown): string {
  if (val === null || val === undefined) return '';
  try {
    const str = typeof val === 'string' ? val : JSON.stringify(val);
    if (str.length <= MAX_CHANGE_REQUEST_JSON_LEN) return str;
    return JSON.stringify({ truncated: true, preview: str.slice(0, 400) });
  } catch {
    return '';
  }
}

export function safeParseJsonRecord(json: string): Record<string, unknown> | null {
  if (!json || !json.trim()) return null;
  try {
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function canonicalEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return a == b;
  if (typeof a !== typeof b) return false;
  if (typeof a !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!canonicalEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
  const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, k)) return false;
    if (!canonicalEqual(objA[k], objB[k])) return false;
  }
  return true;
}

export type ThreeWayMergeResult =
  | {
      kind: 'auto';
      merged: Record<string, unknown> | null;
      changedFields: string[];
      noOp: boolean;
    }
  | {
      kind: 'conflict';
      conflictKind: 'field_conflict' | 'edit_vs_delete';
      conflictingFields: string[];
      mergedNonConflicting: Record<string, unknown> | null;
    };

/**
 * Pure deterministic 3-way field-level merge for Firestore documents.
 * - Untouched remote or disjoint field changes auto-merge cleanly.
 * - Same-field divergent edits or edit-vs-delete produce a conflict for owner review.
 */
export function threeWayMergeRecord(
  base: Record<string, unknown> | null,
  remote: Record<string, unknown> | null,
  local: Record<string, unknown> | null,
  extraIgnoredFields: readonly string[] = []
): ThreeWayMergeResult {
  // Both deleted or never existed
  if (!remote && !local) {
    return { kind: 'auto', merged: null, changedFields: [], noOp: true };
  }
  // Identical state already
  if (remote && local && canonicalEqual(stripIgnored(remote, extraIgnoredFields), stripIgnored(local, extraIgnoredFields))) {
    return { kind: 'auto', merged: { ...local }, changedFields: [], noOp: true };
  }
  // Brand new item added locally (no base, no remote)
  if (!base && !remote && local) {
    return { kind: 'auto', merged: { ...local }, changedFields: Object.keys(local), noOp: false };
  }
  // Created on both sides independently with different content
  if (!base && remote && local) {
    const remoteClean = stripIgnored(remote, extraIgnoredFields);
    const localClean = stripIgnored(local, extraIgnoredFields);
    const conflictingFields: string[] = [];
    const keys = new Set([...Object.keys(remoteClean), ...Object.keys(localClean)]);
    for (const k of keys) {
      if (!canonicalEqual(remoteClean[k], localClean[k])) conflictingFields.push(k);
    }
    return {
      kind: 'conflict',
      conflictKind: 'field_conflict',
      conflictingFields,
      mergedNonConflicting: { ...remote, ...local },
    };
  }
  // Local deleted item
  if (base && !local) {
    if (!remote) {
      return { kind: 'auto', merged: null, changedFields: ['_deleted'], noOp: true };
    }
    const baseClean = stripIgnored(base, extraIgnoredFields);
    const remoteClean = stripIgnored(remote, extraIgnoredFields);
    if (canonicalEqual(baseClean, remoteClean)) {
      return { kind: 'auto', merged: null, changedFields: ['_deleted'], noOp: false };
    }
    return {
      kind: 'conflict',
      conflictKind: 'edit_vs_delete',
      conflictingFields: diffChangedKeys(baseClean, remoteClean),
      mergedNonConflicting: null,
    };
  }
  // Remote deleted item while local edited it
  if (base && !remote && local) {
    const baseClean = stripIgnored(base, extraIgnoredFields);
    const localClean = stripIgnored(local, extraIgnoredFields);
    if (canonicalEqual(baseClean, localClean)) {
      return { kind: 'auto', merged: null, changedFields: [], noOp: true };
    }
    return {
      kind: 'conflict',
      conflictKind: 'edit_vs_delete',
      conflictingFields: diffChangedKeys(baseClean, localClean),
      mergedNonConflicting: { ...local },
    };
  }

  // Standard 3-way merge when base, remote, and local are all objects
  const b = base || {};
  const r = remote || {};
  const l = local || {};
  const ignored = new Set([...IGNORED_MERGE_KEYS, ...extraIgnoredFields]);
  const allKeys = new Set([...Object.keys(b), ...Object.keys(r), ...Object.keys(l)]);

  const merged: Record<string, unknown> = { ...r };
  const changedFields: string[] = [];
  const conflictingFields: string[] = [];

  for (const key of allKeys) {
    if (ignored.has(key)) continue;
    const bv = b[key];
    const rv = r[key];
    const lv = l[key];

    const localChanged = !canonicalEqual(bv, lv);
    const remoteChanged = !canonicalEqual(bv, rv);

    if (!localChanged) continue; // Keep remote
    if (!remoteChanged) {
      if (lv === undefined) delete merged[key];
      else merged[key] = lv;
      changedFields.push(key);
      continue;
    }
    // Both changed: identical convergence auto-merges
    if (canonicalEqual(rv, lv)) {
      continue;
    }
    conflictingFields.push(key);
  }

  if (conflictingFields.length > 0) {
    return {
      kind: 'conflict',
      conflictKind: 'field_conflict',
      conflictingFields,
      mergedNonConflicting: merged,
    };
  }

  return {
    kind: 'auto',
    merged,
    changedFields,
    noOp: changedFields.length === 0,
  };
}

function stripIgnored(obj: Record<string, unknown>, extra: readonly string[]): Record<string, unknown> {
  const ignored = new Set([...IGNORED_MERGE_KEYS, ...extra]);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (ignored.has(k) || v === undefined) continue;
    out[k] = v;
  }
  return out;
}

function diffChangedKeys(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const out: string[] = [];
  for (const k of keys) {
    if (!canonicalEqual(a[k], b[k])) out.push(k);
  }
  return out;
}

export type MutationDecision = 'auto_apply' | 'needs_owner_approval' | 'conflict';

export function touchesProtectedBudgetField(
  base: Record<string, unknown> | null,
  local: Record<string, unknown> | null
): boolean {
  if (!local) return false;
  for (const field of BUDGET_PROTECTED_FIELDS) {
    if (!canonicalEqual(base?.[field], local[field])) return true;
  }
  return false;
}

/**
 * Applies the user's confirmed governance rules:
 * - Owner edits apply directly unless conflicting on another member's update (owner can resolve immediately).
 * - Non-owner edits to meta/plan, planEntries, planStops, or meta/progress (budgetCap / cashBuffer)
 *   ALWAYS route to the owner's Change Request queue (server-enforced in firestore.rules too).
 * - Any true 3-way conflict (expenses, notes, stop coverage flags, etc.) ALWAYS routes to owner.
 * - Non-conflicting additions/edits (new expenses, disjoint edits, notes, packing checks) auto-merge.
 */
export function classifyMutation(params: {
  targetCollection: SyncTargetCollection;
  isOwner: boolean;
  base: Record<string, unknown> | null;
  remote: Record<string, unknown> | null;
  local: Record<string, unknown> | null;
  mergeResult: ThreeWayMergeResult;
}): { decision: MutationDecision; requestKind?: ChangeRequestKind } {
  const { targetCollection, isOwner, base, local, mergeResult } = params;

  if (!isOwner) {
    if (isOwnerProtectedCollection(targetCollection)) {
      return { decision: 'needs_owner_approval', requestKind: 'plan_change' };
    }
    if (targetCollection === 'meta/progress' && touchesProtectedBudgetField(base, local)) {
      return { decision: 'needs_owner_approval', requestKind: 'budget_change' };
    }
  }

  if (mergeResult.kind === 'conflict') {
    if (targetCollection === 'expenses' || targetCollection === 'settlements') {
      return { decision: 'conflict', requestKind: 'expense_conflict' };
    }
    if (targetCollection === 'stopNotes') {
      return { decision: 'conflict', requestKind: 'note_conflict' };
    }
    if (targetCollection === 'progressFlags') {
      return { decision: 'conflict', requestKind: 'coverage_change' };
    }
    if (targetCollection === 'meta/progress') {
      return { decision: 'conflict', requestKind: 'budget_change' };
    }
    if (isOwnerProtectedCollection(targetCollection)) {
      return { decision: 'conflict', requestKind: 'plan_change' };
    }
    return { decision: 'conflict', requestKind: 'conflict' };
  }

  return { decision: 'auto_apply' };
}

export function buildChangeRequestId(opId: string): string {
  const clean = String(opId || '')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 60);
  if (clean.length >= 4) return clean.startsWith('cr_') ? clean : `cr_${clean}`;
  return `cr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function toMs(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (val && typeof val === 'object') {
    const obj = val as { toMillis?: () => number; seconds?: number };
    if (typeof obj.toMillis === 'function') return obj.toMillis();
    if (typeof obj.seconds === 'number') return obj.seconds * 1000;
  }
  return 0;
}

export function sanitizeChangeRequestDoc(id: string, raw: unknown): ChangeRequestRecord | null {
  if (!id || !/^[a-zA-Z0-9_-]{4,128}$/.test(id) || !raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, unknown>;
  const kind = typeof d.kind === 'string' && VALID_KINDS.has(d.kind) ? (d.kind as ChangeRequestKind) : null;
  const targetCollection =
    typeof d.targetCollection === 'string' && VALID_COLLECTIONS.has(d.targetCollection)
      ? (d.targetCollection as SyncTargetCollection)
      : null;
  const status = typeof d.status === 'string' && VALID_STATUSES.has(d.status) ? (d.status as ChangeRequestStatus) : null;
  const targetDocId = typeof d.targetDocId === 'string' ? d.targetDocId.trim().slice(0, 128) : '';
  const proposedByUid = typeof d.proposedByUid === 'string' ? d.proposedByUid.trim().slice(0, 128) : '';
  if (!kind || !targetCollection || !status || !targetDocId || !proposedByUid) return null;

  const conflictFields = Array.isArray(d.conflictFields)
    ? d.conflictFields.filter((f): f is string => typeof f === 'string' && f.length <= 40).slice(0, 20)
    : [];

  return {
    id,
    kind,
    targetCollection,
    targetDocId,
    summary: typeof d.summary === 'string' ? d.summary.trim().slice(0, 160) : 'Change request',
    baseJson: typeof d.baseJson === 'string' ? d.baseJson.slice(0, MAX_CHANGE_REQUEST_JSON_LEN) : '',
    currentJson: typeof d.currentJson === 'string' ? d.currentJson.slice(0, MAX_CHANGE_REQUEST_JSON_LEN) : '',
    proposedJson: typeof d.proposedJson === 'string' ? d.proposedJson.slice(0, MAX_CHANGE_REQUEST_JSON_LEN) : '',
    conflictFields,
    status,
    proposedByUid,
    proposedByName: typeof d.proposedByName === 'string' ? d.proposedByName.trim().slice(0, 80) : 'Collaborator',
    resolvedByUid: typeof d.resolvedByUid === 'string' ? d.resolvedByUid.trim().slice(0, 128) : '',
    resolutionNote: typeof d.resolutionNote === 'string' ? d.resolutionNote.trim().slice(0, 240) : '',
    createdAtMs: toMs(d.createdAt),
    updatedAtMs: toMs(d.updatedAt),
  };
}
