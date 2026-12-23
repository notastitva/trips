import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rules = fs.readFileSync(path.join(__dirname, 'firestore.rules'), 'utf8');

describe('firestore.rules group collaboration & subcollection invariants', () => {
  it('enforces global default deny', () => {
    assert.match(rules, /match \/\{document=\*\*\}\s*\{\s*allow read, write: if false;/);
  });

  it('requires authentication and email verification for writes', () => {
    assert.match(rules, /request\.auth != null/);
    assert.match(rules, /request\.auth\.token\.email_verified == true/);
  });

  it('disables collection listing on /users, /trips, and /meta', () => {
    const listDenies = rules.match(/allow list: if false;/g) || [];
    assert.ok(listDenies.length >= 3);
  });

  it('bounds memberUids to 1..12 verified collaborators', () => {
    assert.match(rules, /function isValidMemberUids\(list\)/);
    assert.match(rules, /list\.size\(\) <= 12/);
    assert.match(rules, /isValidId\(list\[0\]\)/);
    assert.match(rules, /isValidId\(list\[11\]\)/);
  });

  it('locks immutable ownership, inviteCode, and server timestamps', () => {
    assert.match(rules, /incoming\(\)\.ownerUid == existing\(\)\.ownerUid/);
    assert.match(rules, /incoming\(\)\.inviteCode == existing\(\)\.inviteCode/);
    assert.match(rules, /incoming\(\)\.createdAt == existing\(\)\.createdAt/);
    assert.match(rules, /incoming\(\)\.updatedAt == request\.time/);
    assert.match(rules, /affectedKeys\(\)\.hasOnly\(/);
  });

  it('protects /meta, /expenses, and /settlements subcollections via parent membership check', () => {
    assert.match(rules, /function isTripMember\(tripId\)/);
    assert.match(rules, /match \/meta\/\{docId\}/);
    assert.match(rules, /match \/expenses\/\{expenseId\}/);
    assert.match(rules, /match \/settlements\/\{settlementId\}/);
    assert.match(rules, /data\.fromTravelerId != data\.toTravelerId/);
    assert.match(rules, /data\.splitMode in \['equal', 'selected', 'exact', 'shares'\]/);
  });

  it('supports owner removing a non-owner member', () => {
    assert.match(rules, /existing\(\)\.ownerUid == request\.auth\.uid/);
    assert.match(rules, /existing\(\)\.ownerUid in incoming\(\)\.memberUids/);
  });
});
