import {
  TRAVELER_COLORS,
  addDaysIso,
  createTraveler,
  isValidIsoDate,
  makeSafeId,
  todayIsoDate,
  type BookingItem,
  type BookingType,
  type ImportedDayDraft,
  type StopSlot,
  type Traveler,
  type TripPace,
  type TripStop,
} from './tripModel.ts';

export type TextItineraryKind = 'structured_itinerary' | 'freeform_prompt';

export interface ParsedTextTripResult {
  kind: TextItineraryKind;
  title: string;
  startDate: string; // '' if not explicitly present
  endDate: string; // '' if not explicitly present
  durationDays: number; // 0 if not found
  locations: string[];
  bookings: BookingItem[];
  budgetCap: number; // 0 if not found
  travelers: Traveler[]; // Always [] — users must be invited by verified Google email
  travelerCountHint: number; // 0 if not mentioned in text
  travelerNamesHint: string[]; // Informational names mentioned in text (never auto-added as travelers)
  vibes: string[];
  pace?: TripPace;
  mustDos: string;
  constraints: string;
  perLegNotes: Record<string, string>;
  importedDays: ImportedDayDraft[];
  missingFields: string[];
  summary: string;
  source: 'ai' | 'offline';
}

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

const STOP_WORDS = new Set([
  'morning',
  'afternoon',
  'evening',
  'night',
  'day',
  'days',
  'week',
  'weekend',
  'trip',
  'itinerary',
  'plan',
  'budget',
  'friends',
  'family',
  'couple',
  'solo',
  'adults',
  'people',
  'person',
  'travelers',
  'flight',
  'train',
  'bus',
  'hotel',
  'stay',
  'ferry',
  'cafe',
  'cafes',
  'food',
  'beach',
  'beaches',
  'sunset',
  'nightlife',
  'heritage',
  'nature',
  'adventure',
  'trek',
  'shopping',
  'markets',
  'relaxed',
  'balanced',
  'packed',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
  'mon',
  'tue',
  'wed',
  'thu',
  'fri',
  'sat',
  'sun',
  'jan',
  'feb',
  'mar',
  'apr',
  'may',
  'jun',
  'jul',
  'aug',
  'sep',
  'oct',
  'nov',
  'dec',
  'january',
  'february',
  'march',
  'april',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
  'inr',
  'rs',
  'india',
  'veg',
  'vegetarian',
  'strict',
  'only',
  'with',
  'from',
  'into',
  'around',
  'near',
  'visit',
  'check',
  'dinner',
  'lunch',
  'breakfast',
]);

const DAY_HEADER_RE = /^\s*(?:#{1,4}\s*)?(?:\*{1,2})?(?:day|d)\s*(\d{1,2})\b(?:\s*[:\-–—.]\s*(.+?))?(?:\*{1,2})?\s*$/i;

export function detectTextItineraryKind(text: string): TextItineraryKind {
  const lines = String(text || '').split(/\r?\n/);
  let dayHeaderCount = 0;
  for (const line of lines) {
    if (DAY_HEADER_RE.test(line)) dayHeaderCount += 1;
  }
  return dayHeaderCount >= 2 || (dayHeaderCount === 1 && /\n\s*(?:[-•*]|\d+\.|morning|afternoon|evening|night)/i.test(text))
    ? 'structured_itinerary'
    : 'freeform_prompt';
}

function toIso(year: number, month: number, day: number): string {
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  const iso = `${year}-${mm}-${dd}`;
  return isValidIsoDate(iso) ? iso : '';
}

function resolveYear(month: number, day: number, explicitYear?: string, refIso?: string): number {
  if (explicitYear && /^\d{4}$/.test(explicitYear)) return Number(explicitYear);
  const ref = isValidIsoDate(refIso) ? refIso : todayIsoDate();
  const [ry, rm, rd] = ref.split('-').map(Number);
  if (month < rm || (month === rm && day < rd)) return ry + 1;
  return ry;
}

function parseDatesAndDuration(
  text: string,
  refIso?: string
): { startDate: string; endDate: string; durationDays: number } {
  let startDate = '';
  let endDate = '';
  let durationDays = 0;

  // 1. ISO date range: 2027-01-10 to 2027-01-15
  const isoRange = text.match(/(\d{4}-\d{2}-\d{2})\s*(?:to|–|—|-|until|through)\s*(\d{4}-\d{2}-\d{2})/i);
  if (isoRange && isValidIsoDate(isoRange[1]) && isValidIsoDate(isoRange[2]) && isoRange[2] >= isoRange[1]) {
    startDate = isoRange[1];
    endDate = isoRange[2];
  }

  // 2. Same-month readable range: "Feb 12-16, 2027" or "12-16 Feb 2027"
  if (!startDate) {
    const mFirst = text.match(
      /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})\s*(?:to|–|—|-)\s*(\d{1,2})(?:,?\s*(\d{4}))?\b/i
    );
    if (mFirst) {
      const m = MONTH_MAP[mFirst[1].toLowerCase()];
      const d1 = Number(mFirst[2]);
      const d2 = Number(mFirst[3]);
      const y = resolveYear(m, d1, mFirst[4], refIso);
      const s = toIso(y, m, d1);
      const e = toIso(y, m, d2);
      if (s && e && e >= s) {
        startDate = s;
        endDate = e;
      }
    }
  }

  if (!startDate) {
    const dFirst = text.match(
      /\b(\d{1,2})\s*(?:to|–|—|-)\s*(\d{1,2})\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:,?\s*(\d{4}))?\b/i
    );
    if (dFirst) {
      const m = MONTH_MAP[dFirst[3].toLowerCase()];
      const d1 = Number(dFirst[1]);
      const d2 = Number(dFirst[2]);
      const y = resolveYear(m, d1, dFirst[4], refIso);
      const s = toIso(y, m, d1);
      const e = toIso(y, m, d2);
      if (s && e && e >= s) {
        startDate = s;
        endDate = e;
      }
    }
  }

  // 3. Cross-month readable range: "10 Jan - 15 Feb 2027" or "Jan 28 to Feb 2"
  if (!startDate) {
    const cross1 = text.match(
      /\b(\d{1,2})\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:,?\s*(\d{4}))?\s*(?:to|–|—|-)\s*(\d{1,2})\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:,?\s*(\d{4}))?\b/i
    );
    if (cross1) {
      const m1 = MONTH_MAP[cross1[2].toLowerCase()];
      const d1 = Number(cross1[1]);
      const y1 = resolveYear(m1, d1, cross1[3] || cross1[6], refIso);
      const m2 = MONTH_MAP[cross1[5].toLowerCase()];
      const d2 = Number(cross1[4]);
      const y2 = cross1[6] ? Number(cross1[6]) : m2 < m1 ? y1 + 1 : y1;
      const s = toIso(y1, m1, d1);
      const e = toIso(y2, m2, d2);
      if (s && e && e >= s) {
        startDate = s;
        endDate = e;
      }
    }
  }

  if (!startDate) {
    const cross2 = text.match(
      /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:,?\s*(\d{4}))?\s*(?:to|–|—|-)\s*(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:,?\s*(\d{4}))?\b/i
    );
    if (cross2) {
      const m1 = MONTH_MAP[cross2[1].toLowerCase()];
      const d1 = Number(cross2[2]);
      const y1 = resolveYear(m1, d1, cross2[3] || cross2[6], refIso);
      const m2 = MONTH_MAP[cross2[4].toLowerCase()];
      const d2 = Number(cross2[5]);
      const y2 = cross2[6] ? Number(cross2[6]) : m2 < m1 ? y1 + 1 : y1;
      const s = toIso(y1, m1, d1);
      const e = toIso(y2, m2, d2);
      if (s && e && e >= s) {
        startDate = s;
        endDate = e;
      }
    }
  }

  // 4. Duration: "5 days", "4D/3N", "4D3N", "3 nights"
  const dnMatch = text.match(/\b(\d{1,2})\s*d(?:ays?)?\s*\/?\s*\d{1,2}\s*n(?:ights?)?\b/i);
  if (dnMatch) durationDays = Math.min(60, Math.max(1, Number(dnMatch[1])));
  if (!durationDays) {
    const daysMatch = text.match(/\b(\d{1,2})[\s-]*(?:day|days)\b/i);
    if (daysMatch) durationDays = Math.min(60, Math.max(1, Number(daysMatch[1])));
  }
  if (!durationDays) {
    const nightsMatch = text.match(/\b(\d{1,2})[\s-]*(?:night|nights)\b/i);
    if (nightsMatch) durationDays = Math.min(60, Math.max(1, Number(nightsMatch[1]) + 1));
  }
  if (!durationDays && /\bweekend\b/i.test(text)) {
    durationDays = 3;
  }

  // 5. Single explicit start date combined with duration
  if (!startDate) {
    const singleIso = text.match(/\b(\d{4}-\d{2}-\d{2})\b/);
    if (singleIso && isValidIsoDate(singleIso[1])) {
      startDate = singleIso[1];
      if (durationDays > 0) endDate = addDaysIso(startDate, durationDays - 1);
    }
  }
  if (!startDate && durationDays > 0) {
    const singleReadable = text.match(
      /\b(?:from|starting|on)\s+(\d{1,2})\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:,?\s*(\d{4}))?\b/i
    );
    if (singleReadable) {
      const d1 = Number(singleReadable[1]);
      const m1 = MONTH_MAP[singleReadable[2].toLowerCase()];
      const y1 = resolveYear(m1, d1, singleReadable[3], refIso);
      const s = toIso(y1, m1, d1);
      if (s) {
        startDate = s;
        endDate = addDaysIso(startDate, durationDays - 1);
      }
    }
  }

  return { startDate, endDate, durationDays };
}

function parseBudgetCap(text: string): number {
  const candidates: number[] = [];

  // Lakhs: ₹1.2L, 1.5 lakh, 2 lakhs
  for (const m of text.matchAll(/(?:₹|rs\.?|inr|budget(?:\s*(?:of|is|around|:))?)\s*(\d+(?:\.\d+)?)\s*(?:l|lac|lakh|lakhs)\b/gi)) {
    candidates.push(Math.round(Number(m[1]) * 100_000));
  }
  // Thousands: ₹40k, 45k budget, Rs 35k
  for (const m of text.matchAll(/(?:₹|rs\.?|inr)\s*(\d+(?:\.\d+)?)\s*k\b/gi)) {
    candidates.push(Math.round(Number(m[1]) * 1000));
  }
  for (const m of text.matchAll(/\b(\d+(?:\.\d+)?)\s*k\s*(?:budget|cap|total|inr)?\b/gi)) {
    const val = Math.round(Number(m[1]) * 1000);
    if (val >= 1000) candidates.push(val);
  }
  // Plain currency with budget cue
  for (const m of text.matchAll(/budget(?:\s*(?:of|is|around|cap|:))?\s*(?:₹|rs\.?|inr)?\s*([\d,]{4,10})/gi)) {
    const val = Math.round(Number(m[1].replace(/,/g, '')));
    if (val >= 1000) candidates.push(val);
  }
  for (const m of text.matchAll(/(?:₹|rs\.?|inr)\s*([\d,]{4,10})/gi)) {
    const val = Math.round(Number(m[1].replace(/,/g, '')));
    if (val >= 1000) candidates.push(val);
  }

  // Prefer the largest realistic budget number (avoid grabbing a single ₹1,500 meal estimate)
  const valid = candidates.filter((v) => Number.isFinite(v) && v >= 1000 && v <= 50_000_000);
  if (!valid.length) return 0;
  return Math.max(...valid);
}

function parseCostInLine(line: string): number {
  const m = line.match(/(?:₹|rs\.?|inr)\s*([\d,]{1,9})(?:\s*(k))?/i);
  if (!m) return 0;
  const num = Number(m[1].replace(/,/g, ''));
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.round(m[2] ? num * 1000 : num);
}

function parseTravelerHints(text: string): { countHint: number; namesHint: string[] } {
  // Explicit names: "with Aman, Priya, and Rohan" or "travelers: Aman, Priya"
  const nameListMatch = text.match(/\b(?:with|travelers|travellers|group)\s*(?::|\bare\b)?\s*([A-Z][a-z]+(?:\s*(?:,|&|\band\b)\s*[A-Z][a-z]+){1,10})\b/);
  if (nameListMatch) {
    const names = nameListMatch[1]
      .split(/\s*(?:,|&|\band\b)\s*/i)
      .map((s) => s.trim())
      .filter((s) => s.length >= 2 && s.length <= 32 && !STOP_WORDS.has(s.toLowerCase()));
    if (names.length >= 2) {
      const unique: string[] = [];
      for (const n of names) {
        if (!unique.some((u) => u.toLowerCase() === n.toLowerCase())) unique.push(n);
      }
      const namesHint = unique.slice(0, 12);
      return { countHint: namesHint.length, namesHint };
    }
  }

  // Count hints: "for 4 friends", "2 adults", "couple", "solo"
  const countMatch = text.match(/\b(?:for|group\s+of)\s+(\d{1,2})\s*(?:people|persons|friends|adults|travelers|travellers|pax|guests)\b/i)
    || text.match(/\b(\d{1,2})\s*(?:people|persons|friends|adults|travelers|travellers|pax)\b/i);
  if (countMatch) {
    const n = Math.min(12, Math.max(1, Number(countMatch[1])));
    return { countHint: n, namesHint: [] };
  }
  if (/\bcouple\b/i.test(text)) {
    return { countHint: 2, namesHint: [] };
  }
  if (/\bsolo\b/i.test(text)) {
    return { countHint: 1, namesHint: [] };
  }

  return { countHint: 0, namesHint: [] };
}

function cleanPlaceCandidate(raw: string): string {
  return raw
    .replace(/^[\s\-–—→:,;•*]+|[\s\-–—→:,;.!?•*]+$/g, '')
    .replace(/\(\d+\s*d(?:ays?)?\)/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isLikelyPlace(name: string): boolean {
  if (!name || name.length < 2 || name.length > 42) return false;
  if (/^\d+$/.test(name)) return false;
  const words = name.split(/\s+/);
  if (words.length > 4) return false;
  const lower = name.toLowerCase();
  if (STOP_WORDS.has(lower)) return false;
  if (words.every((w) => STOP_WORDS.has(w.toLowerCase()))) return false;
  return /^[A-Z]/.test(name);
}

function parseLocations(text: string, dayHeaders: string[]): string[] {
  const found: string[] = [];
  const pushUnique = (raw: string) => {
    const clean = cleanPlaceCandidate(raw);
    if (!isLikelyPlace(clean)) return;
    if (!found.some((f) => f.toLowerCase() === clean.toLowerCase())) {
      found.push(clean);
    }
  };

  // 1. Arrow-delimited route anywhere (e.g. "Jaipur → Udaipur → Jodhpur" or "Delhi -> Manali -> Kasol")
  const arrowLine = text.match(/([A-Z][a-zA-Z\s]{1,28}(?:\s*(?:→|->|=>)\s*[A-Z][a-zA-Z\s]{1,28})+)/);
  if (arrowLine) {
    for (const part of arrowLine[1].split(/\s*(?:→|->|=>)\s*/)) {
      pushUnique(part);
    }
  }

  // 2. Locations extracted from Day headers (e.g. "Day 1 - Jaipur", "Day 3: Udaipur Lake")
  for (const h of dayHeaders) {
    const trimmed = h.replace(/^(?:arrive\s+(?:in|at)|explore|transfer\s+to|return\s+from|depart)\s+/i, '').trim();
    const headChunk = trimmed.split(/[,&|/–—-]/)[0] || trimmed;
    const capSeq = headChunk.match(/^[A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2}/);
    if (capSeq) pushUnique(capSeq[0]);
  }

  // 3. Natural language prepositions: "in Goa", "to Jaipur and Udaipur", "trip to Manali, Kasol"
  if (!found.length) {
    const prepMatches = text.matchAll(
      /\b(?:trip\s+to|travel(?:ing|ling)?\s+to|visit(?:ing)?|to|in)\s+([A-Z][a-zA-Z]+(?:\s+[A-Z][a-zA-Z]+)?(?:\s*(?:,|&|\band\b|→|->)\s*[A-Z][a-zA-Z]+(?:\s+[A-Z][a-zA-Z]+)?)*)/g
    );
    for (const m of prepMatches) {
      const segs = m[1].split(/\s*(?:,|&|\band\b|→|->)\s*/i);
      for (const s of segs) pushUnique(s);
      if (found.length) break;
    }
  }

  return found.slice(0, 12);
}

function parseVibesAndPace(text: string): { vibes: string[]; pace?: TripPace } {
  const lower = text.toLowerCase();
  const vibes = new Set<string>();

  if (/\b(cafe|cafes|coffee|food|foodie|dining|restaurant|street food|bakery)\b/.test(lower)) vibes.add('cafes');
  if (/\b(sunset|beach|beaches|coast|island|sea|shore|lagoon)\b/.test(lower)) vibes.add('sunset');
  if (/\b(heritage|fort|palace|temple|history|museum|culture|old city|ruins)\b/.test(lower)) vibes.add('heritage');
  if (/\b(nature|scenic|mountain|hill|lake|waterfall|valley|forest|viewpoint)\b/.test(lower)) vibes.add('nature');
  if (/\b(adventure|trek|hike|camping|rafting|paragliding|bike|road\s*trip)\b/.test(lower)) vibes.add('adventure');
  if (/\b(scuba|snorkel|dive|diving|kayak|water\s*sport|surf|surfing)\b/.test(lower)) vibes.add('scuba');
  if (/\b(nightlife|bar|bars|club|party|pub|live music)\b/.test(lower)) vibes.add('nightlife');
  if (/\b(shop|shopping|market|bazaar|souvenir|mall)\b/.test(lower)) vibes.add('shopping');
  if (/\b(wellness|spa|yoga|slow|chill|relax|relaxed|peaceful|calm)\b/.test(lower)) vibes.add('wellness');
  if (/\b(family|kids|kid|child|children|parents)\b/.test(lower)) vibes.add('family');

  let pace: TripPace | undefined;
  if (/\b(relaxed|slow|chill|easy|leisurely|laid[\s-]?back)\b/.test(lower)) pace = 'relaxed';
  else if (/\b(packed|fast|busy|intense|action[\s-]?packed|whirlwind)\b/.test(lower)) pace = 'packed';
  else if (/\b(balanced|moderate)\b/.test(lower)) pace = 'balanced';

  return { vibes: Array.from(vibes), pace };
}

function parseConstraintsAndMustDos(text: string): { mustDos: string; constraints: string } {
  const mustParts: string[] = [];
  const constraintParts: string[] = [];
  const lines = text.split(/\r?\n/);

  for (const line of lines) {
    const clean = line.trim();
    if (!clean) continue;
    const mustMatch = clean.match(/^(?:must[\s-]*(?:do|visit|see|try)s?|highlights?)\s*[:\-]\s*(.+)$/i);
    if (mustMatch) {
      mustParts.push(mustMatch[1].trim());
      continue;
    }
    const conMatch = clean.match(/^(?:constraints?|notes?|diet|rules?|avoid)\s*[:\-]\s*(.+)$/i);
    if (conMatch) {
      constraintParts.push(conMatch[1].trim());
    }
  }

  // Inline constraint keywords
  if (!constraintParts.length) {
    const inlineCons: string[] = [];
    if (/\b(pure\s*veg|veg\s*only|vegetarian(?:\s*only)?)\b/i.test(text)) inlineCons.push('Vegetarian only');
    if (/\bvegan\b/i.test(text)) inlineCons.push('Vegan friendly');
    if (/\bno\s+alcohol\b/i.test(text)) inlineCons.push('No alcohol');
    if (/\bno\s+monday/i.test(text)) inlineCons.push('Check Monday closures');
    if (inlineCons.length) constraintParts.push(inlineCons.join(', '));
  }

  return {
    mustDos: mustParts.join('; ').slice(0, 1200),
    constraints: constraintParts.join('; ').slice(0, 800),
  };
}

function parseSlotAndTime(rawLine: string): { slot: StopSlot; time: string; rest: string } {
  let slot: StopSlot = 'Afternoon';
  let time = 'Flexible';
  let rest = rawLine.trim();

  const slotPrefix = rest.match(/^(morning|afternoon|evening|night|breakfast|lunch|dinner|sunset)\s*[:\-–—]\s*/i);
  if (slotPrefix) {
    const key = slotPrefix[1].toLowerCase();
    if (key === 'morning' || key === 'breakfast') slot = 'Morning';
    else if (key === 'afternoon' || key === 'lunch') slot = 'Afternoon';
    else if (key === 'evening' || key === 'sunset') slot = 'Evening';
    else slot = 'Night';
    rest = rest.slice(slotPrefix[0].length).trim();
  }

  const timeRange = rest.match(
    /^(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\s*(?:to|–|—|-)\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\s*[:\-–—]?\s*/i
  );
  if (timeRange) {
    time = `${timeRange[1].trim()} – ${timeRange[2].trim()}`;
    rest = rest.slice(timeRange[0].length).trim();
    if (!slotPrefix) {
      const hourNum = Number(timeRange[1].match(/\d{1,2}/)?.[0] || 12);
      const isPm = /pm/i.test(timeRange[1]) && hourNum < 12;
      const h24 = isPm ? hourNum + 12 : /am/i.test(timeRange[1]) && hourNum === 12 ? 0 : hourNum;
      slot = h24 < 12 ? 'Morning' : h24 < 17 ? 'Afternoon' : h24 < 20 ? 'Evening' : 'Night';
    }
  } else {
    const singleTime = rest.match(/^(\d{1,2}:\d{2}\s*(?:am|pm)?)\s*[:\-–—]\s*/i);
    if (singleTime) {
      time = singleTime[1].trim();
      rest = rest.slice(singleTime[0].length).trim();
      if (!slotPrefix) {
        const hourNum = Number(time.match(/\d{1,2}/)?.[0] || 12);
        const isPm = /pm/i.test(time) && hourNum < 12;
        const h24 = isPm ? hourNum + 12 : hourNum;
        slot = h24 < 12 ? 'Morning' : h24 < 17 ? 'Afternoon' : h24 < 20 ? 'Evening' : 'Night';
      }
    }
  }

  return { slot, time, rest };
}

function guessBookingType(line: string): BookingType | null {
  if (/\b(flight|indigo|air india|spicejet|akasa|vistara|pnr)\b/i.test(line)) return 'flight';
  if (/\b(train|irctc|vande bharat|rajdhani|shatabdi|express)\b/i.test(line)) return 'train';
  if (/\b(ferry|boat|cruise|catamaran)\b/i.test(line)) return 'ferry';
  if (/\b(hotel|resort|haveli|hostel|villa|airbnb|check[\s-]?in)\b/i.test(line)) return 'stay';
  return null;
}

function parseStructuredDays(
  text: string,
  startDate: string,
  fallbackRegion: string
): { importedDays: ImportedDayDraft[]; dayHeaders: string[]; extractedBookings: BookingItem[] } {
  const lines = text.split(/\r?\n/);
  const dayMap = new Map<number, { title: string; rawLines: string[] }>();
  const dayHeaders: string[] = [];
  let currentDay = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(DAY_HEADER_RE);
    if (match) {
      currentDay = Math.min(60, Math.max(1, Number(match[1])));
      const headerTitle = cleanPlaceCandidate(match[2] || '');
      if (headerTitle) dayHeaders.push(headerTitle);
      if (!dayMap.has(currentDay)) {
        dayMap.set(currentDay, { title: headerTitle, rawLines: [] });
      }
      continue;
    }
    if (currentDay > 0) {
      dayMap.get(currentDay)?.rawLines.push(line);
    }
  }

  const importedDays: ImportedDayDraft[] = [];
  const extractedBookings: BookingItem[] = [];

  const sortedDayNums = Array.from(dayMap.keys()).sort((a, b) => a - b);
  for (const dayNum of sortedDayNums) {
    const entry = dayMap.get(dayNum)!;
    const stops: TripStop[] = [];
    const region = entry.title || fallbackRegion || 'Trip';

    entry.rawLines.forEach((raw, idx) => {
      const stripped = raw.replace(/^(?:[-•*+]|\d+[.)])\s*/, '').trim();
      if (!stripped || stripped.length < 3) return;
      if (/^(?:budget|travelers?|note|constraints?|must[\s-]?do)/i.test(stripped)) return;

      const { slot, time, rest } = parseSlotAndTime(stripped);
      if (!rest) return;
      const est = parseCostInLine(rest);
      const titleText = rest
        .replace(/\(\s*(?:₹|rs\.?|inr)\s*[\d,]+k?\s*\)/gi, '')
        .replace(/[-–—]\s*(?:₹|rs\.?|inr)\s*[\d,]+k?\s*$/gi, '')
        .trim()
        .slice(0, 120);
      if (!titleText) return;

      stops.push({
        id: `d${dayNum}_imp_${idx + 1}`,
        slot,
        time,
        title: titleText,
        desc: entry.title ? `Planned for ${entry.title}.` : 'Imported from your pasted itinerary.',
        highlights: [],
        maps: [{ label: 'Open in Maps', query: `${titleText} ${region}`.trim().slice(0, 140) }],
        est,
        tags: ['cafes'],
      });

      const bType = guessBookingType(titleText);
      const pnrMatch = titleText.match(/\bpnr\s*[:#]?\s*([A-Z0-9]{5,10})\b/i);
      if (bType && (pnrMatch || isValidIsoDate(startDate))) {
        const dayIso = isValidIsoDate(startDate) ? addDaysIso(startDate, dayNum - 1) : '';
        if (dayIso && (bType === 'stay' || pnrMatch)) {
          extractedBookings.push({
            id: makeSafeId('bk'),
            type: bType,
            label: titleText.slice(0, 100),
            destination: fallbackRegion || undefined,
            date: dayIso,
            ...(bType === 'stay' ? { endDate: addDaysIso(dayIso, 1) } : {}),
            ...(pnrMatch ? { pnr: pnrMatch[1].toUpperCase() } : {}),
            cost: est,
            prepaid: true,
          });
        }
      }
    });

    if (stops.length || entry.title) {
      importedDays.push({
        day: dayNum,
        ...(entry.title ? { title: `Day ${dayNum} — ${entry.title}` } : {}),
        stops,
      });
    }
  }

  return { importedDays, dayHeaders, extractedBookings };
}

/**
 * Offline deterministic parser for both short natural-language prompts and full day-by-day text itineraries.
 * Never fabricates missing required dates or budget — surfaces them cleanly in `missingFields`.
 */
export function parseTextOnlyTripOffline(rawText: string, refIso?: string): ParsedTextTripResult {
  const text = String(rawText || '').trim();
  const kind = detectTextItineraryKind(text);
  const { startDate, endDate, durationDays: parsedDuration } = parseDatesAndDuration(text, refIso);

  // First pass to gather Day headers for location & duration hints
  const firstPassDays = parseStructuredDays(text, startDate, '');
  const maxImportedDay = firstPassDays.importedDays.reduce((m, d) => Math.max(m, d.day), 0);
  const durationDays = Math.max(parsedDuration, maxImportedDay);

  const locations = parseLocations(text, firstPassDays.dayHeaders);
  const primaryLocation = locations[0] || '';
  const { importedDays, extractedBookings } = parseStructuredDays(text, startDate, primaryLocation);

  const budgetCap = parseBudgetCap(text);
  const { countHint: travelerCountHint, namesHint: travelerNamesHint } = parseTravelerHints(text);
  const travelers: Traveler[] = [];
  const { vibes, pace } = parseVibesAndPace(text);
  const { mustDos, constraints } = parseConstraintsAndMustDos(text);

  // Infer title from first non-day heading line or locations
  let title = '';
  const firstLine = text.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() || '';
  if (
    firstLine &&
    !DAY_HEADER_RE.test(firstLine) &&
    firstLine.length <= 72 &&
    !/^(?:hi|hello|please|i want|plan|make)\b/i.test(firstLine) &&
    !/[!?]{2,}/.test(firstLine)
  ) {
    title = firstLine.replace(/^#{1,4}\s*/, '').replace(/^\*+|\*+$/g, '').trim().slice(0, 80);
  }
  if (!title && locations.length) {
    title = locations.length > 1 ? `${locations[0]} & ${locations[1]} Trip` : `${locations[0]} Trip`;
    if (durationDays > 0 && locations.length === 1) title = `${durationDays}-Day ${locations[0]} Trip`;
  }

  let finalEndDate = endDate;
  if (!finalEndDate && startDate && durationDays > 0) {
    finalEndDate = addDaysIso(startDate, durationDays - 1);
  }

  const missingFields: string[] = [];
  if (!title) missingFields.push('title');
  if (!locations.length) missingFields.push('locations');
  if (!startDate) missingFields.push('startDate');
  if (!finalEndDate) missingFields.push('endDate');
  if (budgetCap < 1000) missingFields.push('budgetCap');
  if (!travelerCountHint) missingFields.push('travelers');
  if (!vibes.length) missingFields.push('vibes');

  const stopCount = importedDays.reduce((s, d) => s + d.stops.length, 0);
  const summaryParts: string[] = [];
  if (locations.length) summaryParts.push(locations.join(' → '));
  if (durationDays > 0) summaryParts.push(`${durationDays} day${durationDays === 1 ? '' : 's'}`);
  if (stopCount > 0) summaryParts.push(`${stopCount} stop${stopCount === 1 ? '' : 's'} imported`);
  if (budgetCap >= 1000) summaryParts.push(`₹${budgetCap.toLocaleString('en-IN')} budget`);
  if (travelerCountHint) summaryParts.push(`${travelerCountHint} traveler${travelerCountHint === 1 ? '' : 's'} (invite by email)`);

  return {
    kind,
    title,
    startDate,
    endDate: finalEndDate,
    durationDays,
    locations,
    bookings: extractedBookings,
    budgetCap,
    travelers,
    travelerCountHint,
    travelerNamesHint,
    vibes,
    ...(pace ? { pace } : {}),
    mustDos,
    constraints,
    perLegNotes: {},
    importedDays,
    missingFields,
    summary: summaryParts.length
      ? `Detected: ${summaryParts.join(' · ')}.`
      : 'Parsed your text — fill in any missing required fields below.',
    source: 'offline',
  };
}
