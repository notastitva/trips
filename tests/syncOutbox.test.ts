import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_UPDATE_BUNDLE_BYTES,
  buildOfflineUpdateBundle,
  coalesceOutboxOp,
  enqueueOutboxOp,
  hasAppliedOpId,
  loadOutbox,
  parseOfflineUpdateBundle,
  recordAppliedOpId,
  type OutboxOp,
} from '../src/shared/syncOutbox.ts';

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    get: (k: string) => map.get(k) ?? null,
    set: (k: string, v: string) => {
      map.set(k, v);
    },
    remove: (k: string) => {
      map.delete(k);
    },
  };
}

function makeOp(overrides: Partial<OutboxOp> = {}): OutboxOp {
  return {
    opId: 'op_test_001',
    opType: 'upsert',
    targetCollection: 'expenses',
    targetDocId: 'exp_1',
    summary: 'Edited lunch',
    baseValue: { id: 'exp_1', amount: 100 },
    proposedValue: { id: 'exp_1', amount: 150 },
    authorUid: 'uid_a',
    authorName: 'Asha',
    createdAtMs: 1000,
    updatedAtMs: 1000,
    ...overrides,
  };
}

describe('syncOutbox & .tpg-updates.json bundles', () => {
  it('coalesces repeated offline edits while preserving original baseValue and opId', () => {
    const first = makeOp({ opId: 'op_orig', baseValue: { amount: 100 }, proposedValue: { amount: 150 }, updatedAtMs: 1000 });
    const second = makeOp({ opId: 'op_new', baseValue: { amount: 150 }, proposedValue: { amount: 220 }, updatedAtMs: 2000 });
    const merged = coalesceOutboxOp([first], second);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].opId, 'op_orig');
    assert.deepEqual(merged[0].baseValue, { amount: 100 });
    assert.deepEqual(merged[0].proposedValue, { amount: 220 });
    assert.equal(merged[0].updatedAtMs, 2000);
  });

  it('drops an item created offline and deleted offline before syncing', () => {
    const created = makeOp({ baseValue: null, opType: 'upsert', proposedValue: { amount: 99 } });
    const deleted = makeOp({ baseValue: { amount: 99 }, opType: 'delete', proposedValue: null });
    assert.equal(coalesceOutboxOp([created], deleted).length, 0);
  });

  it('isolates outbox entries per UID and tripCode', () => {
    const storage = makeMemoryStorage();
    enqueueOutboxOp(storage, 'uid_a', 'TRIP-1234', makeOp({ opId: 'op_a' }));
    enqueueOutboxOp(storage, 'uid_b', 'TRIP-1234', makeOp({ opId: 'op_b', authorUid: 'uid_b' }));
    enqueueOutboxOp(storage, 'uid_a', 'TRIP-5678', makeOp({ opId: 'op_c' }));

    assert.deepEqual(loadOutbox(storage, 'uid_a', 'TRIP-1234').map((o) => o.opId), ['op_a']);
    assert.deepEqual(loadOutbox(storage, 'uid_b', 'TRIP-1234').map((o) => o.opId), ['op_b']);
    assert.deepEqual(loadOutbox(storage, 'uid_a', 'TRIP-5678').map((o) => o.opId), ['op_c']);
  });

  it('deduplicates applied opIds idempotently', () => {
    const storage = makeMemoryStorage();
    assert.equal(hasAppliedOpId(storage, 'TRIP-1234', 'op_1'), false);
    recordAppliedOpId(storage, 'TRIP-1234', 'op_1');
    recordAppliedOpId(storage, 'TRIP-1234', 'op_1');
    assert.equal(hasAppliedOpId(storage, 'TRIP-1234', 'op_1'), true);
    assert.equal(hasAppliedOpId(storage, 'TRIP-9999', 'op_1'), false);
  });

  it('builds and validates .tpg-updates.json bundles with tripCode and size limits', () => {
    const bundle = buildOfflineUpdateBundle('GOA-1234', 'uid_a', 'Asha', [makeOp()]);
    const parsed = parseOfflineUpdateBundle(JSON.stringify(bundle), 'GOA-1234');
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.bundle.tripCode, 'GOA-1234');
      assert.equal(parsed.bundle.ops.length, 1);
    }

    const wrongTrip = parseOfflineUpdateBundle(JSON.stringify(bundle), 'LEH-9999');
    assert.equal(wrongTrip.ok, false);

    const badFormat = parseOfflineUpdateBundle(JSON.stringify({ format: 'other', ops: [] }), 'GOA-1234');
    assert.equal(badFormat.ok, false);

    const oversized = JSON.stringify({ ...bundle, pad: 'x'.repeat(MAX_UPDATE_BUNDLE_BYTES + 10) });
    assert.equal(parseOfflineUpdateBundle(oversized, 'GOA-1234').ok, false);
  });
});
