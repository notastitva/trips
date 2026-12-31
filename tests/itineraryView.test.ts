import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeDayCompletion,
  formatStopCostDisplay,
  getCarryOverStopsForDay,
  getLegTransitionLabel,
  groupStopsBySlot,
  resolveItineraryView,
  sortStopsChronologically,
} from '../src/shared/itineraryView.ts';
import type { TripDay, TripLeg, TripStop } from '../src/shared/tripModel.ts';

function makeStop(id: string, slot: TripStop['slot'], title: string, time = '10:00'): TripStop {
  return {
    id,
    slot,
    time,
    title,
    desc: '',
    highlights: [],
    maps: [],
    est: 0,
    tags: [],
  };
}

function makeDay(day: number, legId: string, region: string): TripDay {
  return {
    day,
    date: `2027-01-0${day}`,
    shortDate: `${day} Jan`,
    fullDate: `Jan ${day}, 2027`,
    legId,
    region,
    title: `Day ${day}`,
    stops: [],
    checklist: [],
  };
}

describe('itineraryView helpers (Phase 2 timeline)', () => {
  it('groups stops by canonical Morning -> Afternoon -> Evening -> Night order while keeping original index', () => {
    const stops: TripStop[] = [
      makeStop('s1', 'Evening', 'Sunset Point'),
      makeStop('s2', 'Morning', 'Amber Fort'),
      makeStop('s3', 'Night', 'Rooftop Dinner'),
      makeStop('s4', 'Morning', 'Stepwell'),
    ];
    const groups = groupStopsBySlot(stops);
    assert.deepEqual(
      groups.map((g) => g.slot),
      ['Morning', 'Evening', 'Night']
    );
    assert.deepEqual(
      groups[0]?.items.map((x) => ({ id: x.stop.id, index: x.index })),
      [
        { id: 's2', index: 1 },
        { id: 's4', index: 3 },
      ]
    );
    assert.equal(groups[1]?.items[0]?.index, 0);
    assert.equal(groups[2]?.items[0]?.index, 2);
  });

  it('sorts stops chronologically (AM -> PM, Flexible last) and collects past-midnight carry-overs', () => {
    const day1: TripStop[] = [
      makeStop('flex', 'Afternoon', 'Walk around bazaar', 'Flexible'),
      makeStop('eve', 'Evening', 'Sunset Fort', '5:30 PM – 7:00 PM'),
      makeStop('late', 'Night', 'Live Music & Dinner', '10:30 PM – 2:00 AM (+1)'),
      makeStop('startOnly', 'Night', 'Overnight Drive', '11:30 PM (+1)'),
      makeStop('am', 'Morning', 'Breakfast', '8:30 AM'),
    ];
    const sorted = sortStopsChronologically(day1);
    assert.deepEqual(
      sorted.map((x) => x.stop.id),
      ['am', 'eve', 'late', 'startOnly', 'flex']
    );
    assert.equal(sorted[2].endsNextDay, true);
    assert.equal(sorted[3].endsNextDay, true);
    assert.equal(sorted[0].endsNextDay, false);

    assert.equal(getCarryOverStopsForDay(1, () => day1).length, 0);
    const carryOvers = getCarryOverStopsForDay(2, (d) => (d === 1 ? day1 : []));
    assert.deepEqual(
      carryOvers.map((c) => ({ id: c.stop.id, fromDay: c.fromDay, label: c.label })),
      [
        { id: 'late', fromDay: 1, label: '12:00 AM – 2:00 AM' },
        { id: 'startOnly', fromDay: 1, label: 'After 12:00 AM' },
      ]
    );
  });

  it('detects leg/region transitions between consecutive days', () => {
    const legs: TripLeg[] = [
      { id: 'l1', name: 'Delhi', startDate: '2027-01-01', endDate: '2027-01-02', startDay: 1, endDay: 2, accentColor: '#0d9488' },
      { id: 'l2', name: 'Jaipur', startDate: '2027-01-03', endDate: '2027-01-04', startDay: 3, endDay: 4, accentColor: '#d97706' },
    ];
    assert.equal(getLegTransitionLabel(null, makeDay(1, 'l1', 'Delhi'), legs), null);
    assert.equal(getLegTransitionLabel(makeDay(1, 'l1', 'Delhi'), makeDay(2, 'l1', 'Delhi'), legs), null);
    assert.equal(getLegTransitionLabel(makeDay(2, 'l1', 'Delhi'), makeDay(3, 'l2', 'Jaipur'), legs), 'Delhi → Jaipur');
  });

  it('distinguishes actual logged spend from estimated cost', () => {
    assert.deepEqual(formatStopCostDisplay(500, 480), { text: '₹480', kind: 'actual' });
    assert.deepEqual(formatStopCostDisplay(500, 0), { text: '₹0', kind: 'actual' });
    assert.deepEqual(formatStopCostDisplay(500, null), { text: '~₹500', kind: 'est' });
    assert.deepEqual(formatStopCostDisplay(0, null), { text: '', kind: 'none' });
  });

  it('computes bounded day completion percentage and isComplete flag', () => {
    assert.deepEqual(computeDayCompletion(0, 0), { pct: 0, isComplete: false });
    assert.deepEqual(computeDayCompletion(4, 2), { pct: 50, isComplete: false });
    assert.deepEqual(computeDayCompletion(4, 4), { pct: 100, isComplete: true });
    assert.deepEqual(computeDayCompletion(3, 5), { pct: 100, isComplete: true });
  });

  it('prints every day unfiltered regardless of the on-screen day, search, or filter', () => {
    const days = [1, 2, 3].map((day) => ({ day }) as TripDay);
    const view = { activeDay: 2, showAllDays: false, activeFilter: 'food', query: '' };
    const screen = resolveItineraryView(days, view);
    assert.deepEqual(screen.days.map((d) => d.day), [2]);
    assert.equal(screen.singleView, true);
    assert.equal(screen.activeFilter, 'food');
    assert.equal(resolveItineraryView(days, { ...view, query: ' Fort ' }).query, 'fort');

    const print = resolveItineraryView(days, { ...view, query: 'fort' }, true);
    assert.deepEqual(print.days.map((d) => d.day), [1, 2, 3]);
    assert.equal(print.activeFilter, 'all');
    assert.equal(print.query, '');
  });
});
