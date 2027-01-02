export interface VaultDocument {
  id: string;
  tripId?: string;
  name: string;
  category: 'boarding_pass' | 'permit' | 'hotel' | 'id_proof' | 'other';
  mimeType: string;
  sizeBytes: number;
  dataUrl: string;
  addedAt: number;
}

const DB_NAME = 'trip_pocket_guide_vault_v1';
const DB_VERSION = 1;
const STORE_NAME = 'documents';
export const MAX_VAULT_FILE_BYTES = 5 * 1024 * 1024;
export const ALLOWED_VAULT_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
]);

export function isSafeVaultDataUrl(dataUrl: string, mimeType?: string): boolean {
  if (typeof dataUrl !== 'string' || !dataUrl) return false;
  const match = dataUrl.match(/^data:(image\/(?:jpeg|png|webp)|application\/pdf);base64,/i);
  if (!match) return false;
  if (mimeType && match[1].toLowerCase() !== mimeType.toLowerCase()) return false;
  return true;
}

export function dataUrlToBlob(dataUrl: string, mimeType: string): Blob | null {
  if (!isSafeVaultDataUrl(dataUrl, mimeType)) return null;
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) return null;
  const base64 = dataUrl.slice(commaIdx + 1);
  if (typeof atob !== 'function') return null;
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

export function validateVaultInput(meta: { name: string; mimeType: string; sizeBytes: number; dataUrl?: string }): string | null {
  if (!meta.name.trim()) return 'Document name is required.';
  if (!ALLOWED_VAULT_MIME_TYPES.has(meta.mimeType.toLowerCase())) {
    return 'Supported formats: JPG, PNG, WebP, or PDF.';
  }
  if (!Number.isFinite(meta.sizeBytes) || meta.sizeBytes <= 0) {
    return 'Document appears to be empty.';
  }
  if (meta.sizeBytes > MAX_VAULT_FILE_BYTES) {
    return 'File is larger than 5 MB. Compress it or upload a screenshot for offline storage.';
  }
  if (meta.dataUrl !== undefined && !isSafeVaultDataUrl(meta.dataUrl, meta.mimeType)) {
    return 'Document data URL format does not match an allowed image or PDF type.';
  }
  return null;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function inferVaultCategoryFromFilename(name: string): VaultDocument['category'] {
  const s = String(name || '').toLowerCase();
  if (/boarding|flight|e-?ticket|ticket|pnr|train|irctc|ferry|bus|indigo|air/.test(s)) return 'boarding_pass';
  if (/permit|visa|entry[_ -]?pass|ilp|rap/.test(s)) return 'permit';
  if (/hotel|voucher|stay|resort|cottage|tent|airbnb|booking|hostel|villa/.test(s)) return 'hotel';
  if (/aadhaar|aadhar|passport|license|licence|identity|id[_ -]?proof|\bdl\b/.test(s)) return 'id_proof';
  return 'other';
}

export function inferVaultCategoryFromScan(
  scan: { documentType?: unknown; fields?: unknown } | null | undefined,
  fallback: VaultDocument['category'] = 'other'
): VaultDocument['category'] {
  if (!scan || typeof scan !== 'object') return fallback;
  const docType = String(scan.documentType || '').toLowerCase();
  const fields = Array.isArray(scan.fields) ? scan.fields : [];
  const keys = fields
    .map((f) => (f && typeof f === 'object' ? String((f as { key?: unknown }).key || '') : ''))
    .filter(Boolean);
  if (keys.some((k) => /permit|visa/.test(k)) || /permit|visa/.test(docType)) return 'permit';
  if (keys.some((k) => k.startsWith('pnr_') || k.startsWith('bk_')) || /boarding|flight|train|ticket|pnr|bus|ferry/.test(docType)) return 'boarding_pass';
  if (keys.some((k) => /stay|hotel/.test(k)) || /hotel|stay|voucher|resort|cottage|villa|hostel/.test(docType)) return 'hotel';
  if (/passport|aadhaar|aadhar|id\b|license/.test(docType)) return 'id_proof';
  return fallback;
}

function openVaultDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('Offline document storage (IndexedDB) is unavailable in this browser.'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Could not open offline document vault.'));
  });
}

export async function saveVaultDocument(doc: VaultDocument): Promise<void> {
  const err = validateVaultInput(doc);
  if (err) throw new Error(err);
  const db = await openVaultDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(doc);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error || new Error('Failed to save document locally.'));
    };
  });
}

export async function listVaultDocuments(tripId?: string): Promise<VaultDocument[]> {
  const db = await openVaultDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).getAll();
    req.onsuccess = () => {
      db.close();
      let rows = Array.isArray(req.result) ? (req.result as VaultDocument[]) : [];
      if (tripId) {
        rows = rows.filter((r) => r.tripId === tripId);
      }
      rows.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
      resolve(rows);
    };
    req.onerror = () => {
      db.close();
      reject(req.error || new Error('Failed to read offline documents.'));
    };
  });
}

export async function retagVaultDocuments(docIds: string[], tripId: string): Promise<void> {
  if (!docIds.length || !tripId) return;
  const db = await openVaultDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    for (const id of docIds) {
      const getReq = store.get(id);
      getReq.onsuccess = () => {
        const rec = getReq.result as VaultDocument | undefined;
        if (rec) {
          rec.tripId = tripId;
          store.put(rec);
        }
      };
    }
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error || new Error('Failed to link uploaded documents to trip.'));
    };
  });
}

export async function getVaultDocument(id: string): Promise<VaultDocument | null> {
  const db = await openVaultDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(id);
    req.onsuccess = () => {
      db.close();
      resolve((req.result as VaultDocument) || null);
    };
    req.onerror = () => {
      db.close();
      reject(req.error || new Error('Failed to load document.'));
    };
  });
}

export async function deleteVaultDocument(id: string): Promise<void> {
  const db = await openVaultDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error || new Error('Failed to delete document.'));
    };
  });
}

export async function deleteVaultDocumentsForTrip(tripId: string): Promise<void> {
  if (!tripId) return;
  const docs = await listVaultDocuments(tripId);
  if (!docs.length) return;
  const db = await openVaultDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    for (const d of docs) store.delete(d.id);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error || new Error('Failed to delete trip documents.'));
    };
  });
}

const VAULT_ENC_ITERATIONS = 210_000;
const VAULT_MIN_PASSPHRASE_LEN = 8;

interface EncryptedVaultBundle {
  v: 1;
  alg: 'PBKDF2-SHA256-AES256GCM';
  iterations: number;
  salt: string;
  iv: string;
  ct: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const buffer = new ArrayBuffer(binary.length);
  const out = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

async function deriveVaultKey(passphrase: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const baseKey = await globalThis.crypto.subtle.importKey(
    'raw',
    enc.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return globalThis.crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function encryptVaultPayload(
  docs: VaultDocument[],
  passphrase: string
): Promise<string> {
  const pw = String(passphrase || '');
  if (pw.length < VAULT_MIN_PASSPHRASE_LEN) {
    throw new Error(`Use a passphrase of at least ${VAULT_MIN_PASSPHRASE_LEN} characters.`);
  }
  const saltBuf = new ArrayBuffer(16);
  const ivBuf = new ArrayBuffer(12);
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(saltBuf));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(ivBuf));
  const key = await deriveVaultKey(pw, salt, VAULT_ENC_ITERATIONS);
  const plainBytes = new TextEncoder().encode(JSON.stringify({ v: 1, docs }));
  const cipherBuf = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plainBytes);
  const bundle: EncryptedVaultBundle = {
    v: 1,
    alg: 'PBKDF2-SHA256-AES256GCM',
    iterations: VAULT_ENC_ITERATIONS,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(cipherBuf)),
  };
  return JSON.stringify(bundle);
}

export async function decryptVaultPayload(
  bundleText: string,
  passphrase: string
): Promise<VaultDocument[]> {
  const pw = String(passphrase || '');
  if (!pw) throw new Error('Enter the backup passphrase.');
  let parsed: Partial<EncryptedVaultBundle>;
  try {
    parsed = JSON.parse(bundleText) as Partial<EncryptedVaultBundle>;
  } catch {
    throw new Error('Invalid encrypted vault file.');
  }
  if (
    parsed.v !== 1 ||
    parsed.alg !== 'PBKDF2-SHA256-AES256GCM' ||
    typeof parsed.salt !== 'string' ||
    typeof parsed.iv !== 'string' ||
    typeof parsed.ct !== 'string' ||
    typeof parsed.iterations !== 'number' ||
    parsed.iterations < 10_000 ||
    parsed.iterations > 1_000_000
  ) {
    throw new Error('Unsupported or corrupted encrypted vault file.');
  }
  const salt = base64ToBytes(parsed.salt);
  const iv = base64ToBytes(parsed.iv);
  const ct = base64ToBytes(parsed.ct);
  const key = await deriveVaultKey(pw, salt, parsed.iterations);
  let plainBuf: ArrayBuffer;
  try {
    plainBuf = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  } catch {
    throw new Error('Incorrect passphrase or corrupted backup.');
  }
  const decoded = JSON.parse(new TextDecoder().decode(plainBuf)) as { docs?: unknown[] };
  if (!Array.isArray(decoded.docs)) {
    throw new Error('Backup contains no valid documents.');
  }
  const out: VaultDocument[] = [];
  for (const item of decoded.docs) {
    if (!item || typeof item !== 'object') continue;
    const d = item as Record<string, unknown>;
    const mimeType = typeof d.mimeType === 'string' ? d.mimeType : '';
    const sizeBytes = typeof d.sizeBytes === 'number' ? d.sizeBytes : 0;
    const dataUrl = typeof d.dataUrl === 'string' ? d.dataUrl : '';
    if (!ALLOWED_VAULT_MIME_TYPES.has(mimeType) || sizeBytes <= 0 || sizeBytes > MAX_VAULT_FILE_BYTES) continue;
    if (!isSafeVaultDataUrl(dataUrl, mimeType)) continue;
    out.push({
      id: typeof d.id === 'string' && d.id ? d.id : `doc_${Date.now().toString(36)}_${out.length}`,
      tripId: typeof d.tripId === 'string' ? d.tripId : undefined,
      name: typeof d.name === 'string' && d.name.trim() ? d.name.trim().slice(0, 120) : 'document',
      category:
        d.category === 'boarding_pass' ||
        d.category === 'permit' ||
        d.category === 'hotel' ||
        d.category === 'id_proof'
          ? d.category
          : 'other',
      mimeType,
      sizeBytes,
      dataUrl,
      addedAt: typeof d.addedAt === 'number' && Number.isFinite(d.addedAt) ? d.addedAt : Date.now(),
    });
  }
  return out;
}

export async function exportTripVaultEncrypted(tripId: string, passphrase: string): Promise<string> {
  const docs = await listVaultDocuments(tripId);
  if (!docs.length) throw new Error('No documents saved for this trip yet.');
  return encryptVaultPayload(docs, passphrase);
}

export async function importTripVaultEncrypted(
  bundleText: string,
  passphrase: string,
  targetTripId: string
): Promise<number> {
  const docs = await decryptVaultPayload(bundleText, passphrase);
  let count = 0;
  for (const doc of docs) {
    await saveVaultDocument({
      ...doc,
      tripId: targetTripId,
      id: `doc_${Date.now().toString(36)}_${count}_${Math.random().toString(36).slice(2, 6)}`,
    });
    count += 1;
  }
  return count;
}

