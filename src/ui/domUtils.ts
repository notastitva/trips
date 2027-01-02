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

export function buildBookingIconSvg(type: string): string {
  const common =
    'width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
  switch (type) {
    case 'flight':
      return `<svg ${common}><path d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2z"></path></svg>`;
    case 'train':
      return `<svg ${common}><rect x="4" y="3" width="16" height="16" rx="2"></rect><path d="M4 11h16"></path><path d="M12 3v8"></path><path d="m8 19-2 3"></path><path d="m18 22-2-3"></path><circle cx="8.5" cy="15" r="0.8"></circle><circle cx="15.5" cy="15" r="0.8"></circle></svg>`;
    case 'bus':
      return `<svg ${common}><path d="M8 6v6"></path><path d="M16 6v6"></path><path d="M2 12h20"></path><rect x="3" y="4" width="18" height="14" rx="2"></rect><circle cx="7" cy="18" r="1.5"></circle><circle cx="17" cy="18" r="1.5"></circle></svg>`;
    case 'ferry':
      return `<svg ${common}><path d="M2 20c2-1 4-1 6 0s4 1 6 0 4-1 6 0"></path><path d="M4 16 6 8h12l2 8"></path><path d="M12 8V4"></path><path d="M9 4h6"></path></svg>`;
    case 'cab':
      return `<svg ${common}><path d="M5 17h14v-5l-2-5H7L5 12v5z"></path><circle cx="7.5" cy="17" r="1.5"></circle><circle cx="16.5" cy="17" r="1.5"></circle><path d="M5 12h14"></path></svg>`;
    case 'stay':
      return `<svg ${common}><path d="M3 18V8"></path><path d="M3 14h18v4"></path><path d="M7 14V10a2 2 0 0 1 2-2h6a4 4 0 0 1 4 4v2"></path><path d="M21 18v-2"></path></svg>`;
    case 'permit':
      return `<svg ${common}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="9" y1="14" x2="15" y2="14"></line><line x1="9" y1="18" x2="13" y2="18"></line></svg>`;
    case 'activity':
      return `<svg ${common}><circle cx="12" cy="12" r="9"></circle><polygon points="10 14 14 10 12 16 10 14"></polygon></svg>`;
    default:
      return `<svg ${common}><path d="M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z"></path><path d="M13 5v2"></path><path d="M13 17v2"></path><path d="M13 11v2"></path></svg>`;
  }
}

export function buildExpenseCategoryIconSvg(category: string): string {
  const common =
    'width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
  const key = (category || '').toLowerCase();
  if (key.includes('stay') || key.includes('hotel')) {
    return `<svg ${common}><path d="M3 18V8"></path><path d="M3 14h18v4"></path><path d="M7 14V10a2 2 0 0 1 2-2h6a4 4 0 0 1 4 4v2"></path><path d="M21 18v-2"></path></svg>`;
  }
  if (key.includes('flight') || key.includes('transit') || key.includes('transport') || key.includes('local') || key.includes('ferry')) {
    return `<svg ${common}><path d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2z"></path></svg>`;
  }
  if (key.includes('din') || key.includes('food') || key.includes('meal') || key.includes('cafe')) {
    return `<svg ${common}><path d="M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2"></path><path d="M7 2v20"></path><path d="M21 15V2v0a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3Zm0 0v7"></path></svg>`;
  }
  if (key.includes('activ') || key.includes('tour') || key.includes('sight') || key.includes('ticket')) {
    return `<svg ${common}><circle cx="12" cy="12" r="9"></circle><polygon points="10 14 14 10 12 16 10 14"></polygon></svg>`;
  }
  return `<svg ${common}><rect x="2" y="5" width="20" height="14" rx="2"></rect><line x1="2" y1="10" x2="22" y2="10"></line></svg>`;
}

export async function shareOrCopyText(
  title: string,
  text: string,
  copyFallback: (val: string) => Promise<boolean>
): Promise<'shared' | 'copied' | 'cancelled' | 'failed'> {
  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    try {
      await navigator.share({ title, text });
      return 'shared';
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return 'cancelled';
      }
      // Fall through to clipboard copy if share fails for non-cancel reasons
    }
  }
  const ok = await copyFallback(text);
  return ok ? 'copied' : 'failed';
}

