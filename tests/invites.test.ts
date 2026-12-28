import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  INVITE_ID_RE,
  INVITE_TOKEN_RE,
  buildEmailInviteMailtoUrl,
  buildEmailInviteUrl,
  canReissueInvite,
  canResendPendingInvite,
  clearTripSentInviteDrafts,
  computeEmailInviteId,
  computeEmailInviteTargetHash,
  computeInboxEmailHash,
  isInviteAlreadyActiveMember,
  loadSentInviteDrafts,
  loadSuggestedEmails,
  maskEmail,
  normalizeInviteEmail,
  parseJoinInput,
  parseJoinSearch,
  removeSentInviteDraft,
  removeSuggestedEmail,
  sanitizeInboxInviteDoc,
  sanitizeInviteDoc,
  saveSentInviteDraft,
  saveSuggestedEmail,
} from '../src/shared/invites.ts';

describe('invites (strict verified Google email-only allowlist & zero-PII hashes)', () => {
  it('normalizes and validates Google email addresses', () => {
    assert.equal(normalizeInviteEmail('  Priya.Sharma@Gmail.COM '), 'priya.sharma@gmail.com');
    assert.equal(normalizeInviteEmail('not-an-email'), null);
    assert.equal(normalizeInviteEmail('Rahul'), null);
    assert.equal(normalizeInviteEmail('user@localhost'), null);
    assert.equal(normalizeInviteEmail(''), null);
  });

  it('masks raw email PII before storing display hints', () => {
    const emailHint = maskEmail('priya.sharma@gmail.com');
    assert.equal(emailHint, 'pr•••@gmail.com');
    assert.equal(emailHint.includes('priya.sharma'), false);
  });

  it('computes domain-separated lowercase SHA-256 invite IDs for email invites only', async () => {
    const e1 = await computeEmailInviteId('GOA-123456789012', 'Priya@gmail.com');
    const e2 = await computeEmailInviteId('GOA-123456789012', 'priya@gmail.com');
    const eOtherTrip = await computeEmailInviteId('LEH-123456789012', 'priya@gmail.com');
    assert.match(e1, INVITE_ID_RE);
    assert.ok(e1.startsWith('e_'));
    assert.equal(e1, e2);
    assert.notEqual(e1, eOtherTrip);
    assert.equal(INVITE_ID_RE.test(`p_${'a'.repeat(64)}`), false);
  });

  it('builds and parses ?join= email invite URLs and rejects legacy fragment links', () => {
    const emailUrl = buildEmailInviteUrl('https://trips.example', '/', 'GOA-123456789012');
    assert.deepEqual(parseJoinSearch(new URL(emailUrl).search), { tripCode: 'GOA-123456789012' });

    const tok = 'a'.repeat(64);
    assert.equal(parseJoinInput(`https://trips.example/#invite=GOA-123456789012.${tok}`), null);
    assert.equal(parseJoinInput(`GOA-123456789012.${tok}`), null);
    assert.deepEqual(parseJoinInput('goa-123456789012'), { tripCode: 'GOA-123456789012' });
    assert.deepEqual(parseJoinInput(emailUrl), { tripCode: 'GOA-123456789012' });
    assert.equal(parseJoinInput('https://evil.example/?foo=bar'), null);
    assert.equal(parseJoinInput(''), null);
  });

  it('validates email invite document integrity and rejects phone/mismatched records', async () => {
    const hash = await computeEmailInviteTargetHash('GOA-123456789012', 'friend@gmail.com');
    const good = sanitizeInviteDoc(`e_${hash}`, {
      kind: 'email',
      targetHash: hash,
      displayHint: 'fr•••@gmail.com',
      label: 'Friend',
      status: 'pending',
      createdByUid: 'owner_1',
      acceptedByUid: '',
      createdAt: 1000,
      expiresAt: 2000,
    });
    assert.ok(good);
    assert.equal(good.kind, 'email');

    // Legacy phone invite IDs and kind: 'phone' must be rejected
    assert.equal(
      sanitizeInviteDoc(`p_${hash}`, {
        kind: 'phone',
        targetHash: hash,
        displayHint: '+91 ••••••3210',
        label: 'Friend',
        status: 'pending',
        createdByUid: 'owner_1',
        acceptedByUid: '',
      }),
      null
    );
    assert.equal(
      sanitizeInviteDoc(`e_${hash}`, {
        kind: 'phone',
        targetHash: hash,
        displayHint: '+91 ••••••3210',
        label: 'Friend',
        status: 'pending',
        createdByUid: 'owner_1',
        acceptedByUid: '',
      }),
      null
    );
  });

  it('builds a safe mailto invite URL with pending confirmation messaging', () => {
    const mailto = buildEmailInviteMailtoUrl(
      'Priya@Gmail.com',
      'Goa Escape',
      'https://trips-one-brown.vercel.app/?join=GOA-123456789012',
      'goa-123456789012'
    );
    assert.ok(mailto.startsWith('mailto:priya%40gmail.com?'));
    assert.ok(mailto.includes('GOA-123456789012'));
    assert.ok(mailto.includes('Pending'));
  });

  it('stores, deduplicates, isolates per ownerUid, and removes local suggested emails', () => {
    const map = new Map<string, string>();
    const storage = {
      get: (k: string) => map.get(k) ?? null,
      set: (k: string, v: string) => {
        map.set(k, v);
      },
    };
    assert.deepEqual(loadSuggestedEmails(storage, 'uid_a'), []);
    saveSuggestedEmail(storage, 'uid_a', 'Priya@Gmail.com');
    saveSuggestedEmail(storage, 'uid_a', 'rohan@gmail.com');
    saveSuggestedEmail(storage, 'uid_a', 'priya@gmail.com');
    saveSuggestedEmail(storage, 'uid_a', 'not-an-email');
    assert.deepEqual(loadSuggestedEmails(storage, 'uid_a'), ['priya@gmail.com', 'rohan@gmail.com']);
    assert.deepEqual(loadSuggestedEmails(storage, 'uid_b'), []);
    removeSuggestedEmail(storage, 'uid_a', 'priya@gmail.com');
    assert.deepEqual(loadSuggestedEmails(storage, 'uid_a'), ['rohan@gmail.com']);
  });

  it('computes domain-separated inbox hashes and validates inbox invite docs', async () => {
    const inboxHash = await computeInboxEmailHash('Friend@Gmail.com');
    const tripHash = await computeEmailInviteTargetHash('GOA-123456789012', 'friend@gmail.com');
    assert.match(inboxHash, INVITE_TOKEN_RE);
    assert.notEqual(inboxHash, tripHash);

    const card = sanitizeInboxInviteDoc('goa-123456789012', {
      tripCode: 'GOA-123456789012',
      inviteId: `e_${tripHash}`,
      tripTitle: 'Goa Trip',
      ownerDisplayName: 'Aman',
      dateLabel: '10–14 Jan',
      status: 'pending',
      createdAt: 1000,
      expiresAt: 9000,
      updatedAt: 2000,
    });
    assert.ok(card);
    assert.equal(card.status, 'pending');
    assert.equal(
      sanitizeInboxInviteDoc('GOA-123456789012', {
        tripCode: 'GOA-123456789012',
        inviteId: `p_${tripHash}`,
        tripTitle: 'Goa',
        ownerDisplayName: 'Aman',
        status: 'pending',
      }),
      null
    );
  });

  it('supports resend/reissue guards, active-member checks, and owner-scoped invite drafts', async () => {
    const now = 5000;
    const hash = await computeEmailInviteTargetHash('GOA-123456789012', 'friend@gmail.com');
    const inviteId = `e_${hash}`;
    const base = {
      id: inviteId,
      kind: 'email' as const,
      targetHash: hash,
      displayHint: 'fr•••@gmail.com',
      label: '',
      createdByUid: 'owner_1',
      acceptedByUid: '',
      createdAtMs: 1000,
      expiresAtMs: 9000,
    };
    assert.equal(canResendPendingInvite({ ...base, status: 'pending' }, now), true);
    assert.equal(canReissueInvite({ ...base, status: 'declined' }, now), true);
    assert.equal(canReissueInvite({ ...base, status: 'revoked' }, now), true);
    assert.equal(canReissueInvite({ ...base, status: 'pending', expiresAtMs: 4000 }, now), true);
    assert.equal(isInviteAlreadyActiveMember({ ...base, status: 'accepted', acceptedByUid: 'u2' }, ['owner_1', 'u2']), true);
    assert.equal(isInviteAlreadyActiveMember({ ...base, status: 'accepted', acceptedByUid: 'u2' }, ['owner_1']), false);

    const map = new Map<string, string>();
    const storage = {
      get: (k: string) => map.get(k) ?? null,
      set: (k: string, v: string) => {
        map.set(k, v);
      },
      remove: (k: string) => {
        map.delete(k);
      },
    };
    saveSentInviteDraft(storage, 'owner_1', 'GOA-123456789012', inviteId, {
      email: 'Friend@Gmail.com',
      inboxHash: hash,
      emailSent: true,
      savedAtMs: now,
    });
    assert.equal(loadSentInviteDrafts(storage, 'owner_1', 'GOA-123456789012')[inviteId]?.email, 'friend@gmail.com');
    assert.deepEqual(loadSentInviteDrafts(storage, 'owner_2', 'GOA-123456789012'), {});
    removeSentInviteDraft(storage, 'owner_1', 'GOA-123456789012', inviteId);
    assert.deepEqual(loadSentInviteDrafts(storage, 'owner_1', 'GOA-123456789012'), {});
    saveSentInviteDraft(storage, 'owner_1', 'GOA-123456789012', inviteId, {
      email: 'friend@gmail.com',
      inboxHash: hash,
      savedAtMs: now,
    });
    clearTripSentInviteDrafts(storage, 'owner_1', 'GOA-123456789012');
    assert.deepEqual(loadSentInviteDrafts(storage, 'owner_1', 'GOA-123456789012'), {});
  });
});
