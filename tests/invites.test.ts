import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  INVITE_ID_RE,
  INVITE_TOKEN_RE,
  buildEmailInviteMailtoUrl,
  buildEmailInviteUrl,
  buildPhoneInviteUrl,
  buildSmsInviteUrl,
  buildWhatsAppInviteUrl,
  canReissueInvite,
  canResendPendingInvite,
  clearTripSentInviteDrafts,
  computeEmailInviteId,
  computeEmailInviteTargetHash,
  computeInboxEmailHash,
  computePhoneInviteId,
  computePhoneInviteTargetHash,
  generateInviteSecretToken,
  isInviteAlreadyActiveMember,
  loadSentInviteDrafts,
  loadSuggestedEmails,
  maskEmail,
  maskPhone,
  normalizeInviteEmail,
  normalizePhoneE164,
  parseInviteFragment,
  parseJoinInput,
  parseJoinSearch,
  removeSentInviteDraft,
  removeSuggestedEmail,
  sanitizeInboxInviteDoc,
  sanitizeInviteDoc,
  saveSentInviteDraft,
  saveSuggestedEmail,
} from '../src/shared/invites.ts';

describe('invites (strict allowlist & zero-PII tokens)', () => {
  it('normalizes and validates Google email addresses', () => {
    assert.equal(normalizeInviteEmail('  Priya.Sharma@Gmail.COM '), 'priya.sharma@gmail.com');
    assert.equal(normalizeInviteEmail('not-an-email'), null);
    assert.equal(normalizeInviteEmail('user@localhost'), null);
    assert.equal(normalizeInviteEmail(''), null);
  });

  it('normalizes contact numbers to E.164 (defaulting 10-digit Indian mobiles to +91)', () => {
    assert.equal(normalizePhoneE164('98765 43210'), '+919876543210');
    assert.equal(normalizePhoneE164('+91-98765-43210'), '+919876543210');
    assert.equal(normalizePhoneE164('+1 415 555 2671'), '+14155552671');
    assert.equal(normalizePhoneE164('0044 7911 123456'), '+447911123456');
    assert.equal(normalizePhoneE164('12345'), null);
    assert.equal(normalizePhoneE164('abc'), null);
  });

  it('masks raw email and phone PII before storing display hints', () => {
    const emailHint = maskEmail('priya.sharma@gmail.com');
    assert.equal(emailHint, 'pr•••@gmail.com');
    assert.equal(emailHint.includes('priya.sharma'), false);

    const phoneHint = maskPhone('+919876543210');
    assert.ok(phoneHint.startsWith('+91 '));
    assert.ok(phoneHint.endsWith('3210'));
    assert.equal(phoneHint.includes('98765'), false);
  });

  it('computes domain-separated lowercase SHA-256 invite IDs for email and phone links', async () => {
    const e1 = await computeEmailInviteId('GOA-123456789012', 'Priya@gmail.com');
    const e2 = await computeEmailInviteId('GOA-123456789012', 'priya@gmail.com');
    const eOtherTrip = await computeEmailInviteId('LEH-123456789012', 'priya@gmail.com');
    assert.match(e1, INVITE_ID_RE);
    assert.ok(e1.startsWith('e_'));
    assert.equal(e1, e2);
    assert.notEqual(e1, eOtherTrip);

    const tok = generateInviteSecretToken();
    assert.match(tok, INVITE_TOKEN_RE);
    const pHash = await computePhoneInviteTargetHash('GOA-123456789012', tok);
    const pId = await computePhoneInviteId('GOA-123456789012', tok);
    assert.equal(pId, `p_${pHash}`);
    assert.match(pId, INVITE_ID_RE);
    assert.notEqual(e1, await computeEmailInviteTargetHash('GOA-123456789012', 'priya@gmail.com'));
  });

  it('builds and parses fragment-only phone invite URLs without putting secrets in query string', () => {
    const tok = generateInviteSecretToken();
    const url = buildPhoneInviteUrl('https://trips.example', '/', 'GOA-123456789012', tok);
    const parsed = new URL(url);
    assert.equal(parsed.search, '');
    assert.ok(parsed.hash.startsWith('#invite='));

    const frag = parseInviteFragment(parsed.hash);
    assert.deepEqual(frag, { tripCode: 'GOA-123456789012', secretToken: tok });
    assert.equal(parseInviteFragment('#invite=bad'), null);

    const emailUrl = buildEmailInviteUrl('https://trips.example', '/', 'GOA-123456789012');
    assert.deepEqual(parseJoinSearch(new URL(emailUrl).search), { tripCode: 'GOA-123456789012' });

    const wa = buildWhatsAppInviteUrl('9876543210', 'Goa Trip', url);
    assert.ok(wa.startsWith('https://wa.me/919876543210?text='));
    const sms = buildSmsInviteUrl('9876543210', 'Goa Trip', url);
    assert.ok(sms.startsWith('sms:+919876543210?body='));
  });

  it('validates invite document integrity and rejects mismatched prefix/hash', async () => {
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

    // Mismatched prefix must fail
    const bad = sanitizeInviteDoc(`p_${hash}`, {
      kind: 'email',
      targetHash: hash,
      displayHint: 'fr•••@gmail.com',
      label: 'Friend',
      status: 'pending',
      createdByUid: 'owner_1',
      acceptedByUid: '',
    });
    assert.equal(bad, null);
  });

  it('parses bare trip codes, ?join= URLs, and #invite= fragment links via parseJoinInput', () => {
    const tok = generateInviteSecretToken();
    const fragUrl = buildPhoneInviteUrl('https://trips-one-brown.vercel.app', '/', 'GOA-123456789012', tok);
    const emailUrl = buildEmailInviteUrl('https://trips-one-brown.vercel.app', '/', 'GOA-123456789012');

    assert.deepEqual(parseJoinInput('goa-123456789012'), { tripCode: 'GOA-123456789012' });
    assert.deepEqual(parseJoinInput(emailUrl), { tripCode: 'GOA-123456789012' });
    assert.deepEqual(parseJoinInput(fragUrl), { tripCode: 'GOA-123456789012', secretToken: tok });
    assert.deepEqual(parseJoinInput(`GOA-123456789012.${tok}`), {
      tripCode: 'GOA-123456789012',
      secretToken: tok,
    });
    assert.equal(parseJoinInput('https://evil.example/?foo=bar'), null);
    assert.equal(parseJoinInput(''), null);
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
    assert.equal(canReissueInvite({ ...base, kind: 'phone', id: `p_${hash}`, status: 'revoked' }, now), false);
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
