import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  REDIRECT_IN_PROGRESS_TTL_MS,
  classifyAuthError,
  createRedirectSessionDroppedError,
  parseRedirectInProgress,
  resolveFirebaseAuthDomain,
} from '../src/shared/authHelpers.ts';

describe('authHelpers.classifyAuthError', () => {
  it('explains unauthorized-domain with the exact host and disables redirect retry', () => {
    const res = classifyAuthError({ code: 'auth/unauthorized-domain' }, 'trips-one-brown.vercel.app');
    assert.equal(res.code, 'auth/unauthorized-domain');
    assert.ok(res.message.includes('trips-one-brown.vercel.app'));
    assert.ok(res.message.includes('Authorized domains'));
    assert.equal(res.canRetryWithRedirect, false);
    assert.equal(Boolean(res.isCancellation), false);
  });

  it('offers redirect fallback when the browser blocks the popup', () => {
    const res = classifyAuthError({ code: 'auth/popup-blocked' }, 'trips-one-brown.vercel.app');
    assert.equal(res.code, 'auth/popup-blocked');
    assert.ok(/blocked/i.test(res.message));
    assert.equal(res.canRetryWithRedirect, true);
    assert.equal(Boolean(res.isCancellation), false);
  });

  it('treats closed or cancelled popups as soft cancellations', () => {
    const closed = classifyAuthError({ code: 'auth/popup-closed-by-user' });
    assert.equal(closed.isCancellation, true);
    assert.equal(closed.canRetryWithRedirect, true);

    const cancelled = classifyAuthError({ code: 'auth/cancelled-popup-request' });
    assert.equal(cancelled.isCancellation, true);
    assert.equal(cancelled.canRetryWithRedirect, false);
  });

  it('gives actionable messages for disabled provider, network failure, and blocked storage', () => {
    const disabled = classifyAuthError({ code: 'auth/operation-not-allowed' });
    assert.ok(/disabled/i.test(disabled.message));
    assert.equal(disabled.canRetryWithRedirect, false);

    const net = classifyAuthError({ code: 'auth/network-request-failed' });
    assert.ok(/internet/i.test(net.message));

    const storage = classifyAuthError({ code: 'auth/web-storage-unsupported' });
    assert.ok(/storage|cookies/i.test(storage.message));
  });

  it('sanitizes unexpected host strings and offers redirect retry on unknown errors', () => {
    const res = classifyAuthError({ code: 'auth/internal-error' });
    assert.equal(res.code, 'auth/internal-error');
    assert.equal(res.canRetryWithRedirect, true);

    const unauth = classifyAuthError({ code: 'auth/unauthorized-domain' }, 'evil.com/<script>');
    assert.equal(unauth.message.includes('<script>'), false);
  });
});

describe('authHelpers redirect & authDomain helpers', () => {
  const fallback = 'delta-manifest-dv85f.firebaseapp.com';

  it('uses same-origin authDomain only when opted in on non-localhost HTTPS origins', () => {
    assert.equal(resolveFirebaseAuthDomain('trips-one-brown.vercel.app', 'https:', fallback, false), fallback);
    assert.equal(resolveFirebaseAuthDomain('trips-one-brown.vercel.app', 'https:', fallback, true), 'trips-one-brown.vercel.app');
    assert.equal(resolveFirebaseAuthDomain('trips-one-brown.vercel.app', 'http:', fallback, true), fallback);
    assert.equal(resolveFirebaseAuthDomain('localhost', 'https:', fallback, true), fallback);
    assert.equal(resolveFirebaseAuthDomain('127.0.0.1', 'https:', fallback, true), fallback);
  });

  it('parses fresh redirect-in-progress state and rejects expired or malformed entries', () => {
    const now = 1_700_000_000_000;
    assert.deepEqual(parseRedirectInProgress(JSON.stringify({ target: 'wizard', savedAt: now - 5000 }), now), {
      target: 'wizard',
      savedAt: now - 5000,
    });
    assert.deepEqual(parseRedirectInProgress(JSON.stringify({ target: 'other', savedAt: now - 5000 }), now), {
      target: 'sync',
      savedAt: now - 5000,
    });
    assert.equal(
      parseRedirectInProgress(JSON.stringify({ target: 'sync', savedAt: now - REDIRECT_IN_PROGRESS_TTL_MS - 1 }), now),
      null
    );
    assert.equal(parseRedirectInProgress('not-json', now), null);
    assert.equal(parseRedirectInProgress(null, now), null);
  });

  it('creates an actionable non-looping error when redirect session is dropped', () => {
    const err = createRedirectSessionDroppedError();
    assert.equal(err.code, 'auth/redirect-session-dropped');
    assert.equal(err.canRetryWithRedirect, false);
    assert.ok(/popup/i.test(err.message));
  });
});
