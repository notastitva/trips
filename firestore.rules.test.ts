import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rules = fs.readFileSync(path.join(__dirname, 'firestore.rules'), 'utf8');

describe('firestore.rules strict Google-only invite collaboration invariants', () => {
  it('enforces global default deny', () => {
    assert.match(rules, /match \/\{document=\*\*\}\s*\{\s*allow read, write: if false;/);
  });

  it('enforces verified Google Sign-In provider exclusively (no anonymous/email-pw/unverified)', () => {
    assert.match(rules, /request\.auth != null/);
    assert.match(rules, /request\.auth\.token\.get\('email_verified', false\) == true/);
    assert.match(rules, /request\.auth\.token\.firebase\.sign_in_provider == 'google\.com'/);
  });

  it('disables collection listing on /users, /trips, and /meta', () => {
    const listDenies = rules.match(/allow list: if false;/g) || [];
    assert.ok(listDenies.length >= 3);
  });

  it('bounds unique memberUids to 1..12 verified Google collaborators', () => {
    assert.match(rules, /function isValidMemberUids\(list\)/);
    assert.match(rules, /list\.size\(\) <= 12/);
    assert.match(rules, /toSet\(\)\.size\(\) == list\.size\(\)/);
    assert.match(rules, /isValidId\(list\[0\]\)/);
    assert.match(rules, /isValidId\(list\[11\]\)/);
  });

  it('requires strict two-sided atomic invite redemption (no open join-by-code)', () => {
    assert.match(rules, /match \/invites\/\{inviteId\}/);
    assert.match(rules, /hashing\.sha256\(/);
    assert.match(rules, /getAfter\(/);
    assert.match(rules, /status == 'pending'/);
    assert.match(rules, /status == 'accepted'/);
    assert.match(rules, /status == 'revoked'/);
    assert.match(rules, /expiresAt > request\.time/);
    assert.match(rules, /allow list: if isTripOwner\(tripId\)/);
  });

  it('locks immutable ownership, inviteCode, and server timestamps', () => {
    assert.match(rules, /ownerUid/);
    assert.match(rules, /inviteCode/);
    assert.match(rules, /createdAt/);
    assert.match(rules, /incoming\(\)\.updatedAt == request\.time/);
    assert.match(rules, /affectedKeys\(\)\.hasOnly\(/);
  });

  it('protects /meta, /expenses, and /settlements subcollections via verified member check', () => {
    assert.match(rules, /function isTripMember\(tripId\)/);
    assert.match(rules, /match \/meta\/\{docId\}/);
    assert.match(rules, /match \/expenses\/\{expenseId\}/);
    assert.match(rules, /match \/settlements\/\{settlementId\}/);
    assert.match(rules, /data\.fromTravelerId != data\.toTravelerId/);
    assert.match(rules, /data\.splitMode in \['equal', 'selected', 'exact', 'shares'\]/);
  });

  it('supports owner removing a non-owner member and avoids ternary operators', () => {
    assert.match(rules, /existing\(\)\.ownerUid == request\.auth\.uid/);
    assert.match(rules, /existing\(\)\.ownerUid in incoming\(\)\.memberUids/);
    assert.match(rules, /!\(request\.auth\.uid in incoming\(\)\.memberProfiles\)/);
    // No ternary operators outside comments
    const codeLines = rules
      .split('\n')
      .filter((line) => !line.trim().startsWith('//'))
      .join('\n');
    assert.equal(/\s\?\s/.test(codeLines), false, 'firestore.rules should avoid ternary operators');
  });

  it('prevents orphaned subcollection hijacks via permanent /deletedTrips/{tripId} tombstones', () => {
    assert.match(rules, /match \/deletedTrips\/\{tripId\}/);
    assert.match(rules, /existsAfter\(\/databases\/\$\(database\)\/documents\/deletedTrips\/\$\(tripId\)\)/);
    assert.match(rules, /!exists\(\/databases\/\$\(database\)\/documents\/deletedTrips\/\$\(tripId\)\)/);
    assert.match(rules, /deletedByUid == request\.auth\.uid/);
    assert.match(rules, /existing\(\)\.memberUids\.size\(\) <= 1/);
  });

  it('protects Option 2 flat subcollections with strict schemas, split meta create/update, and server timestamps', () => {
    for (const sub of [
      'planEntries',
      'planStops',
      'stopNotes',
      'wallet',
      'customStops',
      'customPacking',
      'progressFlags',
    ]) {
      assert.match(rules, new RegExp(`match \\/${sub}\\/\\{`));
    }
    assert.match(rules, /allow create: if isTripMember\(tripId\)/);
    assert.match(rules, /allow update: if isTripMember\(tripId\)/);
    assert.match(rules, /areImmutableFieldsUnchanged\(\['id', 'createdAt'\]\)/);
    assert.match(rules, /incoming\(\)\.updatedAt >= existing\(\)\.updatedAt/);
    assert.match(rules, /'planPayload' in existing\(\)/);
    assert.match(rules, /serverCreatedAt/);
    assert.match(rules, /serverUpdatedAt/);
    assert.match(rules, /profile\.displayName\.trim\(\)\.size\(\) >= 1/);
    assert.ok(
      rules.includes("profile.color.matches('^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$')")
    );
    assert.match(rules, /list\.toSet\(\)\.size\(\) == list\.size\(\)/);
    assert.match(rules, /data\.updatedAt >= data\.createdAt/);
    assert.ok(rules.includes("data.payloadJson.matches('^[{].*[}]$')"));
    assert.match(rules, /existing\(\)\.acceptedByUid == request\.auth\.uid[\s\S]*?memberUids/);
    assert.match(rules, /match \/meta\/\{docId\}[\s\S]*?isCreatorInitTrip\(tripId\)/);
    assert.ok(rules.includes("data.cashBuffer.matches('^[0-9]*$')"));
    assert.ok(rules.includes("data.defaultCashBuffer.matches('^[0-9]*$')"));
    assert.ok(rules.includes("data.startDate.matches('^([0-9]{4}-[0-9]{2}-[0-9]{2}|)$')"));
    assert.ok(rules.includes("data.endDate.matches('^([0-9]{4}-[0-9]{2}-[0-9]{2}|)$')"));
    assert.match(rules, /function isValidExpenseDoc[\s\S]*?data\.updatedAt >= data\.createdAt/);
    assert.match(rules, /function isValidUserProfile[\s\S]*?data\.displayName\.trim\(\)\.size\(\) >= 1/);
    assert.match(rules, /match \/planEntries\/\{entryId\}[\s\S]*?areImmutableFieldsUnchanged\(\['kind'\]\)/);
    assert.match(rules, /match \/progressFlags\/\{flagId\}[\s\S]*?areImmutableFieldsUnchanged\(\['kind', 'key'\]\)/);
  });

  it('protects /emailInboxes with trip-bound metadata, two-sided revoke/accept/decline, and email-only re-invite', () => {
    assert.match(rules, /function inboxEmailHash\(email\)/);
    assert.ok(rules.includes("hashing.sha256('tpg-inbox-v1:' + email.lower())"));
    assert.match(rules, /match \/emailInboxes\/\{emailHash\}/);
    assert.match(rules, /allow get, list, create, update, delete: if false;/);
    assert.match(rules, /incoming\(\)\.tripTitle == get\(\/databases\/\$\(database\)\/documents\/trips\/\$\(tripCode\)\)\.data\.title/);
    assert.match(rules, /incoming\(\)\.ownerDisplayName == get\(\/databases\/\$\(database\)\/documents\/trips\/\$\(tripCode\)\)\.data\.memberProfiles\[request\.auth\.uid\]\.displayName/);
    assert.match(rules, /data\.status == 'revoked'/);
    assert.match(rules, /data\.status == 'declined'/);
    assert.match(rules, /existing\(\)\.kind == 'email'[\s\S]*?existing\(\)\.status in \['declined', 'revoked'\]/);
  });

  it('supports owner-only ownership transfer and mandatory unforgeable updatedByUid attribution', () => {
    assert.match(rules, /incoming\(\)\.ownerUid != existing\(\)\.ownerUid/);
    assert.match(rules, /incoming\(\)\.ownerUid in existing\(\)\.memberUids/);
    assert.match(rules, /incoming\(\)\.memberUids == existing\(\)\.memberUids/);
    assert.match(rules, /affectedKeys\(\)\.hasOnly\(\['ownerUid', 'updatedBy', 'updatedAt'\]\)/);
    assert.match(rules, /'updatedByUid' in incoming\(\)[\s\S]*?incoming\(\)\.updatedByUid == request\.auth\.uid/);
    const updatedByChecks = rules.match(/updatedByUid/g) || [];
    assert.ok(updatedByChecks.length >= 6);
  });

  it('enforces strictly verified Google email invites only (zero phone or contact-link paths)', () => {
    assert.match(rules, /function isValidInviteId\(id\)[\s\S]*?\^e_\[a-f0-9\]\{64\}\$/);
    assert.equal(/\[ep\]_/.test(rules), false, 'firestore.rules must not allow p_ invite prefixes');
    assert.equal(/'phone'/.test(rules), false, 'firestore.rules must not allow phone invite kind');
    assert.match(rules, /allow create:[\s\S]*?incoming\(\)\.kind == 'email'/);
    assert.match(rules, /existing\(\)\.kind == 'email'[\s\S]*?emailInviteTargetHash/);
  });

  it('enforces owner-only plan/budget control and /changeRequests workflow', () => {
    assert.match(rules, /match \/changeRequests\/\{reqId\}/);
    assert.match(rules, /function isValidChangeRequestDoc/);
    assert.match(rules, /function isCreatorInitTrip\(tripId\)/);
    assert.match(rules, /status == 'pending'/);
    assert.match(rules, /in \['accepted', 'rejected', 'kept_both'\]/);
    assert.match(rules, /match \/planEntries\/\{entryId\}[\s\S]*?isTripOwner\(tripId\)/);
    assert.match(rules, /match \/planStops\/\{stopId\}[\s\S]*?isTripOwner\(tripId\)/);
    assert.match(rules, /budgetCap/);
    assert.match(rules, /cashBuffer/);
  });

  it('enforces append-only /activityLog, updatedAt upper bounds, and owner-only progress.version', () => {
    assert.match(rules, /match \/activityLog\/\{eventId\}/);
    assert.match(rules, /incoming\(\)\.actorUid == request\.auth\.uid/);
    assert.match(rules, /incoming\(\)\.actorName == get\(\/databases\/\$\(database\)\/documents\/trips\/\$\(tripId\)\)\.data\.memberProfiles\[request\.auth\.uid\]\.displayName/);
    assert.match(rules, /match \/activityLog\/\{eventId\}[\s\S]*?allow update: if false;/);
    assert.match(rules, /incoming\(\)\.updatedAt <= request\.time\.toMillis\(\) \+ 86400000/);
    assert.match(rules, /hasAny\(\['version', 'budgetCap', 'cashBuffer'\]\)/);
  });

  it('supports optional single-active-device session lease fields on /users/{userId}', () => {
    assert.match(rules, /function hasValidUserDeviceFields\(data\)/);
    assert.match(rules, /activeDeviceId/);
    assert.match(rules, /activeDeviceLabel/);
    assert.match(rules, /activeDeviceUpdatedAt/);
    assert.match(rules, /match \/users\/\{userId\}[\s\S]*?activeDeviceUpdatedAt == request\.time/);
  });
});
