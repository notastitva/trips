import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  adaptTripToUpdatedBookings,
  buildOfflineTripDefinition,
  computeAdaptDiff,
  inferDateRangeAndLegs,
} from '../src/shared/tripPlannerEngine.ts';
import type { BookingItem, TripWizardDraft } from '../src/shared/tripModel.ts';

const SAMPLE_BOOKINGS: BookingItem[] = [
  {
    id: 'b1',
    type: 'flight',
    label: 'IndiGo 6E 201',
    from: 'DEL',
    to: 'JAI',
    destination: 'Jaipur',
    date: '2027-01-10',
    startTime: '08:00',
    endTime: '09:10',
    pnr: 'ABC123',
    cost: 6000,
    prepaid: true,
  },
  {
    id: 'b2',
    type: 'stay',
    label: 'Pink City Haveli',
    destination: 'Jaipur',
    date: '2027-01-10',
    endDate: '2027-01-12',
    cost: 12000,
    prepaid: true,
  },
  {
    id: 'b3',
    type: 'train',
    label: 'Vande Bharat',
    from: 'Jaipur',
    to: 'Udaipur',
    destination: 'Udaipur',
    date: '2027-01-12',
    startTime: '10:15',
    endTime: '16:30',
    cost: 2400,
    prepaid: true,
  },
  {
    id: 'b4',
    type: 'stay',
    label: 'Lakeview Retreat',
    destination: 'Udaipur',
    date: '2027-01-12',
    endDate: '2027-01-15',
    cost: 18000,
    prepaid: true,
  },
];

describe('tripPlannerEngine', () => {
  it('infers multi-location legs, date range, and total booked cost from bookings', () => {
    const inferred = inferDateRangeAndLegs(SAMPLE_BOOKINGS);
    assert.equal(inferred.startDate, '2027-01-10');
    assert.equal(inferred.endDate, '2027-01-15');
    assert.equal(inferred.totalDays, 6);
    assert.equal(inferred.bookedTotal, 38400);
    assert.equal(inferred.legs.length, 2);
    assert.equal(inferred.legs[0].name, 'Jaipur');
    assert.equal(inferred.legs[1].name, 'Udaipur');
  });

  it('warns on tight same-day transfers under 2 hours', () => {
    const bookings: BookingItem[] = [
      { id: 'f1', type: 'flight', label: 'Flight 1', date: '2027-02-01', startTime: '08:00', endTime: '10:00', cost: 0, prepaid: true },
      { id: 'f2', type: 'flight', label: 'Flight 2', date: '2027-02-01', startTime: '11:15', endTime: '13:00', cost: 0, prepaid: true },
    ];
    const inferred = inferDateRangeAndLegs(bookings);
    assert.equal(inferred.transferWarnings.length, 1);
    assert.match(inferred.transferWarnings[0], /Tight connection/);
  });

  it('builds a full offline TripDefinition with dynamic checklists, rules, and wallet fields', () => {
    const draft: TripWizardDraft = {
      step: 4,
      title: 'Rajasthan Loop',
      startDate: '2027-01-10',
      endDate: '2027-01-15',
      manualLocations: [],
      bookings: SAMPLE_BOOKINGS,
      budgetCap: 65000,
      cashBuffer: '3000',
      hasCashHeavyLeg: false,
      travelers: [
        { id: 't1', name: 'Aman', color: '#0d9488', isGuest: false },
        { id: 't2', name: 'Priya', color: '#d97706', isGuest: false },
      ],
      preferences: {
        vibes: ['heritage', 'cafes'],
        pace: 'balanced',
        mustDos: 'Hawa Mahal sunrise',
        constraints: 'Vegetarian only',
        perLegNotes: {},
      },
      uploadedDocIds: [],
      updatedAt: Date.now(),
    };

    const trip = buildOfflineTripDefinition(draft);
    assert.equal(trip.totalDays, 6);
    assert.equal(trip.legs.length, 2);
    assert.equal(trip.stays.length, 2);
    assert.equal(trip.days.length, 6);
    assert.equal(trip.phaseChecklists.length, 3);
    assert.ok(trip.walletFields.length >= 2);
    assert.ok(trip.rules.some((r) => r.desc.includes('Vegetarian')));
    assert.ok(trip.milestones.length >= 3);
    assert.ok(
      trip.days.some((d) => d.stops.some((s) => s.title.includes('Hawa Mahal sunrise'))),
      'Must-do item should surface as a stop card in offline template'
    );
    const allPackText = trip.phaseChecklists.flatMap((p) => p.groups.flatMap((g) => g.items.map((i) => i.text))).join(' ');
    assert.equal(/swimwear/i.test(allPackText), false, 'Inland heritage trip should not include swimwear');
  });

  it('overrides stale fallback dates when bookings carry explicit dates', () => {
    const inferred = inferDateRangeAndLegs(
      [
        { id: 'b1', type: 'flight', label: 'Flight', from: 'DEL', to: 'Jaipur', date: '2027-01-10', cost: 6000, prepaid: true },
        { id: 'b2', type: 'stay', label: 'Stay 1', destination: 'Jaipur', date: '2027-01-10', endDate: '2027-01-12', cost: 12000, prepaid: true },
        { id: 'b3', type: 'stay', label: 'Stay 2', destination: 'Udaipur', date: '2027-01-12', endDate: '2027-01-14', cost: 14000, prepaid: true },
      ],
      [],
      '2027-01-06',
      '2027-01-10'
    );
    assert.equal(inferred.startDate, '2027-01-10');
    assert.equal(inferred.endDate, '2027-01-14');
    assert.equal(inferred.totalDays, 5);
    assert.equal(inferred.legs.length, 2);
    assert.equal(inferred.legs[0].name, 'Jaipur');
    assert.equal(inferred.legs[1].name, 'Udaipur');
    const sumDays = inferred.legs.reduce((s, l) => s + (l.endDay - l.startDay + 1), 0);
    assert.equal(sumDays, inferred.totalDays);
  });

  it('adapts existing trips non-destructively when bookings change', () => {
    const original = buildOfflineTripDefinition({
      step: 4,
      title: 'Rajasthan Loop',
      startDate: '2027-01-10',
      endDate: '2027-01-15',
      manualLocations: [],
      bookings: SAMPLE_BOOKINGS,
      budgetCap: 65000,
      cashBuffer: '3000',
      hasCashHeavyLeg: false,
      travelers: [{ id: 't1', name: 'Aman', color: '#0d9488', isGuest: false }],
      preferences: { vibes: ['heritage'], pace: 'balanced', mustDos: '', constraints: '', perLegNotes: {} },
      uploadedDocIds: [],
      updatedAt: 1,
    });

    original.days[1].stops.push({
      id: 'custom_stop_1',
      slot: 'Evening',
      time: '18:00',
      title: 'Nahargarh Fort Sunset',
      desc: 'Must visit!',
      highlights: [],
      maps: [{ label: 'Maps', query: 'Nahargarh Fort' }],
      est: 500,
      tags: ['heritage'],
    });

    const extendedBookings: BookingItem[] = [
      ...SAMPLE_BOOKINGS,
      {
        id: 'b5',
        type: 'stay',
        label: 'Jodhpur Fort View',
        destination: 'Jodhpur',
        date: '2027-01-15',
        endDate: '2027-01-17',
        cost: 9000,
        prepaid: true,
      },
    ];

    const adapted = adaptTripToUpdatedBookings(original, extendedBookings);
    assert.equal(adapted.totalDays, 8);
    assert.equal(adapted.legs.length, 3);
    assert.ok(adapted.days[1].stops.some((s) => s.title === 'Nahargarh Fort Sunset'));
  });

  it('computes an accurate AdaptTripDiff for unchanged, extended, and shortened trips', () => {
    const base = buildOfflineTripDefinition({
      step: 4,
      title: 'Goa Escape',
      startDate: '2027-02-10',
      endDate: '2027-02-13',
      manualLocations: ['Goa'],
      bookings: [
        { id: 'f1', type: 'flight', label: 'IndiGo 6E', from: 'DEL', to: 'GOI', date: '2027-02-10', cost: 8000, prepaid: true },
        { id: 'h0', type: 'stay', label: 'Coastal Villa', destination: 'Goa', date: '2027-02-10', endDate: '2027-02-13', cost: 12000, prepaid: true },
      ],
      budgetCap: 40000,
      cashBuffer: '2000',
      hasCashHeavyLeg: false,
      travelers: [{ id: 't1', name: 'Aman', color: '#0a7c73', isGuest: false }],
      preferences: { vibes: ['sunset'], pace: 'balanced', mustDos: '', constraints: '', perLegNotes: {} },
      uploadedDocIds: [],
      updatedAt: 1,
    });
    base.days[0].stops.push({
      id: 'custom_d1',
      slot: 'Evening',
      time: '17:30',
      title: 'Chapora Sunset',
      desc: '',
      highlights: [],
      maps: [],
      est: 0,
      tags: ['sunset'],
    });
    base.days[3].stops.push({
      id: 'custom_d4',
      slot: 'Morning',
      time: '10:00',
      title: 'Final Brunch',
      desc: '',
      highlights: [],
      maps: [],
      est: 0,
      tags: ['cafes'],
    });

    const sameDiff = computeAdaptDiff(base, base);
    assert.equal(sameDiff.hasChanges, false);
    assert.equal(sameDiff.dayDelta, 0);
    assert.equal(sameDiff.budgetDelta, 0);

    const shortened = adaptTripToUpdatedBookings(
      base,
      [
        { id: 'f1', type: 'flight', label: 'IndiGo 6E', from: 'DEL', to: 'GOI', date: '2027-02-10', cost: 9500, prepaid: true },
        { id: 'h1', type: 'stay', label: 'Beach Shack', destination: 'Goa', date: '2027-02-10', endDate: '2027-02-12', cost: 6000, prepaid: true },
      ],
      { ...base.preferences, pace: 'relaxed' },
      { title: 'Goa Mini', startDate: '2027-02-10', endDate: '2027-02-12', manualLocations: ['Goa'], budgetCap: 45000 }
    );
    const diff = computeAdaptDiff(base, shortened);
    assert.equal(diff.hasChanges, true);
    assert.equal(diff.titleChanged, true);
    assert.equal(diff.dateRangeChanged, true);
    assert.equal(diff.dayDelta, -1);
    assert.equal(diff.budgetDelta, 5000);
    assert.equal(diff.prefsChanged, true);
    assert.equal(diff.addedBookings.length, 1);
    assert.equal(diff.updatedBookings.length, 1);
    assert.equal(diff.removedBookings.length, 1);
    assert.equal(diff.droppedDaysCount, 1);
    assert.ok(diff.droppedStopsCount >= 1);
    assert.ok(diff.preservedStopsCount >= 1);
  });
});
