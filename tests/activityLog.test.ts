import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  categoryLabel,
  filterActivityEvents,
  formatActivityTimestamp,
  makeActivityEventId,
  sanitizeActivityEventDoc,
  scrubActivityText,
  type ActivityEvent,
} from '../src/shared/activityLog.ts';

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

  it('formats category labels and timestamps safely', () => {
    assert.equal(categoryLabel('plan'), 'Plan');
    assert.equal(categoryLabel('sync'), 'Sync');
    assert.equal(formatActivityTimestamp(0), '');
    assert.ok(formatActivityTimestamp(Date.parse('2026-12-28T10:00:00Z')).length > 0);
  });
});
