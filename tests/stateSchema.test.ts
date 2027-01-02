import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_BUDGET_CAP,
  TRIP_CODE_RE,
  computeStateDiff,
  generateTripCode,
  normalizeTripCode,
  sanitizeExpenseForFirestore,
  sanitizeProgressForFirestore,
  sanitizeSettlementForFirestore,
  serializeExpenseForFirestore,
} from '../src/shared/stateSchema.ts';

describe('stateSchema (multi-trip v3)', () => {
  it('generates valid CSPRNG trip codes matching TRIP_CODE_RE', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const code = generateTripCode('JPR');
      assert.match(code, TRIP_CODE_RE);
      assert.match(code, /^JPR-[A-Z0-9]{12}$/);
      assert.equal(seen.has(code), false);
      seen.add(code);
    }
  });

  it('normalizes trip codes safely', () => {
    assert.equal(normalizeTripCode(' jpr-ab12!@# '), 'JPR-AB12');
    assert.equal(normalizeTripCode('x'.repeat(50)).length, 32);
  });

  it('sanitizes progress payloads to firestore.rules bounds (1..60 days)', () => {
    const clean = sanitizeProgressForFirestore({
      version: 99,
      activeDay: 45,
      budgetCap: 250000,
      cashBuffer: '₹3,500abc',
      shadowField: 'should-drop',
      customStops: Array.from({ length: 140 }, (_, i) => ({ id: `cs_${i}` })),
    });

    assert.equal(clean.version, 10);
    assert.equal(clean.activeDay, 45);
    assert.equal(clean.budgetCap, 250000);
    assert.equal(clean.cashBuffer, '3500');
    assert.equal('shadowField' in clean, false);
    assert.equal((clean.customStops as unknown[]).length, 120);

    const defaults = sanitizeProgressForFirestore({});
    assert.equal(defaults.budgetCap, DEFAULT_BUDGET_CAP);
  });

  it('computes minimal field-level diffs for concurrent offline sync safety', () => {
    const prev = sanitizeProgressForFirestore({
      activeDay: 2,
      checkedStops: { s1: true, s2: true },
      stopNotes: { s1: 'old note' },
    });
    const next = sanitizeProgressForFirestore({
      activeDay: 2,
      checkedStops: { s1: true, s3: true },
      stopNotes: { s1: 'new note' },
    });

    const diff = computeStateDiff(prev, next);
    assert.deepEqual(diff, [
      { path: 'checkedStops.s2', value: undefined, isDelete: true },
      { path: 'checkedStops.s3', value: true, isDelete: false },
      { path: 'stopNotes.s1', value: 'new note', isDelete: false },
    ]);
  });

  it('validates expense and settlement documents', () => {
    const exp = sanitizeExpenseForFirestore({
      id: 'ex_1',
      title: 'Lunch',
      day: 12,
      category: 'dining',
      paymentMode: 'upi_card',
      amount: 1200,
      payers: [{ travelerId: 't1', amount: 1200 }],
      splitMode: 'equal',
      participants: [],
    });
    assert.ok(exp && exp.day === 12 && exp.amount === 1200);

    assert.equal(
      sanitizeSettlementForFirestore({ fromTravelerId: 't1', toTravelerId: 't1', amount: 500 }),
      null
    );
    const st = sanitizeSettlementForFirestore({ fromTravelerId: 't1', toTravelerId: 't2', amount: 500 });
    assert.ok(st && st.amount === 500);
  });

  it('serializes payers/participants as bounded JSON strings and decodes both new and legacy formats', () => {
    const payers = Array.from({ length: 20 }, (_, i) => ({ travelerId: `tr_${i}`, amount: 1000 }));
    const participants = Array.from({ length: 20 }, (_, i) => ({ travelerId: `tr_${i}`, amount: 1000, shares: 1 }));
    const clean = sanitizeExpenseForFirestore({
      id: 'ex_20',
      title: 'Big group dinner',
      day: 2,
      category: 'dining',
      paymentMode: 'upi',
      amount: 20000,
      payers,
      splitMode: 'exact',
      participants,
    });
    assert.ok(clean);
    const wire = serializeExpenseForFirestore(clean);
    assert.equal('payers' in wire, false);
    assert.equal('participants' in wire, false);
    assert.equal(typeof wire.payersJson, 'string');
    assert.equal(typeof wire.participantsJson, 'string');
    assert.ok((wire.payersJson as string).length >= 2 && (wire.payersJson as string).length <= 4000);
    assert.ok((wire.participantsJson as string).length >= 2 && (wire.participantsJson as string).length <= 4000);

    const decoded = sanitizeExpenseForFirestore(wire);
    assert.ok(decoded);
    assert.deepEqual(decoded.payers, payers);
    assert.deepEqual(decoded.participants, participants);
  });
});
