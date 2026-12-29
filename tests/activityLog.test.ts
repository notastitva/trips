import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  actorInitials,
  buildTripLabelLookup,
  categoryLabel,
  describeProgressActivity,
  filterActivityEvents,
  formatActivityTimeOnly,
  formatActivityTimestamp,
  groupEventsByDate,
  humanizeActivitySummary,
  humanizeOutboxSubLabel,
  makeActivityEventId,
  sanitizeActivityEventDoc,
  scrubActivityText,
  type ActivityEvent,
} from '../src/shared/activityLog.ts';
import type { TripDefinition } from '../src/shared/tripModel.ts';

function makeSamplePlan(): TripDefinition {
  return {
    id: 'trip_jaipur',
    schemaVersion: 3,
    title: 'Jaipur Weekend',
    shortTitle: 'Jaipur',
    dateLabel: 'Jan 2027',
    startDate: '2027-01-10',
    endDate: '2027-01-12',
    totalDays: 3,
    defaultBudgetCap: 25000,
    defaultCashBuffer: '2000',
    travelers: [{ id: 'tr_1', name: 'Astitva', color: '#0d9488', isGuest: false }],
    legs: [],
    bookings: [],
    stays: [
      {
        id: 'st_jaipur',
        legId: 'leg_1',
        title: 'Jaipur Haveli',
        scope: 'All',
        checkIn: '2027-01-10',
        checkOut: '2027-01-12',
        est: 9000,
        prepaid: false,
      },
    ],
    days: [
      {
        day: 2,
        date: '2027-01-11',
        shortDate: '11 Jan',
        fullDate: 'Mon, Jan 11, 2027',
        legId: 'leg_1',
        region: 'Jaipur',
        title: 'Forts & Old City',
        stops: [
          {
            id: 'd2_s1',
            slot: 'Morning',
            time: '09:00',
            title: 'Amber Fort',
            desc: '',
            highlights: [],
            tags: [],
            maps: [],
            est: 500,
            estNote: '',
            transitAfter: '',
          },
        ],
        checklist: [{ id: 'd2_c1', text: 'Book elephant/jeep ride' }],
      },
    ],
    phaseChecklists: [
      {
        id: 'pre',
        label: 'Before',
        subtitle: '',
        groups: [
          {
            id: 'g1',
            label: 'Docs',
            items: [
              { id: 'pk_1', checkType: 'packing', text: 'Sunglasses' },
              { id: 'ms_1', checkType: 'master', text: 'Download offline map' },
            ],
          },
        ],
      },
    ],
    rules: [],
    weatherBackupNote: '',
    milestones: [],
    experienceFilters: [],
    paymentBuckets: [{ id: 'upi', label: 'UPI / Card', csvLabel: 'UPI' }],
    spendCategories: [],
    walletFields: [{ key: 'hotel_pin', label: 'Hotel Entry PIN', placeholder: '' }],
    emergencyFields: [{ key: 'cab_driver', label: 'Cab Driver Phone', placeholder: '', isPhone: true }],
    preferences: { vibes: [], pace: 'balanced', mustDos: '', constraints: '', perLegNotes: {} },
    calendarName: 'Jaipur',
    calendarProdId: 'tpg',
    calendarUidPrefix: 'tpg',
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('activityLog helpers (per-trip audit history)', () => {
  it('masks any raw email addresses before writing to Firestore', () => {
    const out = scrubActivityText('Invited skullmanish1234@gmail.com to Udaipur trip', 160);
    assert.equal(out.includes('skullmanish1234@gmail.com'), false);
    assert.match(out, /sk•••@gmail\.com/);
    assert.equal(scrubActivityText('  hello\n\nworld  ', 160), 'hello world');
    assert.equal(scrubActivityText('a'.repeat(300), 40).length, 40);
  });

  it('generates safe Firestore-compatible activity event IDs', () => {
    const id = makeActivityEventId();
    assert.match(id, /^act_[a-z0-9]+_[a-z0-9]+$/);
  });

  it('sanitizes valid Firestore activity docs and rejects invalid entries', () => {
    assert.equal(sanitizeActivityEventDoc('ev_1', null), null);
    assert.equal(sanitizeActivityEventDoc('ev_1', { category: 'bogus', action: 'x', summary: 'hi' }), null);
    assert.equal(sanitizeActivityEventDoc('ev_1', { category: 'people', action: 'x', summary: '  ' }), null);

    const parsed = sanitizeActivityEventDoc('ev_42', {
      category: 'people',
      action: 'invite_sent',
      summary: 'Invited friend@gmail.com',
      detail: 'Udaipur',
      actorUid: 'uid_owner',
      actorName: 'Astitva',
      createdAt: { toMillis: () => 1735380000000 },
    });
    assert.ok(parsed);
    assert.equal(parsed.id, 'ev_42');
    assert.equal(parsed.category, 'people');
    assert.equal(parsed.summary.includes('friend@gmail.com'), false);
    assert.equal(parsed.actorName, 'Astitva');
    assert.equal(parsed.createdAtMs, 1735380000000);
  });

  it('filters events by category and keeps all for "all"', () => {
    const sample: ActivityEvent[] = [
      {
        id: '1',
        category: 'people',
        action: 'member_joined',
        summary: 'Manish joined',
        detail: '',
        actorUid: 'u1',
        actorName: 'Manish',
        createdAtMs: 1000,
      },
      {
        id: '2',
        category: 'expenses',
        action: 'expense_added',
        summary: 'Added lunch',
        detail: '',
        actorUid: 'u2',
        actorName: 'Astitva',
        createdAtMs: 2000,
      },
    ];
    assert.equal(filterActivityEvents(sample, 'all').length, 2);
    assert.equal(filterActivityEvents(sample, 'people').length, 1);
    assert.equal(filterActivityEvents(sample, 'expenses')[0]?.id, '2');
    assert.equal(filterActivityEvents(sample, 'conflicts').length, 0);
  });

  it('formats category labels, actor initials, and timestamps safely', () => {
    assert.equal(categoryLabel('plan'), 'Plan');
    assert.equal(categoryLabel('sync'), 'Sync');
    assert.equal(actorInitials('Astitva Gupta'), 'AG');
    assert.equal(actorInitials('Rohan'), 'RO');
    assert.equal(formatActivityTimestamp(0), '');
    assert.equal(formatActivityTimeOnly(0), '');
    assert.ok(formatActivityTimestamp(Date.parse('2026-12-28T10:00:00Z')).length > 0);
    assert.ok(formatActivityTimeOnly(Date.parse('2026-12-28T10:00:00Z')).length > 0);
  });

  it('describes progress subcollection diffs in natural language without raw IDs', () => {
    const lookup = buildTripLabelLookup(makeSamplePlan(), {
      customStops: [
        {
          id: 'cs_99',
          day: 3,
          slot: 'Evening',
          time: '18:00',
          title: 'Nahargarh Sunset',
          desc: '',
          highlights: [],
          tags: [],
          maps: [],
          est: 0,
          estNote: '',
          transitAfter: '',
        },
      ],
      customPacking: [{ id: 'cp_7', text: 'Power bank', phase: 'pre' }],
    });

    assert.equal(
      describeProgressActivity('progressFlags', { kind: 'checked_stop', key: 'd2_s1', boolVal: true }, undefined, lookup, 'add'),
      'Checked off Amber Fort (Day 2)'
    );
    assert.equal(
      describeProgressActivity('progressFlags', { kind: 'checked_stop', key: 'd2_s1', boolVal: false }, undefined, lookup, 'update'),
      'Unchecked Amber Fort (Day 2)'
    );
    assert.equal(
      describeProgressActivity('progressFlags', undefined, { kind: 'checked_stop', key: 'd2_s1', boolVal: true }, lookup, 'remove'),
      'Unchecked Amber Fort (Day 2)'
    );
    assert.equal(
      describeProgressActivity('progressFlags', { kind: 'skipped_stop', key: 'cs_99', boolVal: true }, undefined, lookup, 'add'),
      'Skipped Nahargarh Sunset (Day 3)'
    );
    assert.equal(
      describeProgressActivity('progressFlags', undefined, { kind: 'skipped_stop', key: 'cs_99', boolVal: true }, lookup, 'remove'),
      'Restored Nahargarh Sunset (Day 3)'
    );
    assert.equal(
      describeProgressActivity('progressFlags', { kind: 'stop_order', key: '2' }, undefined, lookup, 'update'),
      'Reordered stops on Day 2'
    );
    assert.equal(
      describeProgressActivity('progressFlags', { kind: 'checked_packing', key: 'cp_7', boolVal: true }, undefined, lookup, 'add'),
      'Packed "Power bank"'
    );
    assert.equal(
      describeProgressActivity('progressFlags', undefined, { kind: 'checked_packing', key: 'cp_7', boolVal: true }, lookup, 'remove'),
      'Unpacked "Power bank"'
    );
    assert.equal(
      describeProgressActivity('progressFlags', { kind: 'checked_day_item', key: 'd2_c1', boolVal: true }, undefined, lookup, 'add'),
      'Completed "Book elephant/jeep ride"'
    );
    assert.equal(
      describeProgressActivity('progressFlags', undefined, { kind: 'checked_day_item', key: 'd2_c1', boolVal: true }, lookup, 'remove'),
      'Unchecked "Book elephant/jeep ride"'
    );
    assert.equal(
      describeProgressActivity('progressFlags', { kind: 'stay_tier', key: 'st_jaipur', strVal: 'mid' }, undefined, lookup, 'update'),
      'Selected mid for Jaipur Haveli'
    );
    assert.equal(
      describeProgressActivity('progressFlags', { kind: 'payment_mode', key: 'd2_s1', strVal: 'upi' }, undefined, lookup, 'update'),
      'Set payment method (UPI / Card) for Amber Fort'
    );
    assert.equal(
      describeProgressActivity('stopNotes', { stopId: 'd2_s1', note: 'Early ticket' }, undefined, lookup, 'add'),
      'Added note on Amber Fort (Day 2)'
    );
    assert.equal(
      describeProgressActivity('wallet', { fieldKey: 'hotel_pin', value: '4812' }, undefined, lookup, 'add'),
      'Added Hotel Entry PIN'
    );
  });

  it('rewrites legacy robotic activity & outbox summaries cleanly at render time', () => {
    const lookup = buildTripLabelLookup(makeSamplePlan());
    assert.equal(humanizeActivitySummary('Added stop check (d2_s1)', lookup), 'Checked off Amber Fort (Day 2)');
    assert.equal(humanizeActivitySummary('stop check (d2_s1)', lookup), 'Checked off Amber Fort (Day 2)');
    assert.equal(humanizeActivitySummary('Removed stop check (d2_s1)', lookup), 'Unchecked Amber Fort (Day 2)');
    assert.equal(humanizeActivitySummary('Updated stop note (d2_s1)', lookup), 'Updated note on Amber Fort (Day 2)');
    assert.equal(humanizeActivitySummary('Added booking ref (hotel_pin)', lookup), 'Added Hotel Entry PIN');
    assert.equal(humanizeActivitySummary('Added stop check (d4_s9)', lookup), 'Checked off a Day 4 stop');
    assert.equal(humanizeActivitySummary('Added lunch (₹450)', lookup), 'Added lunch (₹450)');
    assert.equal(humanizeOutboxSubLabel('upsert', 'progressFlags'), 'Trip progress');
    assert.equal(humanizeOutboxSubLabel('delete', 'expenses'), 'Expense removal');
  });

  it('groups events by local calendar day (Today, Yesterday, formatted date)', () => {
    const now = new Date(2026, 11, 29, 14, 0, 0).getTime(); // Dec 29, 2026 14:00 local
    const ev = (id: string, ms: number): ActivityEvent => ({
      id,
      category: 'expenses',
      action: 'expense_added',
      summary: id,
      detail: '',
      actorUid: 'u1',
      actorName: 'Astitva',
      createdAtMs: ms,
    });
    const groups = groupEventsByDate(
      [
        ev('today_1', new Date(2026, 11, 29, 12, 0).getTime()),
        ev('today_2', new Date(2026, 11, 29, 9, 0).getTime()),
        ev('yest', new Date(2026, 11, 28, 22, 0).getTime()),
        ev('older', new Date(2026, 11, 25, 10, 0).getTime()),
      ],
      now
    );
    assert.equal(groups.length, 3);
    assert.equal(groups[0]?.label, 'Today');
    assert.equal(groups[0]?.events.length, 2);
    assert.equal(groups[1]?.label, 'Yesterday');
    assert.match(groups[2]?.label || '', /25 Dec/);
  });
});
