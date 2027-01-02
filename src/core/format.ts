export function escapeHtml(str: unknown): string {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatINR(num: number): string {
  const n = Math.round(Number(num) || 0);
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  try {
    return sign + '₹' + abs.toLocaleString('en-IN');
  } catch {
    const s = String(abs);
    let last3 = s.slice(-3);
    const other = s.slice(0, -3);
    if (other) last3 = ',' + last3;
    return sign + '₹' + other.replace(/\B(?=(\d{2})+(?!\d))/g, ',') + last3;
  }
}

export function parseActualValue(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  const cleaned = String(raw).replace(/[^0-9.]/g, '').trim();
  if (cleaned === '') return null;
  const val = parseFloat(cleaned);
  if (isNaN(val) || val < 0) return null;
  return Math.round(val);
}

export function formatCapBadge(cap: number): string {
  if (cap >= 100000) {
    const lakhs = cap / 100000;
    const label = lakhs % 1 === 0 ? String(lakhs) : String(Number(lakhs.toFixed(2)));
    return '₹' + label + 'L Cap';
  }
  return '₹' + Math.round(cap / 1000) + 'k Cap';
}

export function sanitizePhoneForTel(raw: unknown): string {
  const digits = String(raw || '').replace(/[^0-9+]/g, '');
  return digits.length >= 6 ? digits : '';
}
