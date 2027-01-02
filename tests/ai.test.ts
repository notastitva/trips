import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import handler, { getHeaderIp, handleAiRequest, isAiRateLimited, isOriginAllowed } from '../api/ai.ts';
import { getHealthPayload } from '../api/health.ts';

function mockRes() {
  let statusCode = 200;
  let body: unknown = null;
  const headers: Record<string, string> = {};
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(data: unknown) {
      body = data;
    },
    setHeader(name: string, value: string) {
      headers[name] = value;
    },
    get result() {
      return { statusCode, body, headers };
    },
  };
  return res;
}

describe('api/health & api/ai', () => {
  it('reports health without exposing API keys', () => {
    const prev = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    assert.deepEqual(getHealthPayload(), { ok: true, aiConfigured: false });
    process.env.GEMINI_API_KEY = 'MY_GEMINI_API_KEY';
    assert.deepEqual(getHealthPayload(), { ok: true, aiConfigured: false });
    if (prev !== undefined) process.env.GEMINI_API_KEY = prev;
    else delete process.env.GEMINI_API_KEY;
  });

  it('rejects malformed payloads and removed/unsupported AI modes', async () => {
    assert.equal((await handleAiRequest(null)).status, 400);
    assert.equal((await handleAiRequest({ mode: 'unknown' })).status, 400);
    assert.equal((await handleAiRequest({ mode: 'concierge', question: 'hi' })).status, 400);
    assert.equal((await handleAiRequest({ mode: 'recap' })).status, 400);
    assert.equal((await handleAiRequest({ mode: 'transcribe' })).status, 400);
  });

  it('returns 503 for allowed modes when GEMINI_API_KEY is not configured', async () => {
    const prev = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    assert.equal((await handleAiRequest({ mode: 'expense', note: 'Lunch 500' })).status, 503);
    assert.equal((await handleAiRequest({ mode: 'wallet_scan', text: 'PNR ABC123' })).status, 503);
    assert.equal((await handleAiRequest({ mode: 'booking_parse', text: 'Flight DEL to JAI' })).status, 503);
    assert.equal((await handleAiRequest({ mode: 'generate_trip_plan', title: 'Test' })).status, 503);
    assert.equal((await handleAiRequest({ mode: 'text_to_trip', text: '5 days in Goa for 4 friends' })).status, 503);
    if (prev !== undefined) process.env.GEMINI_API_KEY = prev;
  });

  it('enforces method check and oversized payload rejection in handler', async () => {
    const resGet = mockRes();
    await handler({ method: 'GET' }, resGet);
    assert.equal(resGet.result.statusCode, 405);
    assert.equal(resGet.result.headers.Allow, 'POST');

    const resBig = mockRes();
    await handler(
      {
        method: 'POST',
        headers: { 'x-forwarded-for': '203.0.113.99' },
        body: 'x'.repeat(5 * 1024 * 1024 + 16),
      },
      resBig
    );
    assert.equal(resBig.result.statusCode, 413);
  });

  it('blocks cross-site browser requests and enforces ALLOWED_ORIGINS strictly', () => {
    assert.equal(isOriginAllowed({ 'sec-fetch-site': 'cross-site' }), false);
    assert.equal(isOriginAllowed({ 'sec-fetch-site': 'same-origin' }), true);

    const prev = process.env.ALLOWED_ORIGINS;
    process.env.ALLOWED_ORIGINS = 'https://app.example.com';
    assert.equal(isOriginAllowed({ origin: 'https://app.example.com' }), true);
    assert.equal(isOriginAllowed({ origin: 'https://evil.example.com' }), false);
    assert.equal(isOriginAllowed({}), false);
    assert.equal(isOriginAllowed({ 'sec-fetch-site': 'same-origin' }), true);
    if (prev !== undefined) process.env.ALLOWED_ORIGINS = prev;
    else delete process.env.ALLOWED_ORIGINS;
  });

  it('prefers trusted edge IP headers and rightmost X-Forwarded-For hop', () => {
    assert.equal(
      getHeaderIp({
        'x-vercel-forwarded-for': '198.51.100.10',
        'x-real-ip': '203.0.113.5',
        'x-forwarded-for': '1.2.3.4, 203.0.113.5',
      }),
      '198.51.100.10'
    );
    assert.equal(
      getHeaderIp({ 'x-real-ip': '203.0.113.5', 'x-forwarded-for': '1.2.3.4, 203.0.113.5' }),
      '203.0.113.5'
    );
    assert.equal(
      getHeaderIp({ 'x-forwarded-for': 'spoofed-ip, 203.0.113.42' }),
      '203.0.113.42'
    );
    assert.equal(getHeaderIp({}), 'unknown');
  });

  it('rate limits after 20 requests per minute per IP', () => {
    const ip = '198.51.100.' + Math.floor(Math.random() * 200);
    for (let i = 0; i < 20; i++) {
      assert.equal(isAiRateLimited(ip), false);
    }
    assert.equal(isAiRateLimited(ip), true);
  });

  it('requires a valid Firebase ID token in handler', async () => {
    const resMissing = mockRes();
    await handler(
      {
        method: 'POST',
        headers: { 'x-forwarded-for': '203.0.113.201' },
        body: { mode: 'expense', note: 'Lunch 500' },
      },
      resMissing
    );
    assert.equal(resMissing.result.statusCode, 401);

    const resInvalid = mockRes();
    await handler(
      {
        method: 'POST',
        headers: { 'x-forwarded-for': '203.0.113.202', authorization: 'Bearer bad' },
        body: { mode: 'expense', note: 'Lunch 500' },
      },
      resInvalid,
      { verifyIdToken: async () => null }
    );
    assert.equal(resInvalid.result.statusCode, 401);

    const prev = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    const resValid = mockRes();
    await handler(
      {
        method: 'POST',
        headers: { 'x-forwarded-for': '203.0.113.203', authorization: 'Bearer good' },
        body: { mode: 'expense', note: 'Lunch 500' },
      },
      resValid,
      { verifyIdToken: async () => ({ uid: 'uid_test_ok' }) }
    );
    assert.equal(resValid.result.statusCode, 503);
    if (prev !== undefined) process.env.GEMINI_API_KEY = prev;
  });
});
