/**
 * Pure 12-hour AM/PM timing, opening-hours validation, and Google Maps link/hours
 * helpers for Trip stops (India-friendly defaults, zero external dependencies).
 */

export type Meridiem = 'AM' | 'PM';

export interface Time12h {
  hour12: number; // 1..12
  minute: number; // 0..59
  meridiem: Meridiem;
}

export interface ParsedTimeRange {
  startMin: number; // 0..1439
  endMin: number | null; // 0..1439
  endsNextDay: boolean;
}

export interface OpenHoursSpec {
  openMin: number; // 0..1439
  closeMin: number; // 0..1439 (may be < openMin for overnight venues)
  closedDays: number[]; // 0 = Sun .. 6 = Sat
  raw: string;
}

export interface HoursWarning {
  level: 'warn';
  message: string;
}

export const OPEN_HOURS_PREFIX = 'Hours: ';
export const NEXT_DAY_MARKER = ' (+1)';
const NEXT_DAY_SUFFIX_RE = /\s*\(\s*\+1(?:\s*day)?\s*\)\s*$/i;
export const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const WEEKDAY_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

export function toMinutes12h(hour12: number, minute: number, meridiem: Meridiem): number {
  const h = Math.max(1, Math.min(12, Math.round(hour12) || 12));
  const m = Math.max(0, Math.min(59, Math.round(minute) || 0));
  let h24 = h % 12;
  if (meridiem === 'PM') h24 += 12;
  return h24 * 60 + m;
}

export function fromMinutesTo12h(totalMin: number): Time12h {
  const norm = ((Math.round(totalMin) % 1440) + 1440) % 1440;
  const h24 = Math.floor(norm / 60);
  const minute = norm % 60;
  const meridiem: Meridiem = h24 >= 12 ? 'PM' : 'AM';
  const hour12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return { hour12, minute, meridiem };
}

export function formatTime12h(totalMin: number): string {
  const { hour12, minute, meridiem } = fromMinutesTo12h(totalMin);
  return `${hour12}:${String(minute).padStart(2, '0')} ${meridiem}`;
}

export function formatTimeRange12h(startMin: number, endMin: number | null, endsNextDay = false): string {
  const autoNext = endMin !== null && Number.isFinite(endMin) && endMin < startMin;
  const suffix = endsNextDay || autoNext ? NEXT_DAY_MARKER : '';
  if (endMin === null || !Number.isFinite(endMin)) return `${formatTime12h(startMin)}${suffix}`;
  return `${formatTime12h(startMin)} – ${formatTime12h(endMin)}${suffix}`;
}

/**
 * Derives the legacy Firestore `slot` field silently from a stop's start time
 * so the UI never needs redundant Morning/Afternoon/Evening/Night pickers.
 */
export function inferSlotFromMinutes(
  startMin: number | null,
  fallback: 'Morning' | 'Afternoon' | 'Evening' | 'Night' = 'Afternoon'
): 'Morning' | 'Afternoon' | 'Evening' | 'Night' {
  if (startMin === null || !Number.isFinite(startMin)) return fallback;
  const norm = ((Math.round(startMin) % 1440) + 1440) % 1440;
  if (norm >= 300 && norm < 720) return 'Morning'; // 5:00 AM – 11:59 AM
  if (norm >= 720 && norm < 1020) return 'Afternoon'; // 12:00 PM – 4:59 PM
  if (norm >= 1020 && norm < 1260) return 'Evening'; // 5:00 PM – 8:59 PM
  return 'Night'; // 9:00 PM – 4:59 AM
}

/**
 * Formats duration between start and end times (e.g., "2h 30m", "3h", "45m").
 */
export function computeDurationLabel(
  startMin: number,
  endMin: number | null,
  endsNextDay = false
): string {
  if (endMin === null || !Number.isFinite(endMin)) return '';
  let diff = endMin - startMin;
  if (endsNextDay || diff < 0) diff += 1440;
  if (diff <= 0) return '';
  const hrs = Math.floor(diff / 60);
  const mins = diff % 60;
  if (hrs > 0 && mins > 0) return `${hrs}h ${mins}m`;
  if (hrs > 0) return `${hrs}h`;
  return `${mins}m`;
}

/**
 * Returns the next-day carry-over window label if a stop crosses 12:00 AM.
 */
export function getCarryOverRangeLabel(timeStr: string): string | null {
  const parsed = parseTimeRange(timeStr);
  if (!parsed?.endsNextDay) return null;
  if (parsed.endMin === null) return 'After 12:00 AM';
  if (parsed.endMin === 0) return 'Until 12:00 AM';
  return `12:00 AM – ${formatTime12h(parsed.endMin)}`;
}

/**
 * Parses a single clock token like "9:30 AM", "3pm", "14:00", "09:15", "12 AM", "12:00 PM".
 */
export function parseTimeToken(raw: string): number | null {
  const text = String(raw || '').trim();
  if (!text) return null;
  const match = text.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?$/i);
  if (!match) return null;
  const h = Number(match[1]);
  const m = match[2] !== undefined ? Number(match[2]) : 0;
  const merRaw = (match[3] || '').replace(/\./g, '').toUpperCase();
  if (!Number.isFinite(h) || !Number.isFinite(m) || m < 0 || m > 59) return null;

  if (merRaw === 'AM' || merRaw === 'PM') {
    if (h < 1 || h > 12) return null;
    return toMinutes12h(h, m, merRaw);
  }
  if (h < 0 || h > 23) return null;
  return h * 60 + m;
}

/**
 * Parses a range like "14:00 – 16:00", "3:00 PM - 6:00 PM", "3-6 PM", "9:30 AM",
 * or past-midnight carry-over strings like "10:30 PM – 2:00 AM (+1)" / "10:30 PM (+1)".
 */
export function parseTimeRange(raw: string): ParsedTimeRange | null {
  let text = String(raw || '').trim();
  if (!text) return null;

  let endsNextDay = false;
  if (NEXT_DAY_SUFFIX_RE.test(text)) {
    endsNextDay = true;
    text = text.replace(NEXT_DAY_SUFFIX_RE, '').trim();
  }

  const single = parseTimeToken(text);
  if (single !== null) return { startMin: single, endMin: null, endsNextDay };

  const parts = text.split(/\s*(?:–|—|-|\bto\b)\s*/i);
  if (parts.length !== 2) return null;
  const leftRaw = parts[0].trim();
  const rightRaw = parts[1].trim();
  const rightMerMatch = rightRaw.match(/(am|pm|a\.m\.|p\.m\.)$/i);
  const leftHasMer = /(am|pm|a\.m\.|p\.m\.)$/i.test(leftRaw);

  let startMin = parseTimeToken(leftRaw);
  const endMin = parseTimeToken(rightRaw);

  if (!leftHasMer && rightMerMatch && /^\d{1,2}(?::\d{2})?$/.test(leftRaw)) {
    const inferred = parseTimeToken(`${leftRaw} ${rightMerMatch[1]}`);
    if (inferred !== null) startMin = inferred;
  }

  if (startMin === null || endMin === null) return null;
  if (endMin < startMin) endsNextDay = true;
  return { startMin, endMin, endsNextDay };
}

/**
 * Displays any stored stop time (including legacy 24-hour "14:00 – 16:00") in 12-hour AM/PM.
 * Strips raw `(+1)` markers so the UI can show a clean `→ Next day` badge instead.
 * Preserves non-clock labels such as "Flexible".
 */
export function formatTimeRangeDisplay(raw: string): string {
  const clean = String(raw || '').trim();
  if (!clean) return 'Flexible';
  const parsed = parseTimeRange(clean);
  if (!parsed) return clean;
  if (parsed.endMin === null) return formatTime12h(parsed.startMin);
  return `${formatTime12h(parsed.startMin)} – ${formatTime12h(parsed.endMin)}`;
}

/**
 * Formats an OpenHoursSpec into the compact human-readable line saved in `highlights`.
 */
export function formatOpenHoursLine(spec: Pick<OpenHoursSpec, 'openMin' | 'closeMin' | 'closedDays'>): string {
  const range = formatTimeRange12h(spec.openMin, spec.closeMin);
  const closed = Array.from(new Set(spec.closedDays.filter((d) => d >= 0 && d <= 6))).sort((a, b) => a - b);
  if (!closed.length) return `${OPEN_HOURS_PREFIX}${range}`;
  return `${OPEN_HOURS_PREFIX}${range} · Closed ${closed.map((d) => WEEKDAY_SHORT[d]).join(', ')}`;
}

/**
 * Parses a "Hours: 3:00 PM – 6:00 PM · Closed Fri" line (without or with prefix).
 */
export function parseOpenHoursText(raw: string): OpenHoursSpec | null {
  const text = String(raw || '').trim();
  if (!text) return null;
  const body = text.startsWith(OPEN_HOURS_PREFIX) ? text.slice(OPEN_HOURS_PREFIX.length).trim() : text;
  const [rangePart, closedPart = ''] = body.split(/\s*·\s*closed\s+/i);
  const range = parseTimeRange((rangePart || '').trim());
  if (!range || range.endMin === null) return null;

  const closedDays: number[] = [];
  if (closedPart) {
    const tokens = closedPart.split(/[\s,/]+/).map((t) => t.trim().toLowerCase()).filter(Boolean);
    for (const tok of tokens) {
      const idx = WEEKDAY_SHORT.findIndex((d) => tok.startsWith(d.toLowerCase()));
      if (idx >= 0 && !closedDays.includes(idx)) closedDays.push(idx);
    }
  }
  return {
    openMin: range.startMin,
    closeMin: range.endMin,
    closedDays: closedDays.sort((a, b) => a - b),
    raw: body,
  };
}

export function extractOpenHoursFromHighlights(highlights: string[] | undefined): OpenHoursSpec | null {
  if (!Array.isArray(highlights)) return null;
  for (const h of highlights) {
    if (typeof h === 'string' && h.trim().startsWith(OPEN_HOURS_PREFIX)) {
      const parsed = parseOpenHoursText(h);
      if (parsed) return parsed;
    }
  }
  return null;
}

export function stripOpenHoursFromHighlights(highlights: string[] | undefined): string[] {
  if (!Array.isArray(highlights)) return [];
  return highlights.filter((h) => !(typeof h === 'string' && h.trim().startsWith(OPEN_HOURS_PREFIX)));
}

/**
 * Replaces or removes the single `Hours: ...` line in `highlights`, staying within
 * Firestore's 6-item / 140-char constraint.
 */
export function upsertOpenHoursInHighlights(
  highlights: string[] | undefined,
  spec: Pick<OpenHoursSpec, 'openMin' | 'closeMin' | 'closedDays'> | null
): string[] {
  const base = stripOpenHoursFromHighlights(highlights)
    .map((h) => String(h || '').trim().slice(0, 140))
    .filter(Boolean);
  if (!spec) return base.slice(0, 6);
  const line = formatOpenHoursLine(spec).slice(0, 140);
  return [line, ...base.slice(0, 5)];
}

function isMinuteWithinWindow(min: number, openMin: number, closeMin: number): boolean {
  if (openMin === closeMin) return true; // Treat 0:00 – 0:00 or identical bounds as 24h open
  if (closeMin > openMin) {
    return min >= openMin && min < closeMin;
  }
  // Overnight venue (e.g., 6:00 PM – 1:00 AM)
  return min >= openMin || min < closeMin;
}

function isEndWithinWindow(endMin: number, openMin: number, closeMin: number): boolean {
  if (openMin === closeMin) return true;
  if (closeMin > openMin) {
    return endMin > openMin && endMin <= closeMin;
  }
  return endMin > openMin || endMin <= closeMin;
}

/**
 * Returns a non-blocking warning if the scheduled stop time falls outside opening hours
 * or lands on a weekday when the venue is closed.
 */
export function checkStopAgainstOpenHours(
  timeStr: string,
  hours: OpenHoursSpec | null,
  isoDate?: string
): HoursWarning | null {
  if (!hours) return null;

  if (isoDate && /^\d{4}-\d{2}-\d{2}$/.test(isoDate) && hours.closedDays.length > 0) {
    const [y, m, d] = isoDate.split('-').map(Number);
    const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    if (hours.closedDays.includes(weekday)) {
      return {
        level: 'warn',
        message: `Usually closed on ${WEEKDAY_LONG[weekday]}. Double-check timings before visiting.`,
      };
    }
  }

  const parsed = parseTimeRange(timeStr);
  if (!parsed) return null;

  const hoursLabel = formatTimeRange12h(hours.openMin, hours.closeMin);
  if (!isMinuteWithinWindow(parsed.startMin, hours.openMin, hours.closeMin)) {
    return {
      level: 'warn',
      message: `Outside opening hours (${hoursLabel}). You chose ${formatTime12h(parsed.startMin)}.`,
    };
  }

  if (parsed.endMin !== null && !isEndWithinWindow(parsed.endMin, hours.openMin, hours.closeMin)) {
    return {
      level: 'warn',
      message: `Ends past closing time (${formatTime12h(hours.closeMin)}). Open ${hoursLabel}.`,
    };
  }

  return null;
}

export interface ParsedGoogleMapsLink {
  title: string;
  mapQuery: string;
  isShortLink?: boolean;
}

/**
 * Parses common full Google Maps URLs client-side with zero API cost.
 * Short `maps.app.goo.gl` links cannot be expanded in browsers due to CORS.
 */
export function parseGoogleMapsUrl(raw: string): ParsedGoogleMapsLink | null {
  const trimmed = String(raw || '').trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host === 'maps.app.goo.gl' || host === 'goo.gl') {
    return { title: '', mapQuery: '', isShortLink: true };
  }
  const isGoogleMaps =
    host.includes('google.') && (host.startsWith('maps.') || url.pathname.startsWith('/maps'));
  if (!isGoogleMaps) return null;

  const decodePlus = (s: string) => {
    try {
      return decodeURIComponent(s.replace(/\+/g, ' ')).trim();
    } catch {
      return s.replace(/\+/g, ' ').trim();
    }
  };

  const placeMatch = url.pathname.match(/\/maps\/place\/([^/]+)/i);
  if (placeMatch?.[1]) {
    const title = decodePlus(placeMatch[1]).slice(0, 120);
    return { title, mapQuery: title };
  }

  const q = url.searchParams.get('query') || url.searchParams.get('q') || url.searchParams.get('destination') || '';
  if (q) {
    const clean = decodePlus(q).slice(0, 160);
    const title = clean.split(',')[0]?.trim().slice(0, 120) || clean;
    return { title, mapQuery: clean };
  }

  return null;
}

/**
 * Converts Google Places API (New) `regularOpeningHours.periods` into a compact OpenHoursSpec.
 * Picks the most common daily window and marks any weekday missing from `periods` as closed.
 */
export function convertGoogleOpeningHours(
  regularOpeningHours: unknown
): Pick<OpenHoursSpec, 'openMin' | 'closeMin' | 'closedDays'> | null {
  if (!regularOpeningHours || typeof regularOpeningHours !== 'object') return null;
  const periods = (regularOpeningHours as { periods?: unknown }).periods;
  if (!Array.isArray(periods) || !periods.length) return null;

  const openWeekdays = new Set<number>();
  const windowCounts = new Map<string, { openMin: number; closeMin: number; count: number }>();

  for (const p of periods) {
    if (!p || typeof p !== 'object') continue;
    const rec = p as {
      open?: { day?: number; hour?: number; minute?: number };
      close?: { day?: number; hour?: number; minute?: number };
    };
    const o = rec.open;
    if (!o || typeof o.day !== 'number' || typeof o.hour !== 'number') continue;
    openWeekdays.add(o.day);
    const openMin = Math.max(0, Math.min(1439, o.hour * 60 + (typeof o.minute === 'number' ? o.minute : 0)));
    const closeMin = rec.close && typeof rec.close.hour === 'number'
      ? Math.max(0, Math.min(1439, rec.close.hour * 60 + (typeof rec.close.minute === 'number' ? rec.close.minute : 0)))
      : openMin;
    const key = `${openMin}-${closeMin}`;
    const prev = windowCounts.get(key);
    if (prev) prev.count += 1;
    else windowCounts.set(key, { openMin, closeMin, count: 1 });
  }

  if (!windowCounts.size) return null;
  const best = Array.from(windowCounts.values()).sort((a, b) => b.count - a.count)[0];
  const closedDays: number[] = [];
  for (let d = 0; d < 7; d++) {
    if (!openWeekdays.has(d)) closedDays.push(d);
  }
  return { openMin: best.openMin, closeMin: best.closeMin, closedDays };
}
