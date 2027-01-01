import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_REPORTS_PER_SESSION,
  MAX_RING_ENTRIES,
  buildDiagnosticReportText,
  createTelemetryRing,
  scrubSensitiveText,
  scrubSourceLocation,
} from '../src/shared/telemetry.ts';
import reportHandler, { handleReportRequest, isReportRateLimited } from '../api/report.ts';

function mockRes() {
  let statusCode = 200;
  let body: unknown = null;
  let ended = false;
  const headers: Record<string, string> = {};
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(data: unknown) {
      body = data;
    },
    end() {
      ended = true;
    },
    setHeader(name: string, value: string) {
      headers[name] = value;
    },
    get result() {
      return { statusCode, body, ended, headers };
    },
  };
  return res;
}

describe('telemetry & /api/report', () => {
  it('scrubs emails, phone numbers, invite tokens, API keys, bearer tokens, and URL query/hash secrets', () => {
    const dirty =
      'Failed for priya.sharma@gmail.com phone +91 98765 43210 on https://trips-one-brown.vercel.app/#invite=GOA-123456789012.abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789 key AIzaSyFAKEKEY12345678901234567890 auth Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig';
    const clean = scrubSensitiveText(dirty, 500);
    assert.equal(clean.includes('priya.sharma@gmail.com'), false);
    assert.equal(clean.includes('98765'), false);
    assert.equal(clean.includes('abcdef0123456789'), false);
    assert.equal(clean.includes('AIzaSyFAKEKEY'), false);
    assert.equal(clean.includes('eyJhbGciOiJIUzI1NiJ9'), false);
    assert.ok(clean.includes('[EMAIL]'));
    assert.ok(clean.includes('AIza[REDACTED]'));
    assert.ok(clean.includes('Bearer [REDACTED]'));

    assert.equal(
      scrubSourceLocation('https://trips-one-brown.vercel.app/assets/index.js?v=1#invite=SECRET'),
      'https://trips-one-brown.vercel.app/assets/index.js'
    );
  });

  it('bounds ring buffer to 30 entries, deduplicates within 30s, and caps session reports', () => {
    const ring = createTelemetryRing(MAX_RING_ENTRIES);
    const first = ring.push({ kind: 'js_error', code: 'TypeError', message: 'boom', nowMs: 1_000 });
    assert.equal(first.sendToServer, true);

    const dup = ring.push({ kind: 'js_error', code: 'TypeError', message: 'boom', nowMs: 5_000 });
    assert.equal(dup.sendToServer, false);

    const afterWindow = ring.push({ kind: 'js_error', code: 'TypeError', message: 'boom', nowMs: 35_000 });
    assert.equal(afterWindow.sendToServer, true);

    for (let i = 0; i < MAX_RING_ENTRIES + 10; i++) {
      ring.push({ kind: 'auth_error', code: `c_${i}`, message: `msg ${i}`, nowMs: 40_000 + i });
    }
    assert.equal(ring.list().length, MAX_RING_ENTRIES);
    // Confirm cap stops sending beacons after MAX_REPORTS_PER_SESSION
    let sentCount = 0;
    const capRing = createTelemetryRing(MAX_RING_ENTRIES);
    for (let i = 0; i < MAX_REPORTS_PER_SESSION + 5; i++) {
      if (capRing.push({ kind: 'js_error', code: `k${i}`, message: `unique ${i}`, nowMs: 1000 + i }).sendToServer) {
        sentCount += 1;
      }
    }
    assert.equal(sentCount, MAX_REPORTS_PER_SESSION);
  });

  it('builds a clean redacted diagnostic report text', () => {
    const text = buildDiagnosticReportText({
      host: 'trips-one-brown.vercel.app',
      online: true,
      authSignedIn: false,
      syncState: 'error',
      hasActiveTrip: false,
      viewport: '390x844',
      userAgent: 'TestAgent/1.0',
      entries: [
        {
          ts: '2026-12-27T18:00:00.000Z',
          kind: 'auth_error',
          code: 'auth/popup-blocked',
          message: 'Popup blocked',
          source: 'popup',
        },
      ],
    });
    assert.ok(text.includes('Diagnostic Report (PII scrubbed)'));
    assert.ok(text.includes('trips-one-brown.vercel.app'));
    assert.ok(text.includes('auth/popup-blocked'));
  });

  it('accepts valid client error reports and scrubs PII server-side', () => {
    const res = handleReportRequest({
      kind: 'auth_error',
      code: 'auth/network-request-failed',
      message: 'Error for user@example.com with #invite=GOA-123456789012.deadbeef',
      source: 'https://trips-one-brown.vercel.app/index.js?token=abc',
      appVersion: '2.0.0',
      online: true,
    });
    assert.equal(res.status, 204);
    assert.ok(res.logEntry);
    assert.equal(res.logEntry.event, 'client_error');
    assert.equal(String(res.logEntry.message).includes('user@example.com'), false);
    assert.equal(String(res.logEntry.message).includes('deadbeef'), false);
    assert.equal(String(res.logEntry.source).includes('token=abc'), false);
  });

  it('accepts browser CSP violation reports in both report-uri and Reporting API formats', () => {
    const legacy = handleReportRequest({
      'csp-report': {
        'effective-directive': 'script-src-elem',
        'blocked-uri': 'https://evil.example/script.js?secret=1',
        'document-uri': 'https://trips-one-brown.vercel.app/?join=GOA-123456789012',
        disposition: 'report',
      },
    });
    assert.equal(legacy.status, 204);
    assert.equal(legacy.logEntry?.event, 'csp_violation');
    assert.equal(legacy.logEntry?.directive, 'script-src-elem');
    assert.equal(String(legacy.logEntry?.blockedUri).includes('secret=1'), false);
    assert.equal(String(legacy.logEntry?.documentUri).includes('GOA-123456789012'), false);

    const modern = handleReportRequest([
      {
        type: 'csp-violation',
        body: {
          effectiveDirective: 'connect-src',
          blockedURL: 'https://blocked.example/api?k=1',
          documentURL: 'https://trips-one-brown.vercel.app/',
          disposition: 'report',
        },
      },
    ]);
    assert.equal(modern.status, 204);
    assert.equal(modern.logEntry?.event, 'csp_violation');
  });

  it('records every CSP violation in a mixed Reporting API batch', () => {
    const csp = (directive: string) => ({ type: 'csp-violation', body: { effectiveDirective: directive } });
    const res = handleReportRequest([{ type: 'deprecation', body: {} }, null, csp('img-src'), csp('connect-src')]);
    assert.equal(res.status, 204);
    assert.deepEqual(res.logEntries?.map((e) => e.directive), ['img-src', 'connect-src']);
    assert.equal(handleReportRequest(Array.from({ length: 50 }, () => csp('img-src'))).logEntries?.length, 20);
    assert.equal(handleReportRequest([{ type: 'deprecation', body: {} }]).status, 400);
  });

  it('enforces method, cross-site origin, payload size cap, and rate limit in /api/report handler', async () => {
    const getRes = mockRes();
    await reportHandler({ method: 'GET' }, getRes);
    assert.equal(getRes.result.statusCode, 405);

    const crossRes = mockRes();
    await reportHandler(
      { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' }, body: { kind: 'js_error', message: 'x' } },
      crossRes
    );
    assert.equal(crossRes.result.statusCode, 403);

    const bigRes = mockRes();
    await reportHandler(
      {
        method: 'POST',
        headers: { 'x-forwarded-for': '203.0.113.77', 'sec-fetch-site': 'same-origin' },
        body: 'x'.repeat(17 * 1024),
      },
      bigRes
    );
    assert.equal(bigRes.result.statusCode, 413);

    const ip = '198.51.100.' + Math.floor(Math.random() * 200);
    for (let i = 0; i < 30; i++) {
      assert.equal(isReportRateLimited(ip), false);
    }
    assert.equal(isReportRateLimited(ip), true);
  });
});
