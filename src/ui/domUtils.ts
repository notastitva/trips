import { escapeHtml, formatINR } from '../core/format.ts';

export { escapeHtml, formatINR };

export function avatarInitials(name: string): string {
  const parts = String(name || '?')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!parts.length) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

export function renderAvatar(name: string, color: string, size: 'sm' | 'md' = 'sm'): string {
  const cls = size === 'md' ? 'traveler-avatar is-md' : 'traveler-avatar';
  const safeColor = /^#[0-9a-fA-F]{6}$/.test(color) ? color : '#0d9488';
  return `<span class="${cls}" style="background:${safeColor}" aria-hidden="true">${escapeHtml(avatarInitials(name))}</span>`;
}

export function downloadFile(content: string, filename: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener noreferrer';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, 150);
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fallback below */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string' && reader.result) resolve(reader.result);
      else reject(new Error('Could not read file.'));
    };
    reader.onerror = () => reject(new Error('Could not read file.'));
    reader.readAsDataURL(file);
  });
}

export function dataUrlToBase64Parts(dataUrl: string): { mimeType: string; data: string } | null {
  const match = String(dataUrl || '').match(/^data:([^;]+);base64,(.+)$/);
  if (!match) return null;
  return { mimeType: match[1].toLowerCase(), data: match[2] };
}

export async function compressImageForAi(file: File, maxDim = 1600, quality = 0.82): Promise<{ mimeType: string; data: string }> {
  if (file.type === 'application/pdf') {
    const url = await fileToDataUrl(file);
    const parts = dataUrlToBase64Parts(url);
    if (!parts) throw new Error('Invalid PDF data.');
    return parts;
  }
  const rawUrl = await fileToDataUrl(file);
  if (typeof Image === 'undefined' || typeof document === 'undefined') {
    const parts = dataUrlToBase64Parts(rawUrl);
    if (!parts) throw new Error('Invalid image.');
    return parts;
  }
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          const ratio = Math.min(maxDim / width, maxDim / height);
          width = Math.round(width * ratio);
          height = Math.round(height * ratio);
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          const fallback = dataUrlToBase64Parts(rawUrl);
          if (fallback) resolve(fallback);
          else reject(new Error('Image conversion unavailable.'));
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        const compressed = canvas.toDataURL('image/jpeg', quality);
        const parts = dataUrlToBase64Parts(compressed);
        if (!parts) reject(new Error('Could not encode image.'));
        else resolve(parts);
      } catch (err) {
        reject(err instanceof Error ? err : new Error('Image compression failed.'));
      }
    };
    img.onerror = () => reject(new Error('Could not load image file.'));
    img.src = rawUrl;
  });
}

export function buildBookingIconLabel(type: string): string {
  const map: Record<string, string> = {
    flight: 'Flight',
    train: 'Train',
    bus: 'Bus',
    ferry: 'Ferry / Boat',
    cab: 'Cab / Transfer',
    stay: 'Stay',
    permit: 'Permit / Visa',
    activity: 'Activity',
    other: 'Booking',
  };
  return map[type] || 'Booking';
}
