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

export interface VaultSummary {
  id: string;
  tripId?: string;
  name: string;
  category: VaultDocument['category'];
  mimeType: string;
  sizeBytes: number;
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
