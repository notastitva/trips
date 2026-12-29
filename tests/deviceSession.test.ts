import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEVICE_ID_RE,
  DEVICE_ID_STORAGE_KEY,
  buildDeviceLabel,
  evaluateDeviceLease,
  getOrCreateDeviceId,
  makeDeviceId,
  type SimpleStorage,
} from '../src/shared/deviceSession.ts';

function createMemoryStorage(): SimpleStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, val) => {
      map.set(key, val);
    },
  };
}

describe('deviceSession single-active-device helpers', () => {
  it('generates valid unique device IDs', () => {
    const a = makeDeviceId();
    const b = makeDeviceId();
    assert.match(a, DEVICE_ID_RE);
    assert.match(b, DEVICE_ID_RE);
    assert.notEqual(a, b);
  });

  it('persists and reuses device ID from storage, replacing invalid values', () => {
    const store = createMemoryStorage();
    const first = getOrCreateDeviceId(store);
    const second = getOrCreateDeviceId(store);
    assert.equal(first, second);
    assert.equal(store.getItem(DEVICE_ID_STORAGE_KEY), first);

    store.setItem(DEVICE_ID_STORAGE_KEY, 'bad!');
    const replaced = getOrCreateDeviceId(store);
    assert.match(replaced, DEVICE_ID_RE);
    assert.notEqual(replaced, 'bad!');
  });

  it('builds short PII-free browser/OS labels', () => {
    assert.equal(
      buildDeviceLabel('Mozilla/5.0 (Linux; Android 14) Chrome/130.0.0.0 Mobile Safari/537.36'),
      'Chrome on Android'
    );
    assert.equal(
      buildDeviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1'),
      'Safari on iPhone'
    );
    assert.equal(
      buildDeviceLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/130.0'),
      'Edge on Windows'
    );
    assert.equal(buildDeviceLabel(''), 'This browser');
  });

  it('evaluates unclaimed, owned, and paused_by_other lease states', () => {
    assert.deepEqual(evaluateDeviceLease('d_device_alpha', null), {
      status: 'unclaimed',
      otherDeviceLabel: '',
    });
    assert.deepEqual(
      evaluateDeviceLease('d_device_alpha', { activeDeviceId: '' }),
      { status: 'unclaimed', otherDeviceLabel: '' }
    );
    assert.deepEqual(
      evaluateDeviceLease('d_device_alpha', {
        activeDeviceId: 'd_device_alpha',
        activeDeviceLabel: 'Chrome on Android',
      }),
      { status: 'owned', otherDeviceLabel: '' }
    );
    assert.deepEqual(
      evaluateDeviceLease('d_device_alpha', {
        activeDeviceId: 'd_device_beta',
        activeDeviceLabel: 'Safari on Mac',
      }),
      { status: 'paused_by_other', otherDeviceLabel: 'Safari on Mac' }
    );
    assert.deepEqual(
      evaluateDeviceLease('d_device_alpha', {
        activeDeviceId: 'd_device_beta',
      }),
      { status: 'paused_by_other', otherDeviceLabel: 'another device' }
    );
  });
});
