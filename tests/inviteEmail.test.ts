import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { beforeEach, describe, it } from 'node:test';
import {
  buildInviteEmailContent,
  handleInviteEmailRequest,
  resetInviteEmailRateLimits,
} from '../api/invite-email.ts';

const TEST_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'production',
  BREVO_API_KEY: 'xkeysib-test-key',
  INVITE_FROM_EMAIL: 'noreply@trippocket.example',
  INVITE_FROM_NAME: 'Trip Pocket Guide',
  FIREBASE_PROJECT_ID: 'delta-manifest-dv85f',
  FIREBASE_DATABASE_ID: 'trip-pocket-guide-db',
  ALLOWED_APP_ORIGINS: 'https://trips-one-brown.vercel.app',
};

const VALID_TRIP = 'GOA-123456789012';
const VALID_EMAIL = 'friend@gmail.com';
const VALID_INVITE_ID = `e_${createHash('sha256').update(`${VALID_TRIP}:${VALID_EMAIL}`).digest('hex')}`;
const NOW = Date.parse('2026-12-28T06:00:00Z');
const FUTURE_ISO = '2027-01-04T06:00:00Z';

function makeMockFetch(opts?: {
  ownerUid?: string;
  inviteStatus?: string;
  expiresAt?: string;
  brevoStatus?: number;
  brevoBody?: unknown;
}): { fetchImpl: typeof fetch; brevoBodies: Record<string, unknown>[] } {
  const brevoBodies: Record<string, unknown>[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes(`/documents/trips/${VALID_TRIP}/invites/${VALID_INVITE_ID}`)) {
      return new Response(
        JSON.stringify({
          fields: {
            status: { stringValue: opts?.inviteStatus ?? 'pending' },
            expiresAt: { timestampValue: opts?.expiresAt ?? FUTURE_ISO },
          },
        }),
        { status: 200 }
      );
    }
    if (url.includes(`/documents/trips/${VALID_TRIP}`)) {
      return new Response(
        JSON.stringify({
          fields: {
            ownerUid: { stringValue: opts?.ownerUid ?? 'owner_1' },
            title: { stringValue: 'Goa Escape' },
            dateLabel: { stringValue: '10–14 Jan' },
            memberProfiles: {
              mapValue: {
                fields: {
                  owner_1: {
                    mapValue: {
                      fields: {
                        displayName: { stringValue: 'Verified Owner Name' },
                      },
                    },
                  },
                },
              },
            },
          },
        }),
        { status: 200 }
      );
    }
    if (url === 'https://api.brevo.com/v3/smtp/email') {
      if (init?.body) brevoBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response(JSON.stringify(opts?.brevoBody ?? {}), { status: opts?.brevoStatus ?? 201 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, brevoBodies };
}

describe('POST /api/invite-email (Brevo transactional email)', () => {
  beforeEach(() => {
    resetInviteEmailRateLimits();
  });

  it('returns graceful not_configured fallback when Brevo env vars are absent', async () => {
    const res = await handleInviteEmailRequest(
      { tripCode: VALID_TRIP, toEmail: VALID_EMAIL, joinUrl: `https://trips-one-brown.vercel.app/?join=${VALID_TRIP}` },
      {},
      { env: { NODE_ENV: 'production' } }
    );
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { sent: false, reason: 'not_configured' });
  });

  it('rejects missing or invalid bearer tokens', async () => {
    const res1 = await handleInviteEmailRequest(
      { tripCode: VALID_TRIP, toEmail: VALID_EMAIL },
      {},
      { env: TEST_ENV, verifyIdToken: async () => null }
    );
    assert.equal(res1.status, 401);

    const res2 = await handleInviteEmailRequest(
      { tripCode: VALID_TRIP, toEmail: VALID_EMAIL },
      { authorization: 'Bearer bad' },
      { env: TEST_ENV, verifyIdToken: async () => null }
    );
    assert.equal(res2.status, 401);
  });

  it('rejects untrusted phishing origins in joinUrl', async () => {
    const { fetchImpl, brevoBodies } = makeMockFetch();
    const res = await handleInviteEmailRequest(
      {
        tripCode: VALID_TRIP,
        toEmail: VALID_EMAIL,
        joinUrl: `https://attacker.example/?join=${VALID_TRIP}`,
      },
      { authorization: 'Bearer valid', 'x-real-ip': '1.2.3.4' },
      {
        env: TEST_ENV,
        fetchImpl,
        nowMs: () => NOW,
        verifyIdToken: async () => ({ uid: 'owner_1', email: 'owner@gmail.com' }),
      }
    );
    assert.equal(res.status, 400);
    assert.equal(brevoBodies.length, 0);
  });

  it('forbids non-owners and fails closed on expired/non-pending invites', async () => {
    const nonOwner = makeMockFetch({ ownerUid: 'someone_else' });
    const res1 = await handleInviteEmailRequest(
      { tripCode: VALID_TRIP, toEmail: VALID_EMAIL, joinUrl: `https://trips-one-brown.vercel.app/?join=${VALID_TRIP}` },
      { authorization: 'Bearer valid', 'x-real-ip': '1.2.3.5' },
      {
        env: TEST_ENV,
        fetchImpl: nonOwner.fetchImpl,
        nowMs: () => NOW,
        verifyIdToken: async () => ({ uid: 'owner_1', email: 'owner@gmail.com' }),
      }
    );
    assert.equal(res1.status, 403);

    const missingExp = makeMockFetch({ inviteStatus: 'pending', expiresAt: '' });
    const res2 = await handleInviteEmailRequest(
      { tripCode: VALID_TRIP, toEmail: VALID_EMAIL, joinUrl: `https://trips-one-brown.vercel.app/?join=${VALID_TRIP}` },
      { authorization: 'Bearer valid', 'x-real-ip': '1.2.3.6' },
      {
        env: TEST_ENV,
        fetchImpl: missingExp.fetchImpl,
        nowMs: () => NOW,
        verifyIdToken: async () => ({ uid: 'owner_1', email: 'owner@gmail.com' }),
      }
    );
    assert.equal(res2.status, 409);
  });

  it('sends via Brevo using server-verified ownerDisplayName (ignores spoofed body.ownerDisplayName)', async () => {
    const { fetchImpl, brevoBodies } = makeMockFetch();
    const res = await handleInviteEmailRequest(
      {
        tripCode: VALID_TRIP,
        toEmail: VALID_EMAIL,
        joinUrl: `https://trips-one-brown.vercel.app/?join=${VALID_TRIP}&extra=strip`,
        ownerDisplayName: 'Google Security Team',
      },
      { authorization: 'Bearer valid', 'x-real-ip': '1.2.3.7' },
      {
        env: TEST_ENV,
        fetchImpl,
        nowMs: () => NOW,
        verifyIdToken: async () => ({ uid: 'owner_1', email: 'owner@gmail.com', name: 'Token Name' }),
      }
    );
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { sent: true, provider: 'brevo' });
    assert.equal(brevoBodies.length, 1);
    const sent = brevoBodies[0];
    assert.equal(String(sent.subject).includes('Verified Owner Name'), true);
    assert.equal(String(sent.subject).includes('Google Security'), false);
    assert.equal(String(sent.htmlContent).includes('extra=strip'), false);
    assert.equal(String(sent.htmlContent).includes('Invitations for You'), true);
  });

  it('escapes HTML safely in email templates', () => {
    const content = buildInviteEmailContent({
      tripTitle: '<script>alert(1)</script>',
      ownerDisplayName: '<b>Owner</b>',
      dateLabel: '1–2 Jan',
      tripCode: VALID_TRIP,
      joinUrl: `https://trips-one-brown.vercel.app/?join=${VALID_TRIP}`,
      expiresAtMs: Date.parse(FUTURE_ISO),
    });
    assert.equal(content.html.includes('<script>'), false);
    assert.equal(content.html.includes('&lt;script&gt;'), true);
  });

  it('classifies Brevo error responses into safe reason codes without leaking keys or emails', async () => {
    const cases: Array<{ status: number; body: unknown; expected: string; ip: string }> = [
      {
        status: 401,
        body: { code: 'unauthorized', message: 'unrecognised IP address 1.2.3.4' },
        expected: 'ip_not_authorized',
        ip: '1.2.4.1',
      },
      {
        status: 400,
        body: { code: 'invalid_parameter', message: 'sender email is not verified' },
        expected: 'sender_unverified',
        ip: '1.2.4.2',
      },
      {
        status: 401,
        body: { code: 'unauthorized', message: 'Key not found' },
        expected: 'api_key_invalid',
        ip: '1.2.4.3',
      },
      {
        status: 429,
        body: { code: 'too_many_requests', message: 'Rate limited' },
        expected: 'rate_limited',
        ip: '1.2.4.4',
      },
    ];
    for (const c of cases) {
      const { fetchImpl } = makeMockFetch({ brevoStatus: c.status, brevoBody: c.body });
      const res = await handleInviteEmailRequest(
        { tripCode: VALID_TRIP, toEmail: VALID_EMAIL, joinUrl: `https://trips-one-brown.vercel.app/?join=${VALID_TRIP}` },
        { authorization: 'Bearer valid', 'x-real-ip': c.ip },
        {
          env: TEST_ENV,
          fetchImpl,
          nowMs: () => NOW,
          verifyIdToken: async () => ({ uid: 'owner_1', email: 'owner@gmail.com' }),
        }
      );
      assert.deepEqual(res.body, { sent: false, reason: c.expected });
      const serialized = JSON.stringify(res.body);
      assert.equal(serialized.includes('xkeysib'), false);
      assert.equal(serialized.includes(VALID_EMAIL), false);
    }
  });
});
