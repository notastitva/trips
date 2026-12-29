import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  diffRecordMap,
  reassemblePlanFromSubcollections,
  reassembleProgressFromSubcollections,
  splitPlanForSubcollections,
  splitProgressForSubcollections,
  toSafeDocId,
} from '../src/shared/firestoreSubcollections.ts';
import { buildOfflineTripDefinition } from '../src/shared/tripPlannerEngine.ts';
import { getDefaultProgress, type TripProgress } from '../src/shared/tripModel.ts';

describe('firestoreSubcollections (Option 2 flat 5/5 schema)', () => {
  it('generates safe Firestore document IDs within bounds', () => {
    assert.match(toSafeDocId('sn', 'd1/stop:1?x=2'), /^[a-zA-Z0-9_-]{1,128}$/);
    assert.match(toSafeDocId('wl', ''), /^[a-zA-Z0-9_-]{1,128}$/);
    assert.ok(toSafeDocId('bk', 'a'.repeat(300)).length <= 128);
  });

  it('round-trips a TripDefinition through core + planEntries + planStops losslessly', () => {
    const plan = buildOfflineTripDefinition({
      step: 5,
      title: 'Goa Escape',
      startDate: '2027-02-12',
      endDate: '2027-02-15',
      manualLocations: ['North Goa', 'South Goa'],
      bookings: [
        {
          id: 'bk_1',
          type: 'flight',
          label: 'IndiGo 6E-101',
          from: 'DEL',
          to: 'GOI',
          destination: 'North Goa',
          date: '2027-02-12',
          startTime: '08:00',
          endTime: '10:30',
          cost: 8000,
          prepaid: true,
        },
      ],
      budgetCap: 50000,
      cashBuffer: '3000',
      hasCashHeavyLeg: false,
      travelers: [
        { id: 'tr_me', name: 'Aman', color: '#0d9488', isGuest: false },
        { id: 'tr_2', name: 'Priya', color: '#d97706', isGuest: true },
      ],
      preferences: {
        vibes: ['sunset', 'cafes'],
        pace: 'relaxed',
        mustDos: 'Chapora sunset',
        constraints: 'Vegetarian',
        perLegNotes: { 'North Goa': 'Stay near Anjuna' },
      },
      uploadedDocIds: [],
      updatedAt: 1798395000000,
    });

    const split = splitPlanForSubcollections(plan);
    assert.ok(split.core.title === 'Goa Escape');
    assert.ok(split.core.vibes.length === 2);
    assert.ok(split.entries.some((e) => e.kind === 'traveler'));
    assert.ok(split.entries.some((e) => e.kind === 'booking'));
    assert.ok(split.entries.some((e) => e.kind === 'leg_note'));
    assert.ok(split.stops.length > 0);
    assert.ok(split.entries.every((e) => e.payloadJson.length >= 2 && e.payloadJson.length <= 8000));

    const rebuilt = reassemblePlanFromSubcollections(
      split.core as unknown as Record<string, unknown>,
      split.entries,
      split.stops
    );
    assert.ok(rebuilt);
    assert.equal(rebuilt.title, plan.title);
    assert.equal(rebuilt.totalDays, plan.totalDays);
    assert.equal(rebuilt.travelers.length, 2);
    assert.equal(rebuilt.bookings.length, 1);
    assert.equal(rebuilt.days.length, plan.days.length);
    assert.equal(rebuilt.preferences.perLegNotes['North Goa'], 'Stay near Anjuna');
  });

  it('round-trips TripProgress through scalar core + flat subcollections', () => {
    const plan = buildOfflineTripDefinition({
      step: 5,
      title: 'Test Trip',
      startDate: '2027-02-12',
      endDate: '2027-02-13',
      manualLocations: ['Jaipur'],
      bookings: [],
      budgetCap: 30000,
      cashBuffer: '2000',
      hasCashHeavyLeg: false,
      travelers: [{ id: 'tr_me', name: 'Me', color: '#0d9488', isGuest: false }],
      preferences: { vibes: ['heritage'], pace: 'balanced', mustDos: '', constraints: '', perLegNotes: {} },
      uploadedDocIds: [],
      updatedAt: 1798395000000,
    });
    const base = getDefaultProgress(plan);
    const prog: TripProgress = {
      ...base,
      activeDay: 2,
      budgetCap: 42000,
      cashBuffer: '3500',
      selectedStayTiers: { stay_1: 'tier_a' },
      checkedStops: { d1_s1: true },
      checkedDayItems: { d1_c1: true },
      checkedMaster: { m1: true },
      checkedPacking: { pk1: true },
      wallet: { pnr_flight: 'ABC123' },
      paymentModes: { d1_s1: 'upi_card' },
      stopNotes: { d1_s1: 'Arrive before 9 AM' },
      skippedStops: { d2_s2: true },
      stopOrder: { '1': ['d1_s2', 'd1_s1'] },
      customStops: [
        {
          id: 'cs_1',
          day: 1,
          slot: 'Evening',
          time: '18:00',
          title: 'Rooftop Cafe',
          desc: 'Sunset chai',
          highlights: ['Chai', 'View'],
          maps: [{ label: 'Maps', query: 'Rooftop Cafe Jaipur' }],
          est: 600,
          tags: ['cafes'],
          isCustom: true,
        },
      ],
      customPacking: [{ id: 'cp_1', text: 'Power bank', phase: 'pre' }],
    };

    const split = splitProgressForSubcollections(prog);
    const rebuilt = reassembleProgressFromSubcollections({
      core: split.core as unknown as Record<string, unknown>,
      stopNotes: Object.values(split.stopNotes),
      wallet: Object.values(split.wallet),
      customStops: Object.values(split.customStops),
      customPacking: Object.values(split.customPacking),
      flags: Object.values(split.flags),
    });

    assert.equal(rebuilt.activeDay, 2);
    assert.equal(rebuilt.budgetCap, 42000);
    assert.equal(rebuilt.cashBuffer, '3500');
    assert.deepEqual(rebuilt.checkedStops, { d1_s1: true });
    assert.deepEqual(rebuilt.stopNotes, { d1_s1: 'Arrive before 9 AM' });
    assert.deepEqual(rebuilt.wallet, { pnr_flight: 'ABC123' });
    assert.deepEqual(rebuilt.stopOrder, { '1': ['d1_s2', 'd1_s1'] });
    assert.equal(rebuilt.customStops?.[0].title, 'Rooftop Cafe');
    assert.equal(rebuilt.customPacking?.[0].text, 'Power bank');
  });

  it('diffs record maps minimally so only changed documents are written', () => {
    const prev = { a: { v: 1 }, b: { v: 2 }, c: { v: 3 } };
    const next = { a: { v: 1 }, b: { v: 20 }, d: { v: 4 } };
    const diff = diffRecordMap(prev, next);
    assert.deepEqual(diff.upserts, [
      ['b', { v: 20 }],
      ['d', { v: 4 }],
    ]);
    assert.deepEqual(diff.deletes, ['c']);
  });

  it('deduplicates stale tr_<uid> and double-prefixed tr_tr_<uid> traveler docs and preserves isFormer', () => {
    const plan = buildOfflineTripDefinition({
      step: 5,
      title: 'Dream',
      startDate: '2027-01-12',
      endDate: '2027-01-16',
      manualLocations: ['Main Destination'],
      bookings: [],
      budgetCap: 25000,
      cashBuffer: '0',
      hasCashHeavyLeg: false,
      travelers: [{ id: 'tr_u1', name: 'Astitva', uid: 'u1', color: '#0d9488', isGuest: false }],
      preferences: { vibes: ['cafes'], pace: 'balanced', mustDos: '', constraints: '', perLegNotes: {} },
      uploadedDocIds: [],
      updatedAt: 1798395000000,
    });
    const baseCore = splitPlanForSubcollections(plan).core as unknown as Record<string, unknown>;
    const rebuilt = reassemblePlanFromSubcollections(
      baseCore,
      [
        {
          id: 'tr_u1',
          kind: 'traveler',
          sortOrder: 0,
          payloadJson: JSON.stringify({ id: 'tr_u1', name: 'Astitva', uid: 'u1', color: '#0d9488', isGuest: false }),
        },
        {
          id: 'tr_u2',
          kind: 'traveler',
          sortOrder: 1,
          payloadJson: JSON.stringify({ id: 'tr_u2', name: 'Manish', uid: 'u2', color: '#2563eb', isGuest: false }),
        },
        {
          id: 'tr_tr_u2',
          kind: 'traveler',
          sortOrder: 1,
          payloadJson: JSON.stringify({ id: 'tr_u2', name: 'Manish', color: '#2563eb', isGuest: false, isFormer: true }),
        },
      ],
      []
    );
    assert.ok(rebuilt);
    assert.equal(rebuilt.travelers.length, 2);
    const manish = rebuilt.travelers.find((t) => t.id === 'tr_u2');
    assert.ok(manish);
    assert.equal(manish.isFormer, true);
    assert.equal(manish.uid, undefined);
  });
});
