/**
 * Pure single-active-device session lease helpers.
 * Keeps one active browser/device syncing per Google user account on the free Starter Tier
 * without storing PII or requiring Cloud Functions.
 */

export const DEVICE_ID_STORAGE_KEY = 'tpg_device_id_v1';
export const DEVICE_ID_RE = /^[a-zA-Z0-9_-]{8,80}$/;

export interface DeviceLeaseRecord {
  activeDeviceId?: string;
  activeDeviceLabel?: string;
  activeDeviceUpdatedAtMs?: number;
}

export interface DeviceLeaseCheckResult {
  status: 'owned' | 'unclaimed' | 'paused_by_other';
  otherDeviceLabel: string;
}

export interface SimpleStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function makeDeviceId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `d_${crypto.randomUUID().replace(/-/g, '')}`;
    }
  } catch {
    /* fallback below */
  }
  const bytes = new Uint8Array(12);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `d_${hex}`;
}

export function getOrCreateDeviceId(storage?: SimpleStorage | null): string {
  const store =
    storage ??
    (typeof window !== 'undefined' ? window.localStorage : undefined);
  if (store) {
    try {
      const existing = store.getItem(DEVICE_ID_STORAGE_KEY) || '';
      if (DEVICE_ID_RE.test(existing)) return existing;
    } catch {
      /* ignore read errors */
    }
  }
  const fresh = makeDeviceId();
  if (store) {
    try {
      store.setItem(DEVICE_ID_STORAGE_KEY, fresh);
    } catch {
      /* ignore quota / privacy mode errors */
    }
  }
  return fresh;
}

export function buildDeviceLabel(userAgent?: string): string {
  const ua = userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  if (!ua) return 'This browser';

  let os = 'Device';
  if (/Android/i.test(ua)) os = 'Android';
  else if (/iPhone/i.test(ua)) os = 'iPhone';
  else if (/iPad/i.test(ua)) os = 'iPad';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'Mac';
  else if (/CrOS/i.test(ua)) os = 'Chromebook';
  else if (/Linux/i.test(ua)) os = 'Linux';

  let browser = 'Browser';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera';
  else if (/Firefox\/|FxiOS/i.test(ua)) browser = 'Firefox';
  else if (/Chrome\/|CriOS/i.test(ua)) browser = 'Chrome';
  else if (/Safari\//i.test(ua)) browser = 'Safari';

  return `${browser} on ${os}`.slice(0, 60);
}

export function evaluateDeviceLease(
  localDeviceId: string,
  remote: DeviceLeaseRecord | null | undefined
): DeviceLeaseCheckResult {
  const remoteId = (remote?.activeDeviceId || '').trim();
  if (!remoteId) {
    return { status: 'unclaimed', otherDeviceLabel: '' };
  }
  if (remoteId === localDeviceId) {
    return { status: 'owned', otherDeviceLabel: '' };
  }
  const rawLabel = (remote?.activeDeviceLabel || '').trim().slice(0, 60);
  return {
    status: 'paused_by_other',
    otherDeviceLabel: rawLabel || 'another device',
  };
}
