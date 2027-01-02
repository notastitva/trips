import {
  DEFAULT_BUDGET_CAP,
  LEG_ACCENT_COLORS,
  MAX_TRIP_DAYS,
  addDaysIso,
  diffDaysIso,
  formatDateRangeLabel,
  formatFullDate,
  formatShortDate,
  getDefaultPaymentBuckets,
  getDefaultSpendCategories,
  isValidIsoDate,
  makeSafeId,
  sanitizeTripDefinition,
  slugifyPrefix,
  todayIsoDate,
  type BookingItem,
  type ExperienceFilter,
  type PhaseChecklist,
  type PhaseChecklistGroup,
  type StayItem,
  type TripDay,
  type TripDefinition,
  type TripLeg,
  type TripMilestone,
  type TripPreferences,
  type TripRule,
  type TripStop,
  type TripWizardDraft,
  type WalletFieldSpec,
} from './tripModel.ts';

export interface InferredPlanSummary {
  startDate: string;
  endDate: string;
  totalDays: number;
  legs: TripLeg[];
  transferWarnings: string[];
  bookedTotal: number;
}

const MARINE_KEYWORDS = /\b(goa|agatti|bangaram|thinnakara|lakshadweep|andaman|havelock|neil|port blair|diu|daman|pondicherry|puducherry|varkala|kovalam|gokarna|maldives|bali|phuket|krabi|koh|island|atoll|beach|lagoon|langkawi|mauritius|seychelles)\b/i;
const CASH_HEAVY_KEYWORDS = /\b(lakshadweep|agatti|bangaram|thinnakara|spiti|ladakh|leh|zanskar|tawang|dzukou|meghalaya|andaman|havelock|neil|kasol|tosh|malana|island|atoll|trek|village|remote|valley)\b/i;

function parseTimeToMinutes(hhmm?: string): number | null {
  if (!hhmm || !/^\d{2}:\d{2}$/.test(hhmm)) return null;
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function guessMarine(name: string): boolean {
  return MARINE_KEYWORDS.test(name);
}

function guessCashHeavy(name: string): boolean {
  return CASH_HEAVY_KEYWORDS.test(name);
}

function cleanLocationName(raw?: string): string {
  return String(raw || '')
    .replace(/\s*\([A-Z]{3}\)\s*/g, '')
    .trim()
    .slice(0, 60);
}

function detectTightTransfers(bookings: BookingItem[]): string[] {
  const warnings: string[] = [];
  const transport = bookings
    .filter((b) => ['flight', 'train', 'bus', 'ferry'].includes(b.type) && isValidIsoDate(b.date))
    .slice()
    .sort((a, b) => a.date.localeCompare(b.date) || (a.startTime || '').localeCompare(b.startTime || ''));

  for (let i = 0; i < transport.length - 1; i++) {
    const cur = transport[i];
    const next = transport[i + 1];
    const curEndDate = cur.endDate || cur.date;
    if (curEndDate !== next.date) continue;
    const endMins = parseTimeToMinutes(cur.endTime);
    const startMins = parseTimeToMinutes(next.startTime);
    if (endMins === null || startMins === null) continue;
    const gap = startMins - endMins;
    if (gap >= 0 && gap < 120) {
      const hrs = Math.floor(gap / 60);
      const mins = gap % 60;
      const gapLabel = hrs > 0 ? `${hrs}h ${mins}m` : `${mins}m`;
      warnings.push(
        `Tight connection (${gapLabel}) between "${cur.label}" and "${next.label}" on ${formatShortDate(next.date)}. Allow extra buffer for bags/delays.`
      );
    }
  }
  return warnings;
}

/**
 * Infers trip date span and ordered destination legs from user bookings & optional manual locations.
 */
export function inferDateRangeAndLegs(
  bookings: BookingItem[],
  manualLocations: string[] = [],
  fallbackStartDate?: string,
  fallbackEndDate?: string,
  forceCashHeavy = false
): InferredPlanSummary {
  const dates: string[] = [];
  let bookedTotal = 0;

  for (const b of bookings) {
    bookedTotal += Math.max(0, Math.round(Number(b.cost) || 0));
    if (isValidIsoDate(b.date)) dates.push(b.date);
    if (isValidIsoDate(b.endDate)) dates.push(b.endDate);
  }
  dates.sort();

  const hasBookingDates = dates.length > 0;
  const startDate =
    (hasBookingDates ? dates[0] : '') ||
    (isValidIsoDate(fallbackStartDate) ? fallbackStartDate : '') ||
    addDaysIso(todayIsoDate(), 14);

  const rawEnd =
    (hasBookingDates ? dates[dates.length - 1] : '') ||
    (isValidIsoDate(fallbackEndDate) && fallbackEndDate >= startDate ? fallbackEndDate : '') ||
    addDaysIso(startDate, Math.max(2, manualLocations.length * 2 - 1));

  const totalDays = Math.max(1, Math.min(MAX_TRIP_DAYS, diffDaysIso(startDate, rawEnd) + 1));
  const endDate = addDaysIso(startDate, totalDays - 1);

  // Extract ordered destination segments from stays first, then arrivals, then manual locations
  const staySegments = bookings
    .filter((b) => b.type === 'stay' && (b.destination || b.label))
    .map((b) => ({
      name: cleanLocationName(b.destination || b.label),
      startDate: isValidIsoDate(b.date) ? b.date : startDate,
      endDate: isValidIsoDate(b.endDate) ? b.endDate : isValidIsoDate(b.date) ? b.date : endDate,
    }))
    .filter((s) => Boolean(s.name))
    .sort((a, b) => a.startDate.localeCompare(b.startDate));

  const legs: TripLeg[] = [];

  if (staySegments.length > 0) {
    // Merge consecutive stays in the same city
    const merged: typeof staySegments = [];
    for (const seg of staySegments) {
      const prev = merged[merged.length - 1];
      if (prev && prev.name.toLowerCase() === seg.name.toLowerCase()) {
        if (seg.endDate > prev.endDate) prev.endDate = seg.endDate;
      } else {
        merged.push({ ...seg });
      }
    }

    let cursorDay = 1;
    for (let i = 0; i < merged.length; i++) {
      const seg = merged[i];
      const remainingLegs = merged.length - 1 - i;
      const maxEndForLeg = Math.max(cursorDay, totalDays - remainingLegs);
      const sd = i === 0 ? 1 : Math.max(cursorDay, Math.min(maxEndForLeg, diffDaysIso(startDate, seg.startDate) + 1));
      const nextSegStart = merged[i + 1]
        ? diffDaysIso(startDate, merged[i + 1].startDate)
        : totalDays;
      const rawEd = diffDaysIso(startDate, seg.endDate) + 1;
      const targetEd =
        i === merged.length - 1
          ? totalDays
          : Math.min(maxEndForLeg, Math.max(sd, Math.min(nextSegStart, rawEd - 1)));
      const safeStart = Math.min(totalDays, sd);
      const safeEnd = Math.max(safeStart, Math.min(totalDays, targetEd));
      cursorDay = safeEnd + 1;
      legs.push({
        id: `leg_${i + 1}`,
        name: seg.name,
        startDay: safeStart,
        endDay: safeEnd,
        startDate: addDaysIso(startDate, safeStart - 1),
        endDate: addDaysIso(startDate, safeEnd - 1),
        accentColor: LEG_ACCENT_COLORS[i % LEG_ACCENT_COLORS.length],
        marine: guessMarine(seg.name),
        cashHeavy: forceCashHeavy || guessCashHeavy(seg.name),
      });
    }
  } else {
    // Derive unique destinations from transport bookings or manual list
    const uniqueNames: string[] = [];
    const transportSorted = bookings
      .filter((b) => ['flight', 'train', 'bus', 'ferry'].includes(b.type))
      .slice()
      .sort((a, b) => (a.date || '').localeCompare(b.date || '') || (a.startTime || '').localeCompare(b.startTime || ''));

    const originHome = transportSorted[0]?.from ? cleanLocationName(transportSorted[0].from).toLowerCase() : '';
    for (const b of transportSorted) {
      const dest = cleanLocationName(b.destination || b.to);
      if (!dest) continue;
      if (originHome && dest.toLowerCase() === originHome && uniqueNames.length > 0) continue;
      if (!uniqueNames.some((n) => n.toLowerCase() === dest.toLowerCase())) {
        uniqueNames.push(dest);
      }
    }
    for (const m of manualLocations) {
      const clean = cleanLocationName(m);
      if (clean && !uniqueNames.some((n) => n.toLowerCase() === clean.toLowerCase())) {
        uniqueNames.push(clean);
      }
    }
    if (!uniqueNames.length) uniqueNames.push('Main Destination');

    const perLeg = Math.floor(totalDays / uniqueNames.length);
    const extra = totalDays % uniqueNames.length;
    let cursor = 1;
    for (let i = 0; i < uniqueNames.length; i++) {
      const span = Math.max(1, perLeg + (i < extra ? 1 : 0));
      const sd = Math.min(totalDays, cursor);
      const ed = i === uniqueNames.length - 1 ? totalDays : Math.min(totalDays, sd + span - 1);
      cursor = ed + 1;
      legs.push({
        id: `leg_${i + 1}`,
        name: uniqueNames[i],
        startDay: sd,
        endDay: Math.max(sd, ed),
        startDate: addDaysIso(startDate, sd - 1),
        endDate: addDaysIso(startDate, Math.max(sd, ed) - 1),
        accentColor: LEG_ACCENT_COLORS[i % LEG_ACCENT_COLORS.length],
        marine: guessMarine(uniqueNames[i]),
        cashHeavy: forceCashHeavy || guessCashHeavy(uniqueNames[i]),
      });
    }
  }

  return {
    startDate,
    endDate,
    totalDays,
    legs,
    transferWarnings: detectTightTransfers(bookings),
    bookedTotal,
  };
}

export function buildWalletFieldsFromBookings(bookings: BookingItem[], stays: StayItem[]): {
  walletFields: WalletFieldSpec[];
  emergencyFields: WalletFieldSpec[];
} {
  const walletFields: WalletFieldSpec[] = [];
  const used = new Set<string>();

  for (const b of bookings) {
    if (b.type === 'stay') continue;
    const key = `bk_${b.id}`.replace(/[^a-zA-Z0-9_]/g, '').slice(0, 38);
    if (used.has(key)) continue;
    used.add(key);
    const route = b.from && b.to ? `${b.from} → ${b.to}` : b.label;
    walletFields.push({
      key,
      label: b.type === 'permit' ? `${b.label} Number` : `${route} PNR / Ref`,
      placeholder: b.pnr || `Enter ${b.type} reference number`,
      bookingId: b.id,
    });
  }

  for (const s of stays) {
    const key = `st_${s.id}`.replace(/[^a-zA-Z0-9_]/g, '').slice(0, 38);
    if (used.has(key)) continue;
    used.add(key);
    walletFields.push({
      key,
      label: `${s.title} — Address / Ref`,
      placeholder: s.address || s.bookingRef || 'Property address & booking reference',
    });
  }

  if (!walletFields.length) {
    walletFields.push({
      key: 'main_pnr',
      label: 'Primary Booking / PNR',
      placeholder: 'Add flight, train, or stay confirmation code',
    });
  }

  const emergencyFields: WalletFieldSpec[] = [
    {
      key: 'local_host',
      label: 'Primary Stay / Host Phone',
      placeholder: '+91 9XXXX XXXXX',
      isPhone: true,
    },
    {
      key: 'transit_desk',
      label: 'Airline / Transfer Coordinator',
      placeholder: 'Local pickup or support desk number',
      isPhone: true,
    },
  ];

  return { walletFields: walletFields.slice(0, 20), emergencyFields };
}

export function generateChecklistForDraft(
  legs: TripLeg[],
  bookings: BookingItem[],
  preferences: TripPreferences,
  totalDays: number
): PhaseChecklist[] {
  const hasFlight = bookings.some((b) => b.type === 'flight');
  const hasTrain = bookings.some((b) => b.type === 'train');
  const hasFerry = bookings.some((b) => b.type === 'ferry');
  const hasPermit = bookings.some((b) => b.type === 'permit');
  const hasCashHeavy = legs.some((l) => l.cashHeavy);
  const vibes = new Set(preferences.vibes || []);
  const multiLeg = legs.length > 1;

  const preBookings: PhaseChecklistGroup['items'] = [];
  if (bookings.length) {
    const seenTypes = new Set<string>();
    for (const b of bookings) {
      if (b.type === 'stay' && !seenTypes.has(`stay_${b.destination || b.label}`)) {
        seenTypes.add(`stay_${b.destination || b.label}`);
        preBookings.push({
          id: `mc_${b.id}`.slice(0, 32),
          checkType: 'master',
          text: `Confirm stay: ${b.label}${b.pnr ? ` (${b.pnr})` : ''}`,
        });
      } else if (b.type !== 'stay') {
        preBookings.push({
          id: `mc_${b.id}`.slice(0, 32),
          checkType: 'master',
          text: `Save ${b.type} ticket: ${b.from && b.to ? `${b.from} → ${b.to}` : b.label}${b.pnr ? ` (${b.pnr})` : ''}`,
        });
      }
    }
  } else {
    preBookings.push(
      { id: 'mc_book_transit', checkType: 'master', text: 'Book outbound & return travel tickets' },
      { id: 'mc_book_stays', checkType: 'master', text: `Confirm stays for ${legs.map((l) => l.name).join(', ')}` }
    );
  }
  if (hasPermit) {
    preBookings.push({
      id: 'mc_permits',
      checkType: 'master',
      text: 'Apply for & print required entry permits (at least 14 days prior)',
    });
  }

  const prePacking: PhaseChecklistGroup['items'] = [
    { id: 'pk_id', checkType: 'packing', text: 'Original government photo ID (Aadhaar / Passport / DL)' },
    { id: 'pk_power', checkType: 'packing', text: 'Phone charger, power bank (cabin bag only) & universal adapter if needed' },
    { id: 'pk_meds', checkType: 'packing', text: 'Basic medicines, ORS sachets & personal first-aid kit' },
    { id: 'pk_copies', checkType: 'packing', text: 'Download offline tickets & maps in this app before departure' },
  ];
  if (hasFlight) {
    prePacking.push({ id: 'pk_bag_wt', checkType: 'packing', text: 'Weigh check-in & cabin bags to stay inside airline limits' });
  }
  if (hasTrain) {
    prePacking.push({ id: 'pk_train_kit', checkType: 'packing', text: 'Train comfort kit: water bottle, light snacks, lock & offline entertainment' });
  }
  if (vibes.has('scuba') || legs.some((l) => l.marine)) {
    prePacking.push(
      { id: 'pk_swim', checkType: 'packing', text: 'Swimwear, quick-dry towel, reef-safe sunscreen & sunglasses' },
      { id: 'pk_drybag', checkType: 'packing', text: 'Waterproof phone pouch & dry bag for beach/boat days' }
    );
  }
  if (hasFerry || vibes.has('scuba')) {
    prePacking.push({ id: 'pk_motion', checkType: 'packing', text: 'Motion-sickness tablets & strapped sandals / water shoes' });
  }
  if (vibes.has('adventure')) {
    prePacking.push({ id: 'pk_trek', checkType: 'packing', text: 'Broken-in trail shoes, layered jacket & refillable water bottle' });
  }
  if (vibes.has('nightlife')) {
    prePacking.push({ id: 'pk_night', checkType: 'packing', text: 'Smart-casual evening outfit & closed shoes (venue dress codes)' });
  }
  if (vibes.has('heritage')) {
    prePacking.push({ id: 'pk_heritage', checkType: 'packing', text: 'Modest comfortable attire & easy slip-off footwear for heritage/temple sites' });
  }
  if (vibes.has('family')) {
    prePacking.push({ id: 'pk_family', checkType: 'packing', text: 'Extra snacks, wet wipes, light layers & backup entertainment for kids' });
  }
  if (hasCashHeavy) {
    prePacking.push({ id: 'pk_cash', checkType: 'packing', text: 'Withdraw sufficient physical ₹ cash before reaching low-ATM areas' });
  }

  const midGroups: PhaseChecklistGroup[] = legs.map((leg, idx) => {
    const items: PhaseChecklistGroup['items'] = [
      {
        id: `mid_${leg.id}_in`,
        checkType: 'day-item',
        day: leg.startDay,
        text: `Check in at ${leg.name} stay & confirm local transport contacts`,
      },
    ];
    if (leg.cashHeavy) {
      items.push({
        id: `mid_${leg.id}_cash`,
        checkType: 'packing',
        text: `Carry enough ₹ cash for ${leg.name} (limited ATMs/UPI)`,
      });
    }
    if (multiLeg && idx < legs.length - 1) {
      items.push({
        id: `mid_${leg.id}_next`,
        checkType: 'day-item',
        day: leg.endDay,
        text: `Confirm next-day transfer timing to ${legs[idx + 1].name}`,
      });
    }
    if (leg.marine) {
      items.push({
        id: `mid_${leg.id}_weather`,
        checkType: 'day-item',
        day: leg.startDay,
        text: `Check sea-swell & sunset timing for ${leg.name}`,
      });
    }
    return {
      id: `mid_${leg.id}`,
      label: `${leg.name} · Days ${leg.startDay}–${leg.endDay}`,
      legId: leg.id,
      items,
    };
  });

  const endItems: PhaseChecklistGroup['items'] = [
    { id: 'end_pack', checkType: 'day-item', day: Math.max(1, totalDays - 1), text: 'Pack bags the night before departure & double-check chargers' },
    { id: 'end_settle', checkType: 'day-item', day: Math.max(1, totalDays - 1), text: 'Review Who Paid What balances & settle pending extras' },
    { id: 'end_checkout', checkType: 'day-item', day: totalDays, text: 'Complete final check-out & keep original IDs + tickets accessible' },
  ];

  return [
    {
      id: 'pre',
      label: 'Pre-Trip',
      subtitle: 'Bookings, permits & packing before takeoff',
      groups: [
        { id: 'pre_bookings', label: 'Bookings & Permits', items: preBookings },
        { id: 'pre_packing', label: 'Pack Before Leaving', items: prePacking },
      ],
    },
    {
      id: 'mid',
      label: 'Mid-Trip',
      subtitle: 'On-the-ground logistics & location handoffs',
      groups: midGroups,
    },
    {
      id: 'end',
      label: 'End of Trip',
      subtitle: 'Wrap-up, check-out & return travel',
      groups: [{ id: 'end_return', label: `Return · Day ${totalDays}`, items: endItems }],
    },
  ];
}

export function generateRulesForDraft(legs: TripLeg[], bookings: BookingItem[], preferences: TripPreferences): {
  rules: TripRule[];
  weatherBackupNote: string;
} {
  const rules: TripRule[] = [];
  if (bookings.some((b) => b.type === 'flight')) {
    rules.push({
      id: 'rule_baggage',
      title: 'Check Baggage Allowance',
      desc: 'Verify airline check-in & cabin weight caps before heading to the airport, especially on regional or multi-PNR hops.',
    });
  }
  rules.push({
    id: 'rule_id',
    title: 'Original Photo ID',
    desc: 'Carry physical government photo ID (Aadhaar / Passport / DL) for hotels, airports, ferries, and restricted venues.',
  });
  if (legs.some((l) => l.cashHeavy)) {
    const names = legs.filter((l) => l.cashHeavy).map((l) => l.name).join(', ');
    rules.push({
      id: 'rule_cash',
      title: 'Carry Local Cash Buffer',
      desc: `ATMs and mobile networks can be unreliable in ${names}. Withdraw ₹ cash in advance before heading in.`,
    });
  }
  if (bookings.some((b) => b.type === 'permit')) {
    rules.push({
      id: 'rule_permit',
      title: 'Printed Entry Permits',
      desc: 'Carry 2 printed copies of your entry permit in addition to the offline PDF saved in this app.',
    });
  }
  if (preferences.constraints.trim()) {
    rules.push({
      id: 'rule_custom',
      title: 'Trip Notes & Constraints',
      desc: preferences.constraints.trim().slice(0, 240),
    });
  }

  const hasMarine = legs.some((l) => l.marine);
  const weatherBackupNote = hasMarine
    ? 'If wind speeds rise or rain hits coastal/ferry days, reconfirm boat departure times the evening before and swap outdoor stops for indoor cafes or local museums.'
    : 'Check the live forecast pill in the header each morning and keep indoor cafe, market, or museum alternatives ready in case of rain or peak heat.';

  return { rules, weatherBackupNote };
}

export function generateMilestonesForDraft(startDate: string, endDate: string, legs: TripLeg[], bookings: BookingItem[]): TripMilestone[] {
  const milestones: TripMilestone[] = [];
  if (bookings.some((b) => b.type === 'permit')) {
    milestones.push({ id: 'ms_permit', date: addDaysIso(startDate, -14), label: 'Apply for required entry permits' });
  }
  milestones.push({ id: 'ms_pack', date: addDaysIso(startDate, -2), label: 'Pack bags & download offline tickets' });
  milestones.push({ id: 'ms_start', date: startDate, label: `Day 1 departure — ${legs[0]?.name || 'Trip start'}` });

  for (let i = 1; i < legs.length; i++) {
    milestones.push({
      id: `ms_leg_${i + 1}`,
      date: legs[i].startDate,
      label: `Day ${legs[i].startDay} transition → ${legs[i].name}`,
      legId: legs[i].id,
    });
  }

  if (endDate !== startDate) {
    milestones.push({ id: 'ms_return', date: endDate, label: 'Return travel & final check-out' });
  }

  return milestones.sort((a, b) => a.date.localeCompare(b.date));
}

function buildStopsForDayOffline(
  dayNum: number,
  _isoDate: string,
  leg: TripLeg,
  dayBookings: BookingItem[],
  dayStays: StayItem[],
  prevLeg: TripLeg | undefined,
  preferences: TripPreferences,
  totalDays: number
): TripStop[] {
  const stops: TripStop[] = [];
  const vibes = preferences.vibes?.length ? preferences.vibes : ['cafes', 'sunset'];
  const primaryVibe = vibes[0] || 'cafes';

  // Add scheduled transport bookings on this exact date
  for (const b of dayBookings) {
    if (b.type === 'stay' || b.type === 'permit') continue;
    const hour = parseTimeToMinutes(b.startTime);
    const slot =
      hour === null
        ? dayNum === 1
          ? 'Morning'
          : 'Afternoon'
        : hour < 12 * 60
          ? 'Morning'
          : hour < 17 * 60
            ? 'Afternoon'
            : hour < 20 * 60
              ? 'Evening'
              : 'Night';
    const timeLabel = b.startTime && b.endTime ? `${b.startTime} – ${b.endTime}` : b.startTime || 'Scheduled';
    stops.push({
      id: `d${dayNum}_bk_${b.id}`.slice(0, 38),
      slot,
      time: timeLabel,
      title: b.from && b.to ? `${b.type.toUpperCase()}: ${b.from} → ${b.to} (${b.provider || b.label})` : b.label,
      desc: [b.pnr ? `Ref/PNR: ${b.pnr}` : '', b.baggageNote || '', b.transferNote || ''].filter(Boolean).join(' · ') || 'Scheduled booking.',
      highlights: [b.provider, b.baggageNote, b.transferNote].filter((h): h is string => Boolean(h)),
      maps: [{ label: 'Open in Maps', query: `${b.to || b.destination || leg.name}` }],
      est: b.cost || 0,
      tags: ['logistics'],
      bookingId: b.id,
      legId: leg.id,
    });
  }

  // Add stay check-in card if arriving
  for (const s of dayStays) {
    stops.push({
      id: `d${dayNum}_st_${s.id}`.slice(0, 38),
      slot: 'Afternoon',
      time: '14:00 Check-in',
      title: `Check in: ${s.title}`,
      desc: s.address || `Drop luggage and freshen up in ${leg.name}.`,
      highlights: [s.bookingRef ? `Ref: ${s.bookingRef}` : 'Keep ID ready for check-in'],
      maps: [{ label: 'Open in Maps', query: s.address || `${s.title} ${leg.name}` }],
      est: 0,
      tags: ['logistics'],
      legId: leg.id,
    });
  }

  // Fill with calm editable skeleton stops matching the user's vibes & must-dos
  const isFirst = dayNum === 1;
  const isLast = dayNum === totalDays;
  const isTransition = Boolean(prevLeg && prevLeg.id !== leg.id);
  const mustDoList = String(preferences.mustDos || '')
    .split(/[\n,;]+/)
    .map((m) => m.trim())
    .filter(Boolean);

  const targetMustDoDay = totalDays > 1 ? 2 : 1;
  if (mustDoList.length && dayNum === targetMustDoDay) {
    const firstMustDo = mustDoList[0];
    const isMorning = /sunrise|morning|breakfast|early/i.test(firstMustDo);
    stops.push({
      id: `d${dayNum}_must_1`,
      slot: isMorning ? 'Morning' : 'Afternoon',
      time: isMorning ? '06:30 – 09:00' : '11:00 – 13:30',
      title: firstMustDo,
      desc: `Must-do spot added from your trip preferences in ${leg.name}.`,
      highlights: ['Must-do highlight', leg.name],
      maps: [{ label: 'Open in Maps', query: `${firstMustDo} ${leg.name}` }],
      est: 0,
      tags: [primaryVibe],
      legId: leg.id,
    });
  }

  if (stops.length < 2 && !isLast) {
    stops.push({
      id: `d${dayNum}_s1`,
      slot: isFirst || isTransition ? 'Afternoon' : 'Morning',
      time: isFirst || isTransition ? '13:00 – 15:30' : '09:30 – 12:30',
      title: isFirst ? `First meal & explore ${leg.name}` : `Explore ${leg.name} highlights`,
      desc: `Relaxed exploration block in ${leg.name}. Tap to add notes, spend, or reorder.`,
      highlights: [`Location: ${leg.name}`, `Pace: ${preferences.pace}`],
      maps: [{ label: 'Open in Maps', query: `${leg.name} best cafes sightseeing` }],
      est: 0,
      tags: [primaryVibe],
      legId: leg.id,
    });
  }

  if (stops.length < 3 && !isLast) {
    stops.push({
      id: `d${dayNum}_s2`,
      slot: 'Evening',
      time: '17:00 – 19:00',
      title: leg.marine ? `Sunset & shoreline stroll in ${leg.name}` : `Golden-hour walk & local food in ${leg.name}`,
      desc: `Unwind in the evening and log any food or activity expenses as you go.`,
      highlights: ['Golden hour', 'Local cuisine'],
      maps: [{ label: 'Open in Maps', query: `${leg.name} sunset point` }],
      est: 0,
      tags: [vibes[1] || 'cafes'],
      legId: leg.id,
    });
  }

  if (isLast && !stops.length) {
    stops.push({
      id: `d${dayNum}_s1`,
      slot: 'Morning',
      time: '09:00 – 12:00',
      title: `Final morning & departure from ${leg.name}`,
      desc: `Check out, grab one last coffee or souvenir, and settle any group expenses.`,
      highlights: ['Check-out', 'Final luggage check'],
      maps: [{ label: 'Open in Maps', query: leg.name }],
      est: 0,
      tags: ['logistics'],
      legId: leg.id,
    });
  }

  return stops.sort((a, b) => {
    const order = { Morning: 0, Afternoon: 1, Evening: 2, Night: 3 };
    return order[a.slot] - order[b.slot];
  });
}

/**
 * Builds a complete, ready-to-use TripDefinition entirely offline (zero API keys needed).
 */
export function buildOfflineTripDefinition(draft: TripWizardDraft, tripIdOverride?: string): TripDefinition {
  const inferred = inferDateRangeAndLegs(
    draft.bookings,
    draft.manualLocations,
    draft.startDate,
    draft.endDate,
    draft.hasCashHeavyLeg
  );
  const { startDate, endDate, totalDays, legs } = inferred;

  const stayBookings = draft.bookings.filter((b) => b.type === 'stay');
  const stays: StayItem[] = stayBookings.map((b, i) => {
    const checkIn = isValidIsoDate(b.date) ? b.date : startDate;
    const checkOut = isValidIsoDate(b.endDate) && b.endDate > checkIn ? b.endDate : addDaysIso(checkIn, 1);
    const matchingLeg =
      legs.find((l) => l.name.toLowerCase() === cleanLocationName(b.destination || b.label).toLowerCase()) ||
      legs.find((l) => checkIn >= l.startDate && checkIn <= l.endDate) ||
      legs[0];
    return {
      id: `stay_${b.id || i + 1}`.slice(0, 38),
      legId: matchingLeg.id,
      title: b.label || b.provider || `${matchingLeg.name} Stay`,
      scope: `${formatShortDate(checkIn)} – ${formatShortDate(checkOut)}`,
      checkIn,
      checkOut,
      ...(b.address ? { address: b.address } : {}),
      ...(b.pnr ? { bookingRef: b.pnr } : {}),
      est: Math.max(0, Math.round(b.cost || 0)),
      prepaid: b.prepaid !== false,
      ...(b.paidBy ? { paidBy: b.paidBy } : {}),
    };
  });

  const nonStayBookings = draft.bookings
    .filter((b) => b.type !== 'stay')
    .map((b) => {
      const day = isValidIsoDate(b.date)
        ? Math.max(1, Math.min(totalDays, diffDaysIso(startDate, b.date) + 1))
        : 1;
      const leg = legs.find((l) => day >= l.startDay && day <= l.endDay) || legs[0];
      return { ...b, day, legId: leg.id };
    });

  const days: TripDay[] = [];
  for (let d = 1; d <= totalDays; d++) {
    const iso = addDaysIso(startDate, d - 1);
    const leg = legs.find((l) => d >= l.startDay && d <= l.endDay) || legs[legs.length - 1];
    const prevLeg = d > 1 ? legs.find((l) => d - 1 >= l.startDay && d - 1 <= l.endDay) : undefined;
    const isTransitDay = d === 1 || d === totalDays || Boolean(prevLeg && prevLeg.id !== leg.id);
    const dayBookings = nonStayBookings.filter((b) => b.date === iso);
    const dayStays = stays.filter((s) => s.checkIn === iso);
    const baseStops = buildStopsForDayOffline(d, iso, leg, dayBookings, dayStays, prevLeg, draft.preferences, totalDays);
    const importedDay = draft.importedDays?.find((imp) => imp.day === d);
    let stops = baseStops;
    let dayTitle = `Day ${d} — ${formatShortDate(iso)} · ${leg.name}`;
    let checklist = isTransitDay
      ? [
          { id: `d${d}_c1`, text: d === totalDays ? 'Double-check luggage & room before check-out' : `Confirm transfer & ID for ${leg.name}` },
        ]
      : [];

    if (importedDay) {
      if (importedDay.title && importedDay.title.trim()) {
        dayTitle = importedDay.title.trim().slice(0, 140);
      }
      if (Array.isArray(importedDay.stops) && importedDay.stops.length > 0) {
        const fixedBookingStops = baseStops.filter((s) => Boolean(s.bookingId) || s.id.includes('_st_'));
        const importedStops = importedDay.stops.map((st, idx) => ({
          ...st,
          id: st.id || `d${d}_imp_${idx + 1}`,
          legId: st.legId || leg.id,
        }));
        const order = { Morning: 0, Afternoon: 1, Evening: 2, Night: 3 };
        stops = [...fixedBookingStops, ...importedStops].sort((a, b) => order[a.slot] - order[b.slot]);
      }
      if (Array.isArray(importedDay.checklist) && importedDay.checklist.length > 0) {
        checklist = importedDay.checklist
          .filter(Boolean)
          .slice(0, 6)
          .map((text, idx) => ({ id: `d${d}_ic${idx + 1}`, text: text.slice(0, 160) }));
      }
    }

    days.push({
      day: d,
      date: iso,
      shortDate: formatShortDate(iso),
      fullDate: formatFullDate(iso),
      legId: leg.id,
      region: isTransitDay && prevLeg && prevLeg.id !== leg.id ? `${prevLeg.name} → ${leg.name}` : leg.name,
      title: dayTitle,
      isTransitDay,
      stops,
      checklist,
    });
  }

  const tripTitle = draft.title.trim() || legs.map((l) => l.name).join(' & ');
  const id = tripIdOverride || makeSafeId(slugifyPrefix(tripTitle).toLowerCase());
  const { walletFields, emergencyFields } = buildWalletFieldsFromBookings(draft.bookings, stays);
  const phaseChecklists = generateChecklistForDraft(legs, draft.bookings, draft.preferences, totalDays);
  const { rules, weatherBackupNote } = generateRulesForDraft(legs, draft.bookings, draft.preferences);
  const milestones = generateMilestonesForDraft(startDate, endDate, legs, draft.bookings);

  const selectedVibeSet = new Set(draft.preferences.vibes || []);
  const experienceFilters: ExperienceFilter[] = [
    { id: 'all', label: 'All Stops' },
    { id: 'cafes', label: 'Cafes & Food' },
    { id: 'sunset', label: 'Sunset & Views' },
    ...(selectedVibeSet.has('heritage') ? [{ id: 'heritage', label: 'Heritage' }] : []),
    ...(selectedVibeSet.has('adventure') ? [{ id: 'adventure', label: 'Adventure' }] : []),
    ...(selectedVibeSet.has('scuba') ? [{ id: 'scuba', label: 'Water Sports' }] : []),
    ...(selectedVibeSet.has('nightlife') ? [{ id: 'nightlife', label: 'Nightlife' }] : []),
    ...(selectedVibeSet.has('shopping') ? [{ id: 'shopping', label: 'Shopping' }] : []),
  ].slice(0, 7);

  const hasCashHeavy = draft.hasCashHeavyLeg || legs.some((l) => l.cashHeavy);
  const now = Date.now();
  const dateLabel = formatDateRangeLabel(startDate, endDate, totalDays);

  const def: TripDefinition = {
    id,
    schemaVersion: 3,
    title: tripTitle,
    shortTitle: tripTitle.slice(0, 42),
    dateLabel,
    startDate,
    endDate,
    totalDays,
    defaultBudgetCap: Math.max(1000, Math.round(draft.budgetCap || Math.max(DEFAULT_BUDGET_CAP, inferred.bookedTotal + totalDays * 4000))),
    defaultCashBuffer: draft.cashBuffer || (hasCashHeavy ? '4000' : '2000'),
    travelers: draft.travelers,
    legs,
    bookings: draft.bookings,
    stays,
    days,
    phaseChecklists,
    rules,
    weatherBackupNote,
    milestones,
    experienceFilters,
    paymentBuckets: getDefaultPaymentBuckets(hasCashHeavy),
    spendCategories: getDefaultSpendCategories(),
    walletFields,
    emergencyFields,
    preferences: draft.preferences,
    calendarName: `${tripTitle} (${dateLabel})`,
    calendarProdId: '-//Trip Pocket Guide//Planner//EN',
    calendarUidPrefix: `${id}-`,
    createdAt: now,
    updatedAt: now,
  };

  return sanitizeTripDefinition(def) as TripDefinition;
}

/**
 * Non-destructively adapts an existing TripDefinition when bookings, dates, or locations change.
 * Preserves existing day stops (by matching ISO date first, then day index), rules, and user prefs.
 */
export function adaptTripToUpdatedBookings(
  existing: TripDefinition,
  updatedBookings: BookingItem[],
  updatedPrefs?: TripPreferences,
  updatedMeta?: {
    title?: string;
    startDate?: string;
    endDate?: string;
    manualLocations?: string[];
    budgetCap?: number;
    cashBuffer?: string;
    hasCashHeavyLeg?: boolean;
    travelers?: TripDefinition['travelers'];
  }
): TripDefinition {
  const prefs = updatedPrefs || existing.preferences;
  const effectiveLocations =
    Array.isArray(updatedMeta?.manualLocations) && updatedMeta.manualLocations.length > 0
      ? updatedMeta.manualLocations
      : existing.legs.map((l) => l.name);
  const inferred = inferDateRangeAndLegs(
    updatedBookings,
    effectiveLocations,
    updatedMeta?.startDate,
    updatedMeta?.endDate,
    updatedMeta?.hasCashHeavyLeg ?? existing.legs.some((l) => l.cashHeavy)
  );

  // Build fresh baseline for updated dates/bookings/stays
  const freshDraft: TripWizardDraft = {
    step: 5,
    title: updatedMeta?.title || existing.title,
    startDate: inferred.startDate,
    endDate: inferred.endDate,
    manualLocations: effectiveLocations,
    bookings: updatedBookings,
    budgetCap: updatedMeta?.budgetCap ?? existing.defaultBudgetCap,
    cashBuffer: updatedMeta?.cashBuffer ?? existing.defaultCashBuffer,
    hasCashHeavyLeg: updatedMeta?.hasCashHeavyLeg ?? existing.legs.some((l) => l.cashHeavy),
    travelers: updatedMeta?.travelers || existing.travelers,
    preferences: prefs,
    uploadedDocIds: [],
    updatedAt: Date.now(),
  };

  const fresh = buildOfflineTripDefinition(freshDraft, existing.id);

  // Carry over existing coordinates when leg names match
  for (const newLeg of fresh.legs) {
    const oldLeg = existing.legs.find((ol) => ol.name.toLowerCase() === newLeg.name.toLowerCase());
    if (oldLeg) {
      if (oldLeg.lat !== undefined) newLeg.lat = oldLeg.lat;
      if (oldLeg.lon !== undefined) newLeg.lon = oldLeg.lon;
      if (oldLeg.marine) newLeg.marine = true;
    }
  }

  // Carry over existing non-booking stops for matching dates so user planning isn't lost!
  for (const newDay of fresh.days) {
    const oldDay = existing.days.find((od) => od.date === newDay.date);
    if (!oldDay) continue;
    const oldPlanStops = oldDay.stops.filter((s) => !s.bookingId && !s.id.includes('_st_'));
    if (oldPlanStops.length) {
      const freshBookingStops = newDay.stops.filter((s) => Boolean(s.bookingId) || s.id.includes('_st_'));
      newDay.stops = [...freshBookingStops, ...oldPlanStops].sort((a, b) => {
        const order = { Morning: 0, Afternoon: 1, Evening: 2, Night: 3 };
        return order[a.slot] - order[b.slot];
      });
    }
    if (oldDay.checklist.length) {
      newDay.checklist = oldDay.checklist;
    }
  }

  return sanitizeTripDefinition({
    ...fresh,
    createdAt: existing.createdAt,
    updatedAt: Date.now(),
  }) as TripDefinition;
}

export interface AdaptTripDiff {
  hasChanges: boolean;
  titleChanged: boolean;
  dateRangeChanged: boolean;
  dayDelta: number;
  addedBookings: BookingItem[];
  removedBookings: BookingItem[];
  updatedBookings: Array<{ before: BookingItem; after: BookingItem }>;
  budgetDelta: number;
  cashBufferChanged: boolean;
  prefsChanged: boolean;
  preservedStopsCount: number;
  droppedDaysCount: number;
  droppedStopsCount: number;
  addedLegNames: string[];
  removedLegNames: string[];
  travelerDelta: number;
}

function bookingSignature(b: BookingItem): string {
  return JSON.stringify([
    b.type,
    b.label,
    b.from || '',
    b.to || '',
    b.destination || '',
    b.date,
    b.endDate || '',
    b.startTime || '',
    b.endTime || '',
    b.pnr || '',
    b.cost || 0,
    Boolean(b.prepaid),
  ]);
}

/**
 * Pure diff helper comparing an existing TripDefinition with an adapted preview
 * so the Edit/Adapt Trip screen can show transparent before/after impact.
 */
export function computeAdaptDiff(existing: TripDefinition, preview: TripDefinition): AdaptTripDiff {
  const titleChanged = existing.title.trim() !== preview.title.trim();
  const dateRangeChanged = existing.startDate !== preview.startDate || existing.endDate !== preview.endDate;
  const dayDelta = preview.totalDays - existing.totalDays;
  const budgetDelta = preview.defaultBudgetCap - existing.defaultBudgetCap;
  const cashBufferChanged = String(existing.defaultCashBuffer || '') !== String(preview.defaultCashBuffer || '');
  const travelerDelta = preview.travelers.length - existing.travelers.length;

  const oldBookingsMap = new Map(existing.bookings.map((b) => [b.id, b]));
  const newBookingsMap = new Map(preview.bookings.map((b) => [b.id, b]));
  const addedBookings: BookingItem[] = [];
  const removedBookings: BookingItem[] = [];
  const updatedBookings: Array<{ before: BookingItem; after: BookingItem }> = [];

  for (const nb of preview.bookings) {
    const ob = oldBookingsMap.get(nb.id);
    if (!ob) addedBookings.push(nb);
    else if (bookingSignature(ob) !== bookingSignature(nb)) updatedBookings.push({ before: ob, after: nb });
  }
  for (const ob of existing.bookings) {
    if (!newBookingsMap.has(ob.id)) removedBookings.push(ob);
  }

  const oldLegSet = new Set(existing.legs.map((l) => l.name.toLowerCase()));
  const newLegSet = new Set(preview.legs.map((l) => l.name.toLowerCase()));
  const addedLegNames = preview.legs.filter((l) => !oldLegSet.has(l.name.toLowerCase())).map((l) => l.name);
  const removedLegNames = existing.legs.filter((l) => !newLegSet.has(l.name.toLowerCase())).map((l) => l.name);

  const newDayDates = new Set(preview.days.map((d) => d.date));
  let preservedStopsCount = 0;
  let droppedDaysCount = 0;
  let droppedStopsCount = 0;
  for (const oldDay of existing.days) {
    const oldPlanStops = oldDay.stops.filter((s) => !s.bookingId && !s.id.includes('_st_'));
    if (newDayDates.has(oldDay.date)) {
      preservedStopsCount += oldPlanStops.length;
    } else {
      droppedDaysCount += 1;
      droppedStopsCount += oldPlanStops.length;
    }
  }

  const oldVibes = [...(existing.preferences?.vibes || [])].sort().join(',');
  const newVibes = [...(preview.preferences?.vibes || [])].sort().join(',');
  const prefsChanged =
    oldVibes !== newVibes ||
    existing.preferences?.pace !== preview.preferences?.pace ||
    (existing.preferences?.mustDos || '').trim() !== (preview.preferences?.mustDos || '').trim() ||
    (existing.preferences?.constraints || '').trim() !== (preview.preferences?.constraints || '').trim() ||
    JSON.stringify(existing.preferences?.perLegNotes || {}) !== JSON.stringify(preview.preferences?.perLegNotes || {}) ||
    existing.legs.some((l) => l.cashHeavy) !== preview.legs.some((l) => l.cashHeavy);

  const hasChanges = Boolean(
    titleChanged ||
      dateRangeChanged ||
      addedBookings.length ||
      removedBookings.length ||
      updatedBookings.length ||
      budgetDelta !== 0 ||
      cashBufferChanged ||
      prefsChanged ||
      addedLegNames.length ||
      removedLegNames.length ||
      travelerDelta !== 0
  );

  return {
    hasChanges,
    titleChanged,
    dateRangeChanged,
    dayDelta,
    addedBookings,
    removedBookings,
    updatedBookings,
    budgetDelta,
    cashBufferChanged,
    prefsChanged,
    preservedStopsCount,
    droppedDaysCount,
    droppedStopsCount,
    addedLegNames,
    removedLegNames,
    travelerDelta,
  };
}

