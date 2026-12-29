import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  checkStopAgainstOpenHours,
  computeDurationLabel,
  convertGoogleOpeningHours,
  extractOpenHoursFromHighlights,
  formatTime12h,
  formatTimeRange12h,
  formatTimeRangeDisplay,
  getCarryOverRangeLabel,
  inferSlotFromMinutes,
  parseGoogleMapsUrl,
  parseOpenHoursText,
  parseTimeRange,
  parseTimeToken,
  toMinutes12h,
  upsertOpenHoursInHighlights,
} from '../src/shared/stopSchedule.ts';

describe('stopSchedule (12h AM/PM, opening hours, Maps URLs)', () => {
  it('converts and formats 12-hour AM/PM including noon and midnight', () => {
    assert.equal(toMinutes12h(12, 0, 'AM'), 0);
    assert.equal(toMinutes12h(12, 0, 'PM'), 720);
    assert.equal(toMinutes12h(3, 0, 'PM'), 900);
    assert.equal(toMinutes12h(7, 15, 'PM'), 1155);

    assert.equal(formatTime12h(0), '12:00 AM');
    assert.equal(formatTime12h(720), '12:00 PM');
    assert.equal(formatTime12h(900), '3:00 PM');
    assert.equal(formatTime12h(1425), '11:45 PM');
  });

  it('parses 12h/24h tokens and formats legacy 24h ranges in AM/PM', () => {
    assert.equal(parseTimeToken('9:30 AM'), 570);
    assert.equal(parseTimeToken('3pm'), 900);
    assert.equal(parseTimeToken('14:00'), 840);
    assert.deepEqual(parseTimeRange('3-6 PM'), { startMin: 900, endMin: 1080, endsNextDay: false });
    assert.equal(formatTimeRangeDisplay('14:00 – 16:00'), '2:00 PM – 4:00 PM');
    assert.equal(formatTimeRangeDisplay('09:30'), '9:30 AM');
    assert.equal(formatTimeRangeDisplay('Flexible'), 'Flexible');
  });

  it('handles past-midnight (+1) carry-over, auto-detection, duration, and silent slot inference', () => {
    assert.equal(formatTimeRange12h(1350, 120, true), '10:30 PM – 2:00 AM (+1)');
    assert.equal(formatTimeRange12h(1350, null, true), '10:30 PM (+1)');
    assert.ok(formatTimeRange12h(1350, 120, true).length <= 36);

    assert.deepEqual(parseTimeRange('10:30 PM – 2:00 AM (+1)'), {
      startMin: 1350,
      endMin: 120,
      endsNextDay: true,
    });
    assert.deepEqual(parseTimeRange('10:30 PM – 1:30 AM'), {
      startMin: 1350,
      endMin: 90,
      endsNextDay: true,
    });
    assert.deepEqual(parseTimeRange('11:00 PM (+1)'), {
      startMin: 1380,
      endMin: null,
      endsNextDay: true,
    });
    assert.equal(formatTimeRangeDisplay('10:30 PM – 2:00 AM (+1)'), '10:30 PM – 2:00 AM');
    assert.equal(formatTimeRangeDisplay('11:00 PM (+1)'), '11:00 PM');
    assert.equal(getCarryOverRangeLabel('10:30 PM – 2:00 AM (+1)'), '12:00 AM – 2:00 AM');
    assert.equal(getCarryOverRangeLabel('11:00 PM (+1)'), 'After 12:00 AM');
    assert.equal(getCarryOverRangeLabel('1:00 PM – 3:30 PM'), null);

    assert.equal(computeDurationLabel(780, 930, false), '2h 30m');
    assert.equal(computeDurationLabel(1350, 120, true), '3h 30m');
    assert.equal(computeDurationLabel(1350, null, true), '');

    assert.equal(inferSlotFromMinutes(540), 'Morning');
    assert.equal(inferSlotFromMinutes(840), 'Afternoon');
    assert.equal(inferSlotFromMinutes(1080), 'Evening');
    assert.equal(inferSlotFromMinutes(1350), 'Night');
    assert.equal(inferSlotFromMinutes(null, 'Morning'), 'Morning');
  });

  it('warns when stop time is outside opening hours, ends past close, or lands on a closed weekday', () => {
    const hours = parseOpenHoursText('3:00 PM – 6:00 PM · Closed Fri');
    assert.ok(hours);
    assert.equal(checkStopAgainstOpenHours('3:30 PM – 5:00 PM', hours), null);

    const late = checkStopAgainstOpenHours('7:00 PM', hours);
    assert.ok(late);
    assert.match(late.message, /Outside opening hours/i);
    assert.match(late.message, /7:00 PM/);

    const pastClose = checkStopAgainstOpenHours('5:00 PM – 7:00 PM', hours);
    assert.ok(pastClose);
    assert.match(pastClose.message, /Ends past closing time/i);

    // 2026-12-25 is a Friday
    const closedDay = checkStopAgainstOpenHours('4:00 PM', hours, '2026-12-25');
    assert.ok(closedDay);
    assert.match(closedDay.message, /Friday/i);

    // Overnight venue 6:00 PM – 1:00 AM
    const overnight = parseOpenHoursText('6:00 PM – 1:00 AM');
    assert.ok(overnight);
    assert.equal(checkStopAgainstOpenHours('11:30 PM', overnight), null);
    assert.equal(checkStopAgainstOpenHours('12:15 AM', overnight), null);
    assert.ok(checkStopAgainstOpenHours('3:00 PM', overnight));
  });

  it('stores and replaces opening hours cleanly inside highlights within 6-item limit', () => {
    const initial = ['Great sunset view', 'Carry water', 'Audio guide available', 'Row 4', 'Row 5', 'Row 6'];
    const updated = upsertOpenHoursInHighlights(initial, { openMin: 900, closeMin: 1080, closedDays: [5] });
    assert.equal(updated.length, 6);
    assert.equal(updated[0], 'Hours: 3:00 PM – 6:00 PM · Closed Fri');
    const parsed = extractOpenHoursFromHighlights(updated);
    assert.ok(parsed);
    assert.equal(parsed.openMin, 900);
    assert.equal(parsed.closeMin, 1080);
    assert.deepEqual(parsed.closedDays, [5]);

    const cleared = upsertOpenHoursInHighlights(updated, null);
    assert.equal(extractOpenHoursFromHighlights(cleared), null);
  });

  it('parses full Google Maps URLs and flags short links honestly', () => {
    assert.deepEqual(
      parseGoogleMapsUrl('https://www.google.com/maps/place/Hawa+Mahal/@26.9239,75.8267,17z/data=!3m1'),
      { title: 'Hawa Mahal', mapQuery: 'Hawa Mahal' }
    );
    assert.deepEqual(
      parseGoogleMapsUrl('https://www.google.com/maps/search/?api=1&query=Tapri+Central,+Jaipur'),
      { title: 'Tapri Central', mapQuery: 'Tapri Central, Jaipur' }
    );
    assert.equal(parseGoogleMapsUrl('https://maps.app.goo.gl/abc123')?.isShortLink, true);
    assert.equal(parseGoogleMapsUrl('Just a place name'), null);
  });

  it('converts Google Places regularOpeningHours periods cleanly', () => {
    const periods = [1, 2, 3, 4, 6].map((day) => ({
      open: { day, hour: 9, minute: 30 },
      close: { day, hour: 17, minute: 0 },
    }));
    const spec = convertGoogleOpeningHours({ periods });
    assert.deepEqual(spec, { openMin: 570, closeMin: 1020, closedDays: [0, 5] });
  });
});
