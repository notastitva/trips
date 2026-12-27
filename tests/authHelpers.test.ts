import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyAuthError } from '../src/shared/authHelpers.ts';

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
