import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyTripSchedule,
  getTripArtVariant,
  parseDateRangeFromLabel,
} from '../src/shared/tripSchedule.ts';

describe('tripSchedule', () => {
  it('parses same-month, cross-month, cross-year, ISO, and single-date labels', () => {
    assert.deepEqual(parseDateRangeFromLabel('Dec 24–28, 2026', 5), {
      startDate: '2026-12-24',
      endDate: '2026-12-28',
    });
    assert.deepEqual(parseDateRangeFromLabel('Nov 28 – Dec 2, 2026', 5), {
      startDate: '2026-11-28',
      endDate: '2026-12-02',
    });
    assert.deepEqual(parseDateRangeFromLabel('Dec 29 – Jan 3, 2027', 6), {
      startDate: '2026-12-29',
      endDate: '2027-01-03',
    });
    assert.deepEqual(parseDateRangeFromLabel('12–15 Feb 2027', 4), {
      startDate: '2027-02-12',
      endDate: '2027-02-15',
    });
    assert.deepEqual(parseDateRangeFromLabel('2027-01-10 – 2027-01-14', 5), {
      startDate: '2027-01-10',
      endDate: '2027-01-14',
    });
    assert.deepEqual(parseDateRangeFromLabel('Jan 10, 2027', 3), {
      startDate: '2027-01-10',
      endDate: '2027-01-12',
    });
    assert.deepEqual(parseDateRangeFromLabel('Flexible dates', 4), {
      startDate: '',
      endDate: '',
    });
  });

  it('classifies ongoing, upcoming, past, and unscheduled trips accurately', () => {
    const ongoing = classifyTripSchedule(
      { startDate: '2026-12-28', endDate: '2027-01-02', totalDays: 6 },
      '2026-12-30'
    );
    assert.equal(ongoing.bucket, 'ongoing');
    assert.equal(ongoing.badgeText, 'Day 3 of 6');

    const tomorrow = classifyTripSchedule(
      { dateLabel: 'Dec 31, 2026 – Jan 2, 2027', totalDays: 3 },
      '2026-12-30'
    );
    assert.equal(tomorrow.bucket, 'upcoming');
    assert.equal(tomorrow.badgeText, 'Tomorrow');

    const soon = classifyTripSchedule(
      { startDate: '2027-01-10', endDate: '2027-01-14', totalDays: 5 },
      '2026-12-30'
    );
    assert.equal(soon.bucket, 'upcoming');
    assert.equal(soon.badgeText, 'In 11 days');

    const pastRecent = classifyTripSchedule(
      { dateLabel: 'Dec 20–24, 2026', totalDays: 5 },
      '2026-12-30'
    );
    assert.equal(pastRecent.bucket, 'past');
    assert.equal(pastRecent.badgeText, '6d ago');

    const pastOld = classifyTripSchedule(
      { startDate: '2026-08-01', endDate: '2026-08-05', totalDays: 5 },
      '2026-12-30'
    );
    assert.equal(pastOld.bucket, 'past');
    assert.equal(pastOld.badgeText, 'Completed');

    const tbd = classifyTripSchedule({ dateLabel: 'Sometime next year', totalDays: 4 }, '2026-12-30');
    assert.equal(tbd.bucket, 'unscheduled');
    assert.equal(tbd.badgeText, 'Dates TBD');

    assert.ok(ongoing.sortKey < tomorrow.sortKey);
    assert.ok(tomorrow.sortKey < soon.sortKey);
    assert.ok(pastRecent.sortKey < pastOld.sortKey);
  });

  it('picks theme art variants deterministically for destination names', () => {
    assert.equal(getTripArtVariant('Goa Beach Escape'), 'coast');
    assert.equal(getTripArtVariant('Manali Snow Week'), 'mountains');
    assert.equal(getTripArtVariant('Jaipur Heritage Trail'), 'heritage');
    assert.equal(getTripArtVariant('Tokyo City Break'), 'city');
    const a = getTripArtVariant('Mystery Weekend');
    const b = getTripArtVariant('Mystery Weekend');
    assert.equal(a, b);
  });
});
