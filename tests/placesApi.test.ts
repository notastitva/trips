import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { handlePlacesRequest, resetPlacesRateLimits } from '../api/places.ts';

describe('api/places hardened Mappls proxy', () => {
  beforeEach(() => {
    resetPlacesRateLimits();
  });

  it('returns configured: false safely when MAPPLS_API_KEY is unset', async () => {
    const statusRes = await handlePlacesRequest({ action: 'status' }, undefined, { env: {} });
    assert.equal(statusRes.status, 200);
    assert.deepEqual(statusRes.body, { configured: false, provider: 'mappls' });

    const autoRes = await handlePlacesRequest({ action: 'autocomplete', query: 'Hawa Mahal' }, undefined, { env: {} });
    assert.equal(autoRes.status, 200);
    assert.deepEqual(autoRes.body, { configured: false, provider: 'mappls', suggestions: [] });
  });

  it('requires verified Firebase Google ID token when configured', async () => {
    const res = await handlePlacesRequest(
      { action: 'autocomplete', query: 'Hawa Mahal' },
      {},
      { env: { MAPPLS_API_KEY: 'test-mappls-key' } }
    );
    assert.equal(res.status, 401);
  });

  it('calls Mappls Autosuggest with <= 45-char query, parses suggestedLocations, and rejects details action', async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push({ url, method: String(init?.method || 'GET') });
      return new Response(
        JSON.stringify({
          suggestedLocations: [
            {
              eLoc: 'AB12CD',
              placeName: 'Hawa Mahal',
              placeAddress: 'Badi Choupad, Jaipur, Rajasthan',
              type: 'POI',
            },
            {
              mapplsPin: 'XY98ZW',
              placeName: 'Amber Fort',
              placeAddress: 'Devisinghpura, Amer, Jaipur',
            },
          ],
        }),
        { status: 200 }
      );
    };

    const deps = {
      env: { MAPPLS_API_KEY: 'test-mappls-key' },
      fetchImpl: mockFetch,
      verifyIdToken: async () => ({ uid: 'u_1', email: 'test@example.com' }),
      nowMs: () => Date.UTC(2026, 11, 29, 12, 0, 0),
    };

    const longQuery = 'Hawa Mahal Wind Palace Badi Choupad Pink City Jaipur Rajasthan India';
    const auto = await handlePlacesRequest(
      { action: 'autocomplete', query: longQuery, regionHint: 'Jaipur' },
      { authorization: 'Bearer tok' },
      deps
    );
    assert.equal(auto.status, 200);
    assert.equal(auto.body.provider, 'mappls');
    assert.equal(auto.body.configured, true);
    const suggestions = auto.body.suggestions as Array<{
      placeId: string;
      title: string;
      subtitle: string;
      mapQuery: string;
    }>;
    assert.equal(suggestions.length, 2);
    assert.deepEqual(suggestions[0], {
      placeId: 'AB12CD',
      title: 'Hawa Mahal',
      subtitle: 'Badi Choupad, Jaipur, Rajasthan',
      mapQuery: 'Hawa Mahal, Badi Choupad, Jaipur, Rajasthan',
    });
    assert.equal(suggestions[1].placeId, 'XY98ZW');

    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'GET');
    const parsedUrl = new URL(calls[0].url);
    assert.equal(parsedUrl.origin + parsedUrl.pathname, 'https://search.mappls.com/search/places/autosuggest/json');
    assert.equal(parsedUrl.searchParams.get('access_token'), 'test-mappls-key');
    const sentQuery = parsedUrl.searchParams.get('query') || '';
    assert.ok(sentQuery.length > 0 && sentQuery.length <= 45);

    const det = await handlePlacesRequest(
      { action: 'details', placeId: 'AB12CD' },
      { authorization: 'Bearer tok' },
      deps
    );
    assert.equal(det.status, 400);
    assert.deepEqual(det.body, { error: 'Unsupported action.' });
  });
});
