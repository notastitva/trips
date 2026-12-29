import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { handlePlacesRequest, resetPlacesRateLimits } from '../api/places.ts';

describe('api/places hardened proxy', () => {
  beforeEach(() => {
    resetPlacesRateLimits();
  });

  it('returns configured: false safely when GOOGLE_MAPS_API_KEY is unset', async () => {
    const statusRes = await handlePlacesRequest({ action: 'status' }, undefined, { env: {} });
    assert.equal(statusRes.status, 200);
    assert.deepEqual(statusRes.body, { configured: false });

    const autoRes = await handlePlacesRequest({ action: 'autocomplete', query: 'Hawa Mahal' }, undefined, { env: {} });
    assert.equal(autoRes.status, 200);
    assert.equal(autoRes.body.configured, false);
  });

  it('requires verified Firebase Google ID token when configured', async () => {
    const res = await handlePlacesRequest(
      { action: 'autocomplete', query: 'Hawa Mahal' },
      {},
      { env: { GOOGLE_MAPS_API_KEY: 'test-key' } }
    );
    assert.equal(res.status, 401);
  });

  it('uses Places API (New) autocomplete and details with minimal X-Goog-FieldMask', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push({ url, headers: (init?.headers || {}) as Record<string, string> });
      if (url.includes(':autocomplete')) {
        return new Response(
          JSON.stringify({
            suggestions: [
              {
                placePrediction: {
                  placeId: 'ChIJ1234567890',
                  structuredFormat: {
                    mainText: { text: 'Hawa Mahal' },
                    secondaryText: { text: 'Jaipur, Rajasthan' },
                  },
                },
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          id: 'ChIJ1234567890',
          displayName: { text: 'Hawa Mahal' },
          formattedAddress: 'Badi Choupad, Jaipur',
          googleMapsUri: 'https://maps.google.com/?cid=123',
          regularOpeningHours: {
            periods: [1, 2, 3, 4, 5, 6].map((day) => ({
              open: { day, hour: 9, minute: 0 },
              close: { day, hour: 17, minute: 0 },
            })),
          },
        }),
        { status: 200 }
      );
    };

    const deps = {
      env: { GOOGLE_MAPS_API_KEY: 'test-key', PLACES_DAILY_SOFT_LIMIT: '1' },
      fetchImpl: mockFetch,
      verifyIdToken: async () => ({ uid: 'u_1', email: 'test@example.com' }),
      nowMs: () => Date.UTC(2026, 11, 29, 12, 0, 0),
    };

    const auto = await handlePlacesRequest(
      { action: 'autocomplete', query: 'Hawa', sessionToken: 'sess_123456789' },
      { authorization: 'Bearer tok' },
      deps
    );
    assert.equal(auto.status, 200);
    assert.equal((auto.body.suggestions as unknown[]).length, 1);
    assert.equal(calls[0].headers['X-Goog-Api-Key'], 'test-key');
    assert.ok(!calls[0].headers['X-Goog-FieldMask'].includes('*'));

    const det = await handlePlacesRequest(
      { action: 'details', placeId: 'ChIJ1234567890', sessionToken: 'sess_123456789' },
      { authorization: 'Bearer tok' },
      deps
    );
    assert.equal(det.status, 200);
    const place = det.body.place as { title: string; openingHours: { openMin: number; closeMin: number; closedDays: number[] } };
    assert.equal(place.title, 'Hawa Mahal');
    assert.deepEqual(place.openingHours, { openMin: 540, closeMin: 1020, closedDays: [0] });
    assert.equal(calls[1].headers['X-Goog-FieldMask'], 'id,displayName,formattedAddress,googleMapsUri,regularOpeningHours');

    // Soft daily cap stops 2nd call cleanly
    const capped = await handlePlacesRequest(
      { action: 'details', placeId: 'ChIJ1234567890' },
      { authorization: 'Bearer tok' },
      deps
    );
    assert.equal(capped.status, 429);
  });
});
