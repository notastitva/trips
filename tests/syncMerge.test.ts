import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildChangeRequestId,
  canonicalEqual,
  classifyMutation,
  sanitizeChangeRequestDoc,
  threeWayMergeRecord,
  touchesProtectedBudgetField,
} from '../src/shared/syncMerge.ts';

describe('threeWayMergeRecord & classifyMutation', () => {
  it('auto-merges disjoint field edits on the same expense record', () => {
    const base = { id: 'e1', title: 'Lunch', amount: 500, notes: 'Cafe', day: 2 };
    const remote = { id: 'e1', title: 'Lunch at Pier', amount: 500, notes: 'Cafe', day: 2 };
    const local = { id: 'e1', title: 'Lunch', amount: 650, notes: 'Cafe', day: 2 };

    const res = threeWayMergeRecord(base, remote, local);
    assert.equal(res.kind, 'auto');
    if (res.kind === 'auto') {
      assert.equal(res.noOp, false);
      assert.equal(res.merged?.title, 'Lunch at Pier');
      assert.equal(res.merged?.amount, 650);
      assert.deepEqual(res.changedFields, ['amount']);
    }
  });

  it('auto-merges identical convergent offline edits as a no-op', () => {
    const base = { id: 'e1', title: 'Taxi', amount: 300 };
    const remote = { id: 'e1', title: 'Airport Taxi', amount: 300, updatedByUid: 'u1', updatedAt: 10 };
    const local = { id: 'e1', title: 'Airport Taxi', amount: 300, updatedByUid: 'u2', updatedAt: 20 };

    const res = threeWayMergeRecord(base, remote, local);
    assert.equal(res.kind, 'auto');
    if (res.kind === 'auto') {
      assert.equal(res.noOp, true);
    }
  });

  it('detects same-field divergent edits as a conflict', () => {
    const base = { id: 'e1', title: 'Dinner', amount: 1000 };
    const remote = { id: 'e1', title: 'Dinner', amount: 1200 };
    const local = { id: 'e1', title: 'Dinner', amount: 1500 };

    const res = threeWayMergeRecord(base, remote, local);
    assert.equal(res.kind, 'conflict');
    if (res.kind === 'conflict') {
      assert.equal(res.conflictKind, 'field_conflict');
      assert.deepEqual(res.conflictingFields, ['amount']);
    }
  });

  it('detects edit-vs-delete conflicts cleanly', () => {
    const base = { id: 'e1', title: 'Snack', amount: 100 };
    const remote = { id: 'e1', title: 'Snack', amount: 200 };
    const res1 = threeWayMergeRecord(base, remote, null);
    assert.equal(res1.kind, 'conflict');
    if (res1.kind === 'conflict') assert.equal(res1.conflictKind, 'edit_vs_delete');

    const res2 = threeWayMergeRecord(base, null, { id: 'e1', title: 'Snack', amount: 250 });
    assert.equal(res2.kind, 'conflict');
    if (res2.kind === 'conflict') assert.equal(res2.conflictKind, 'edit_vs_delete');
  });

  it('auto-merges brand-new offline expense records without conflicts', () => {
    const local = { id: 'e_new', title: 'Ferry', amount: 400 };
    const res = threeWayMergeRecord(null, null, local);
    assert.equal(res.kind, 'auto');
    if (res.kind === 'auto') {
      assert.equal(res.noOp, false);
      assert.equal(res.merged?.title, 'Ferry');
    }
    const decision = classifyMutation({
      targetCollection: 'expenses',
      isOwner: false,
      base: null,
      remote: null,
      local,
      mergeResult: res,
    });
    assert.equal(decision.decision, 'auto_apply');
  });

  it('ignores local view state fields like activeDay and activeTab', () => {
    const base = { version: 3, activeDay: 1, activeTab: 'itinerary', budgetCap: 50000 };
    const remote = { version: 3, activeDay: 3, activeTab: 'budget', budgetCap: 50000 };
    const local = { version: 3, activeDay: 2, activeTab: 'group', budgetCap: 50000 };
    const res = threeWayMergeRecord(base, remote, local);
    assert.equal(res.kind, 'auto');
    if (res.kind === 'auto') assert.equal(res.noOp, true);
  });

  it('routes non-owner edits on protected collections and budget fields to owner review', () => {
    const baseProg = { version: 3, budgetCap: 50000, cashBuffer: '5000' };
    const localProg = { version: 3, budgetCap: 60000, cashBuffer: '5000' };
    assert.equal(touchesProtectedBudgetField(baseProg, localProg), true);

    const budgetDecision = classifyMutation({
      targetCollection: 'meta/progress',
      isOwner: false,
      base: baseProg,
      remote: baseProg,
      local: localProg,
      mergeResult: threeWayMergeRecord(baseProg, baseProg, localProg),
    });
    assert.equal(budgetDecision.decision, 'needs_owner_approval');
    assert.equal(budgetDecision.requestKind, 'budget_change');

    const ownerBudgetDecision = classifyMutation({
      targetCollection: 'meta/progress',
      isOwner: true,
      base: baseProg,
      remote: baseProg,
      local: localProg,
      mergeResult: threeWayMergeRecord(baseProg, baseProg, localProg),
    });
    assert.equal(ownerBudgetDecision.decision, 'auto_apply');

    const planDecision = classifyMutation({
      targetCollection: 'planStops',
      isOwner: false,
      base: { title: 'A' },
      remote: { title: 'A' },
      local: { title: 'B' },
      mergeResult: threeWayMergeRecord({ title: 'A' }, { title: 'A' }, { title: 'B' }),
    });
    assert.equal(planDecision.decision, 'needs_owner_approval');
    assert.equal(planDecision.requestKind, 'plan_change');
  });

  it('routes conflicting expenses, notes, and coverage flags to owner review', () => {
    const conflict = threeWayMergeRecord({ amount: 100 }, { amount: 200 }, { amount: 300 });
    assert.equal(
      classifyMutation({ targetCollection: 'expenses', isOwner: false, base: { amount: 100 }, remote: { amount: 200 }, local: { amount: 300 }, mergeResult: conflict }).requestKind,
      'expense_conflict'
    );
    assert.equal(
      classifyMutation({ targetCollection: 'stopNotes', isOwner: false, base: { note: 'a' }, remote: { note: 'b' }, local: { note: 'c' }, mergeResult: conflict }).requestKind,
      'note_conflict'
    );
    assert.equal(
      classifyMutation({ targetCollection: 'progressFlags', isOwner: false, base: { value: 'done' }, remote: { value: 'skipped' }, local: { value: 'done' }, mergeResult: conflict }).requestKind,
      'coverage_change'
    );
  });

  it('normalizes change request IDs and sanitizes docs safely', () => {
    assert.equal(buildChangeRequestId('op_abc123'), 'cr_op_abc123');
    assert.equal(canonicalEqual({ a: 1, b: [2, 3] }, { b: [2, 3], a: 1 }), true);
    const doc = sanitizeChangeRequestDoc('cr_1234', {
      kind: 'expense_conflict',
      targetCollection: 'expenses',
      targetDocId: 'exp_1',
      summary: 'Dinner amount conflict',
      baseJson: '{"amount":100}',
      currentJson: '{"amount":200}',
      proposedJson: '{"amount":300}',
      conflictFields: ['amount'],
      status: 'pending',
      proposedByUid: 'uid_member',
      proposedByName: 'Alex',
    });
    assert.ok(doc);
    assert.equal(doc?.status, 'pending');
    assert.equal(sanitizeChangeRequestDoc('x', { kind: 'bad' }), null);
  });
});
