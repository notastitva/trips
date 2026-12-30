export type TripScheduleBucket = 'ongoing' | 'upcoming' | 'past' | 'unscheduled';

export type TripArtVariant = 'mountains' | 'coast' | 'heritage' | 'city';

export interface TripScheduleInput {
  startDate?: string;
  endDate?: string;
  dateLabel?: string;
  totalDays?: number;
}

export interface TripScheduleInfo {
  bucket: TripScheduleBucket;
  startDate: string;
  endDate: string;
  badgeText: string;
  sortKey: number;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const MONTH_MAP: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function toIsoDate(year: number, month: number, day: number): string {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return '';
  if (month < 1 || month > 12 || day < 1 || day > 31) return '';
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return '';
  }
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function isoToEpochDay(iso: string): number {
  if (!ISO_DATE_RE.test(iso)) return Number.NaN;
  const [y, m, d] = iso.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
}

function addDaysIso(iso: string, days: number): string {
  const epochDay = isoToEpochDay(iso);
  if (!Number.isFinite(epochDay)) return '';
  const dt = new Date((epochDay + days) * 86_400_000);
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

export function getLocalTodayIso(now: Date = new Date()): string {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

/**
 * Parses common human-readable trip date labels into `{ startDate, endDate }` ISO strings.
 * Handles ISO ranges, "Dec 24–28, 2026", "Nov 28 – Dec 2, 2026", "24–28 Dec 2026",
 * "Dec 24, 2026 – Jan 2, 2027", and single dates with optional `totalDays`.
 */
export function parseDateRangeFromLabel(
  rawLabel: string | undefined,
  totalDays?: number
): { startDate: string; endDate: string } {
  const label = String(rawLabel || '').trim();
  if (!label) return { startDate: '', endDate: '' };

  const daysSpan = Math.max(1, Math.floor(Number(totalDays) || 1));

  // 1) Explicit ISO dates anywhere in the string
  const isoMatches = label.match(/\b(\d{4}-\d{2}-\d{2})\b/g);
  if (isoMatches && isoMatches.length >= 1) {
    const startDate = isoMatches[0];
    const endDate =
      isoMatches.length >= 2 && isoMatches[1] >= startDate
        ? isoMatches[1]
        : addDaysIso(startDate, daysSpan - 1) || startDate;
    return { startDate, endDate };
  }

  const normalized = label
    .replace(/\u2013|\u2014|\u2212/g, '-')
    .replace(/\bto\b/gi, '-')
    .replace(/\s+/g, ' ')
    .trim();

  // Extract trailing/explicit 4-digit year (fallback empty if absent)
  const years = [...normalized.matchAll(/\b(20\d{2})\b/g)].map((m) => Number(m[1]));
  if (!years.length) return { startDate: '', endDate: '' };
  const defaultYear = years[years.length - 1];

  // 2) Cross-month: "Nov 28, 2026 - Dec 2, 2026" or "Nov 28 - Dec 2, 2026"
  let m = normalized.match(
    /\b([A-Za-z]{3,9})\s+(\d{1,2})(?:,?\s*(20\d{2}))?\s*-\s*([A-Za-z]{3,9})\s+(\d{1,2})(?:,?\s*(20\d{2}))?\b/
  );
  if (m) {
    const m1 = MONTH_MAP[m[1].toLowerCase()];
    const m2 = MONTH_MAP[m[4].toLowerCase()];
    if (m1 && m2) {
      const y2 = m[6] ? Number(m[6]) : defaultYear;
      const y1 = m[3] ? Number(m[3]) : m2 < m1 ? y2 - 1 : y2;
      const startDate = toIsoDate(y1, m1, Number(m[2]));
      const endDate = toIsoDate(y2, m2, Number(m[5]));
      if (startDate && endDate && endDate >= startDate) {
        return { startDate, endDate };
      }
    }
  }

  // 3) Cross-month day-first: "28 Nov - 2 Dec 2026" or "28 Nov 2026 - 2 Dec 2027"
  m = normalized.match(
    /\b(\d{1,2})\s+([A-Za-z]{3,9})(?:\s*,?\s*(20\d{2}))?\s*-\s*(\d{1,2})\s+([A-Za-z]{3,9})(?:\s*,?\s*(20\d{2}))?\b/
  );
  if (m) {
    const m1 = MONTH_MAP[m[2].toLowerCase()];
    const m2 = MONTH_MAP[m[5].toLowerCase()];
    if (m1 && m2) {
      const y2 = m[6] ? Number(m[6]) : defaultYear;
      const y1 = m[3] ? Number(m[3]) : m2 < m1 ? y2 - 1 : y2;
      const startDate = toIsoDate(y1, m1, Number(m[1]));
      const endDate = toIsoDate(y2, m2, Number(m[4]));
      if (startDate && endDate && endDate >= startDate) {
        return { startDate, endDate };
      }
    }
  }

  // 4) Same-month month-first: "Dec 24-28, 2026"
  m = normalized.match(/\b([A-Za-z]{3,9})\s+(\d{1,2})\s*-\s*(\d{1,2})(?:,?\s*(20\d{2}))?\b/);
  if (m) {
    const mo = MONTH_MAP[m[1].toLowerCase()];
    if (mo) {
      const yr = m[4] ? Number(m[4]) : defaultYear;
      const startDate = toIsoDate(yr, mo, Number(m[2]));
      const endDate = toIsoDate(yr, mo, Number(m[3]));
      if (startDate && endDate && endDate >= startDate) {
        return { startDate, endDate };
      }
    }
  }

  // 5) Same-month day-first: "24-28 Dec 2026"
  m = normalized.match(/\b(\d{1,2})\s*-\s*(\d{1,2})\s+([A-Za-z]{3,9})(?:,?\s*(20\d{2}))?\b/);
  if (m) {
    const mo = MONTH_MAP[m[3].toLowerCase()];
    if (mo) {
      const yr = m[4] ? Number(m[4]) : defaultYear;
      const startDate = toIsoDate(yr, mo, Number(m[1]));
      const endDate = toIsoDate(yr, mo, Number(m[2]));
      if (startDate && endDate && endDate >= startDate) {
        return { startDate, endDate };
      }
    }
  }

  // 6) Single date month-first: "Dec 24, 2026"
  m = normalized.match(/\b([A-Za-z]{3,9})\s+(\d{1,2})(?:,?\s*(20\d{2}))\b/);
  if (m) {
    const mo = MONTH_MAP[m[1].toLowerCase()];
    if (mo) {
      const startDate = toIsoDate(Number(m[3]), mo, Number(m[2]));
      if (startDate) {
        return { startDate, endDate: addDaysIso(startDate, daysSpan - 1) || startDate };
      }
    }
  }

  // 7) Single date day-first: "24 Dec 2026"
  m = normalized.match(/\b(\d{1,2})\s+([A-Za-z]{3,9})(?:,?\s*(20\d{2}))\b/);
  if (m) {
    const mo = MONTH_MAP[m[2].toLowerCase()];
    if (mo) {
      const startDate = toIsoDate(Number(m[3]), mo, Number(m[1]));
      if (startDate) {
        return { startDate, endDate: addDaysIso(startDate, daysSpan - 1) || startDate };
      }
    }
  }

  return { startDate: '', endDate: '' };
}

export function classifyTripSchedule(
  input: TripScheduleInput,
  todayIso: string = getLocalTodayIso()
): TripScheduleInfo {
  const daysSpan = Math.max(1, Math.floor(Number(input.totalDays) || 1));
  let startDate = ISO_DATE_RE.test(String(input.startDate || '')) ? String(input.startDate) : '';
  let endDate = ISO_DATE_RE.test(String(input.endDate || '')) ? String(input.endDate) : '';

  if (!startDate) {
    const parsed = parseDateRangeFromLabel(input.dateLabel, daysSpan);
    startDate = parsed.startDate;
    if (!endDate) endDate = parsed.endDate;
  }
  if (startDate && (!endDate || endDate < startDate)) {
    endDate = addDaysIso(startDate, daysSpan - 1) || startDate;
  }

  if (!startDate || !endDate) {
    return {
      bucket: 'unscheduled',
      startDate: '',
      endDate: '',
      badgeText: 'Dates TBD',
      sortKey: Number.MAX_SAFE_INTEGER,
    };
  }

  const todayDay = isoToEpochDay(todayIso);
  const startDay = isoToEpochDay(startDate);
  const endDay = isoToEpochDay(endDate);

  if (endDay < todayDay) {
    const daysAgo = todayDay - endDay;
    return {
      bucket: 'past',
      startDate,
      endDate,
      badgeText: daysAgo === 1 ? 'Yesterday' : daysAgo <= 30 ? `${daysAgo}d ago` : 'Completed',
      sortKey: -endDay,
    };
  }

  if (startDay <= todayDay && todayDay <= endDay) {
    const dayNum = todayDay - startDay + 1;
    const total = endDay - startDay + 1;
    return {
      bucket: 'ongoing',
      startDate,
      endDate,
      badgeText: total > 1 ? `Day ${dayNum} of ${total}` : 'Today',
      sortKey: -1_000_000_000 + startDay,
    };
  }

  const daysUntil = startDay - todayDay;
  return {
    bucket: 'upcoming',
    startDate,
    endDate,
    badgeText:
      daysUntil === 1
        ? 'Tomorrow'
        : daysUntil <= 60
          ? `In ${daysUntil} days`
          : `In ${Math.round(daysUntil / 30)} mo`,
    sortKey: startDay,
  };
}

/**
 * Picks a calm editorial destination illustration theme deterministically from a trip title.
 */
export function getTripArtVariant(title: string): TripArtVariant {
  const s = String(title || '').toLowerCase();
  if (/\b(goa|beach|island|andaman|kerala|kochi|varkala|pondicherry|gokarna|maldives|bali|phuket|coast|sea|lakshadweep)\b/.test(s)) {
    return 'coast';
  }
  if (/\b(manali|shimla|ladakh|leh|spiti|kasol|darjeeling|sikkim|gangtok|munnar|ooty|mussoorie|rishikesh|nainital|himachal|kashmir|mountain|hill|trek|alps|valley)\b/.test(s)) {
    return 'mountains';
  }
  if (/\b(jaipur|udaipur|jodhpur|jaisalmer|agra|varanasi|hampi|khajuraho|mysore|fort|palace|heritage|rajasthan|rome|kyoto|cairo|amber)\b/.test(s)) {
    return 'heritage';
  }
  if (/\b(mumbai|delhi|bangalore|bengaluru|hyderabad|chennai|kolkata|pune|tokyo|singapore|dubai|london|paris|nyc|york|bangkok|city|weekend)\b/.test(s)) {
    return 'city';
  }
  const variants: TripArtVariant[] = ['mountains', 'coast', 'heritage', 'city'];
  let hash = 0;
  for (let i = 0; i < s.length; i += 1) {
    hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
  }
  return variants[hash % variants.length];
}
