import {
  MAX_TRAVELERS,
  MAX_TRIP_DAYS,
  diffDaysIso,
  isValidIsoDate,
  type BookingItem,
  type BookingType,
  type TripDefinition,
  type TripWizardDraft,
} from './tripModel.ts';
import { MAX_GROUP_MEMBERS, normalizeInviteEmail } from './invites.ts';
import type { InferredPlanSummary } from './tripPlannerEngine.ts';

export type WizardStep = 1 | 2 | 3 | 4 | 5;

export interface WizardAuthUser {
  uid: string;
  displayName: string;
  email?: string;
  photoURL?: string;
  isGoogleVerified?: boolean;
}

export interface StepValidationResult {
  valid: boolean;
  blockers: string[];
  fieldErrors: Record<string, string>;
}

export interface BookingDraftInput {
  type: BookingType;
  label: string;
  from?: string;
  to?: string;
  destination?: string;
  date: string;
  endDate?: string;
  startTime?: string;
  endTime?: string;
  cost: number | string;
}

export const TEXT_ITINERARY_MIN_CHARS = 15;
export const TEXT_ITINERARY_MAX_CHARS = 12_000;

const TRANSIT_BOOKING_TYPES = new Set<BookingType>(['flight', 'train', 'bus', 'ferry']);
const HHMM_RE = /^\d{2}:\d{2}$/;

function timeToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/**
 * Step 1 gate: requires a verified Google Sign-In account (for both new trips and Adapt Bookings).
 */
export function validateStep1Auth(user: WizardAuthUser | null | undefined): StepValidationResult {
  if (!user || !user.uid) {
    return {
      valid: false,
      blockers: ['Sign in with Google to start planning or adapting a trip.'],
      fieldErrors: { auth: 'Google Sign-In is required before proceeding.' },
    };
  }
  if (user.isGoogleVerified === false) {
    return {
      valid: false,
      blockers: ['Use a verified Google account to continue.'],
      fieldErrors: { auth: 'Only verified Google Sign-In accounts can plan and sync trips.' },
    };
  }
  return { valid: true, blockers: [], fieldErrors: {} };
}

/**
 * Validates pasted plain text before invoking AI or the offline deterministic parser.
 */
export function validateTextInput(text: string): StepValidationResult {
  const trimmed = String(text || '').trim();
  if (!trimmed) {
    return {
      valid: false,
      blockers: ['Paste a trip prompt or day-by-day itinerary first.'],
      fieldErrors: { sourceText: 'Paste a trip description or itinerary text to build your plan.' },
    };
  }
  if (trimmed.length < TEXT_ITINERARY_MIN_CHARS) {
    return {
      valid: false,
      blockers: [`Enter at least ${TEXT_ITINERARY_MIN_CHARS} characters describing your trip.`],
      fieldErrors: {
        sourceText: `Add a bit more detail (at least ${TEXT_ITINERARY_MIN_CHARS} characters — e.g., destination, days, or itinerary stops).`,
      },
    };
  }
  if (trimmed.length > TEXT_ITINERARY_MAX_CHARS) {
    return {
      valid: false,
      blockers: [`Text is too long (max ${TEXT_ITINERARY_MAX_CHARS.toLocaleString('en-IN')} characters).`],
      fieldErrors: {
        sourceText: `Keep pasted text under ${TEXT_ITINERARY_MAX_CHARS.toLocaleString('en-IN')} characters.`,
      },
    };
  }
  return { valid: true, blockers: [], fieldErrors: {} };
}

/**
 * Validates a single manual/edited booking entry before adding it to the draft.
 */
export function validateBookingDraft(input: BookingDraftInput): StepValidationResult {
  const fieldErrors: Record<string, string> = {};
  const blockers: string[] = [];

  const label = String(input.label || '').trim();
  const from = String(input.from || '').trim();
  const to = String(input.to || '').trim();
  const destination = String(input.destination || to || '').trim();
  const date = String(input.date || '').trim();
  const endDate = String(input.endDate || '').trim();
  const startTime = String(input.startTime || '').trim();
  const endTime = String(input.endTime || '').trim();
  const costNum = input.cost === '' || input.cost === null || input.cost === undefined ? 0 : Number(input.cost);

  if (input.type === 'stay') {
    if (!label) {
      fieldErrors['wb-label'] = 'Enter the hotel or property name.';
      blockers.push('Stay name is required.');
    }
    if (!destination) {
      fieldErrors['wb-to'] = 'Enter the city or area for this stay.';
      blockers.push('Stay city/location is required.');
    }
  } else if (TRANSIT_BOOKING_TYPES.has(input.type)) {
    if (!from && !to && !label) {
      fieldErrors['wb-label'] = 'Enter a booking name or From/To cities.';
      blockers.push('Transit route or name is required.');
    } else if (!to && !label) {
      fieldErrors['wb-to'] = 'Enter the arrival city or destination.';
      blockers.push('Destination is required.');
    }
  } else if (!label && !to) {
    fieldErrors['wb-label'] = 'Enter a booking name or place.';
    blockers.push('Booking name is required.');
  }

  if (!isValidIsoDate(date)) {
    fieldErrors['wb-date'] = 'Choose a valid date.';
    blockers.push('Booking date is required.');
  }

  if (endDate) {
    if (!isValidIsoDate(endDate)) {
      fieldErrors['wb-end-date'] = 'Choose a valid end/check-out date.';
      blockers.push('End date is invalid.');
    } else if (isValidIsoDate(date)) {
      if (input.type === 'stay' && endDate <= date) {
        fieldErrors['wb-end-date'] = 'Check-out must be after check-in.';
        blockers.push('Check-out date must be after check-in.');
      } else if (input.type !== 'stay' && endDate < date) {
        fieldErrors['wb-end-date'] = 'End date cannot be before start date.';
        blockers.push('Booking end date cannot be before start date.');
      }
    }
  }

  if (startTime && !HHMM_RE.test(startTime)) {
    fieldErrors['wb-start-time'] = 'Use HH:MM format.';
    blockers.push('Start time is invalid.');
  }
  if (endTime && !HHMM_RE.test(endTime)) {
    fieldErrors['wb-end-time'] = 'Use HH:MM format.';
    blockers.push('End time is invalid.');
  }
  if (
    startTime &&
    endTime &&
    HHMM_RE.test(startTime) &&
    HHMM_RE.test(endTime) &&
    (!endDate || endDate === date) &&
    timeToMinutes(endTime) < timeToMinutes(startTime)
  ) {
    fieldErrors['wb-end-time'] = 'End time cannot be earlier than start time.';
    blockers.push('End time is before start time on the same day.');
  }

  if (!Number.isFinite(costNum) || costNum < 0) {
    fieldErrors['wb-cost'] = 'Cost cannot be negative.';
    blockers.push('Booking cost must be 0 or more.');
  }

  return { valid: blockers.length === 0, blockers, fieldErrors };
}

/**
 * Step 2 gate:
 * Users must provide EITHER at least 1 valid booking OR a Trip Name + valid Start & Return Dates.
 * Any missing/invalid dates, reversed range, >60 days, or invalid booking always blocks advancing.
 * If text-only parsing flagged unresolved missing fields, they are also surfaced as blockers.
 */
export function validateStep2Bookings(
  draft: TripWizardDraft,
  _inferred?: InferredPlanSummary
): StepValidationResult {
  const fieldErrors: Record<string, string> = {};
  const blockers: string[] = [];

  const hasValidBooking = draft.bookings.some((b) => isValidIsoDate(b.date) && Boolean(b.label || b.to || b.destination));
  const titleTrimmed = String(draft.title || '').trim();
  const hasValidTitle = titleTrimmed.length >= 2 && titleTrimmed.length <= 100;
  const hasValidStart = isValidIsoDate(draft.startDate);
  const hasValidEnd = isValidIsoDate(draft.endDate);
  const hasValidDateOrder = hasValidStart && hasValidEnd && draft.endDate >= draft.startDate;
  const hasValidDates = hasValidDateOrder && diffDaysIso(draft.startDate, draft.endDate) + 1 <= MAX_TRIP_DAYS;

  if (draft.bookings.length > 0) {
    const badBooking = draft.bookings.find((b) => !isValidIsoDate(b.date) || (b.endDate && (!isValidIsoDate(b.endDate) || b.endDate < b.date)) || b.cost < 0);
    if (badBooking) {
      fieldErrors['bookings'] = `Fix date or cost on booking "${badBooking.label}".`;
      blockers.push(`Fix booking details for "${badBooking.label}".`);
    }
  }

  // Primary rule from user requirement: EITHER >=1 valid booking OR (Trip Name + valid Start/Return Dates)
  if (!hasValidBooking) {
    if (!hasValidTitle) {
      fieldErrors['wiz-trip-title'] = titleTrimmed
        ? 'Trip name must be at least 2 characters.'
        : 'Enter a trip name (or add a booking above).';
      blockers.push('Trip name');
    }
    if (!hasValidStart) {
      fieldErrors['wiz-start-date'] = 'Select a valid start date.';
      blockers.push('Start date');
    }
    if (!hasValidEnd) {
      fieldErrors['wiz-end-date'] = 'Select a valid return date.';
      blockers.push('Return date');
    } else if (hasValidStart && draft.endDate < draft.startDate) {
      fieldErrors['wiz-end-date'] = 'Return date cannot be before start date.';
      blockers.push('Valid return date');
    } else if (hasValidDateOrder && diffDaysIso(draft.startDate, draft.endDate) + 1 > MAX_TRIP_DAYS) {
      fieldErrors['wiz-end-date'] = `Trip cannot exceed ${MAX_TRIP_DAYS} days.`;
      blockers.push(`Trip length ≤ ${MAX_TRIP_DAYS} days`);
    }
  } else {
    // Even with bookings, reject visibly broken manual date inputs if the user entered them
    if (draft.startDate && !hasValidStart) {
      fieldErrors['wiz-start-date'] = 'Enter a valid start date.';
      blockers.push('Valid start date');
    }
    if (draft.endDate && !hasValidEnd) {
      fieldErrors['wiz-end-date'] = 'Enter a valid return date.';
      blockers.push('Valid return date');
    } else if (hasValidStart && hasValidEnd && draft.endDate < draft.startDate) {
      fieldErrors['wiz-end-date'] = 'Return date cannot be before start date.';
      blockers.push('Valid return date');
    } else if (hasValidDateOrder && diffDaysIso(draft.startDate, draft.endDate) + 1 > MAX_TRIP_DAYS) {
      fieldErrors['wiz-end-date'] = `Trip cannot exceed ${MAX_TRIP_DAYS} days.`;
      blockers.push(`Trip length ≤ ${MAX_TRIP_DAYS} days`);
    }
  }

  // Flag missing dates/destinations specifically noted by text-only parser if still empty
  if (draft.inputMode === 'text' && Array.isArray(draft.textMissingFields)) {
    const missing = new Set(draft.textMissingFields);
    if (missing.has('locations') && !draft.manualLocations.length && !hasValidBooking) {
      fieldErrors['wiz-dest-input'] = 'Add at least one destination from your text.';
      blockers.push('Destination');
    }
    if (missing.has('startDate') && !hasValidStart) {
      fieldErrors['wiz-start-date'] = 'Confirm a start date (not found in pasted text).';
      if (!blockers.includes('Start date')) blockers.push('Start date');
    }
    if (missing.has('endDate') && !hasValidEnd) {
      fieldErrors['wiz-end-date'] = 'Confirm a return date (not found in pasted text).';
      if (!blockers.includes('Return date')) blockers.push('Return date');
    }
  }

  // Ensure valid trip title if user cleared it after adding bookings? Keep title optional if valid booking exists (auto-derived from booking route).
  void hasValidDates;
  return { valid: blockers.length === 0, blockers, fieldErrors };
}

/**
 * Step 3 gate: Budget Cap >= ₹1,000 AND >= already-booked total (hard stop), non-negative cash buffer,
 * and 1..20 travelers with non-empty unique names (case-insensitive).
 */
export function validateStep3BudgetGroup(
  draft: TripWizardDraft,
  inferred: InferredPlanSummary
): StepValidationResult {
  const fieldErrors: Record<string, string> = {};
  const blockers: string[] = [];

  const cap = Number(draft.budgetCap);
  if (!Number.isFinite(cap) || cap < 1000) {
    fieldErrors['wiz-budget-cap'] = 'Enter a budget cap of at least ₹1,000.';
    blockers.push('Budget cap ≥ ₹1,000');
  } else if (inferred.bookedTotal > 0 && cap < inferred.bookedTotal) {
    fieldErrors['wiz-budget-cap'] = `Budget cap (₹${Math.round(cap).toLocaleString('en-IN')}) is below already-booked total (₹${inferred.bookedTotal.toLocaleString('en-IN')}). Raise the cap to continue.`;
    blockers.push(`Budget cap ≥ booked total (₹${inferred.bookedTotal.toLocaleString('en-IN')})`);
  }

  const bufRaw = String(draft.cashBuffer ?? '').trim();
  const bufNum = bufRaw === '' ? 0 : Number(bufRaw);
  if (!Number.isFinite(bufNum) || bufNum < 0) {
    fieldErrors['wiz-cash-buffer'] = 'Cash buffer cannot be negative.';
    blockers.push('Valid cash buffer');
  }

  if (!Array.isArray(draft.travelers) || draft.travelers.length === 0) {
    fieldErrors['wiz-traveler-name'] = 'Add at least 1 traveler.';
    blockers.push('At least 1 traveler');
  } else if (draft.travelers.length > MAX_TRAVELERS) {
    fieldErrors['wiz-traveler-name'] = `Maximum ${MAX_TRAVELERS} travelers allowed per trip.`;
    blockers.push(`Max ${MAX_TRAVELERS} travelers`);
  } else {
    const seen = new Set<string>();
    for (const t of draft.travelers) {
      const clean = String(t.name || '').trim();
      if (!clean) {
        fieldErrors['wiz-traveler-name'] = 'Every traveler must have a name.';
        blockers.push('Valid traveler names');
        break;
      }
      const key = clean.toLowerCase();
      if (seen.has(key)) {
        fieldErrors['wiz-traveler-name'] = `Duplicate traveler name "${clean}". Remove or rename duplicates.`;
        blockers.push('Unique traveler names');
        break;
      }
      seen.add(key);
    }
  }

  const pendingEmails = Array.isArray(draft.pendingInviteEmails) ? draft.pendingInviteEmails : [];
  if (pendingEmails.length > 0) {
    if (pendingEmails.length > MAX_GROUP_MEMBERS - 1) {
      fieldErrors['wiz-invite-email'] = `You can invite up to ${MAX_GROUP_MEMBERS - 1} collaborators (${MAX_GROUP_MEMBERS} total Google accounts including you).`;
      blockers.push(`Max ${MAX_GROUP_MEMBERS - 1} pending email invites`);
    } else {
      const seenEmails = new Set<string>();
      for (const rawEmail of pendingEmails) {
        const norm = normalizeInviteEmail(rawEmail);
        if (!norm) {
          fieldErrors['wiz-invite-email'] = 'Every pending invite must be a valid Google email address.';
          blockers.push('Valid pending invite emails');
          break;
        }
        if (seenEmails.has(norm)) {
          fieldErrors['wiz-invite-email'] = `Duplicate invite email "${norm}". Remove duplicates before continuing.`;
          blockers.push('Unique pending invite emails');
          break;
        }
        seenEmails.add(norm);
      }
    }
  }

  return { valid: blockers.length === 0, blockers, fieldErrors };
}

/**
 * Step 4 gate: at least 1 vibe selected, valid pace, and bounded text fields.
 */
export function validateStep4Preferences(draft: TripWizardDraft): StepValidationResult {
  const fieldErrors: Record<string, string> = {};
  const blockers: string[] = [];

  const vibes = Array.isArray(draft.preferences?.vibes) ? draft.preferences.vibes.filter(Boolean) : [];
  if (vibes.length < 1) {
    fieldErrors['wiz-vibes'] = 'Select at least 1 vibe to tailor your itinerary and packing list.';
    blockers.push('At least 1 trip vibe');
  }

  if (!['relaxed', 'balanced', 'packed'].includes(draft.preferences?.pace)) {
    fieldErrors['wiz-pace'] = 'Select a trip pace.';
    blockers.push('Trip pace');
  }

  if (String(draft.preferences?.mustDos || '').length > 1200) {
    fieldErrors['wiz-must-dos'] = 'Must-dos must be 1,200 characters or fewer.';
    blockers.push('Must-dos length');
  }

  if (String(draft.preferences?.constraints || '').length > 800) {
    fieldErrors['wiz-constraints'] = 'Constraints must be 800 characters or fewer.';
    blockers.push('Constraints length');
  }

  return { valid: blockers.length === 0, blockers, fieldErrors };
}

/**
 * Step 5 gate: Steps 1–4 must all pass AND a generated preview must be ready.
 */
export function validateStep5Create(
  draft: TripWizardDraft,
  user: WizardAuthUser | null | undefined,
  inferred: InferredPlanSummary,
  preview: TripDefinition | null
): StepValidationResult {
  const blockers: string[] = [];
  const fieldErrors: Record<string, string> = {};

  for (const res of [
    validateStep1Auth(user),
    validateStep2Bookings(draft, inferred),
    validateStep3BudgetGroup(draft, inferred),
    validateStep4Preferences(draft),
  ]) {
    if (!res.valid) {
      blockers.push(...res.blockers);
      Object.assign(fieldErrors, res.fieldErrors);
    }
  }

  if (!preview) {
    blockers.push('Generate your itinerary preview before creating the trip.');
    fieldErrors['preview'] = 'Generate a preview first using AI or the Offline Template.';
  }

  return { valid: blockers.length === 0, blockers, fieldErrors };
}

/**
 * Returns validation result for a specific wizard step (1..5).
 */
export function validateWizardStep(
  step: WizardStep,
  draft: TripWizardDraft,
  user: WizardAuthUser | null | undefined,
  inferred: InferredPlanSummary,
  preview: TripDefinition | null = null
): StepValidationResult {
  if (step === 1) return validateStep1Auth(user);
  if (step === 2) return validateStep2Bookings(draft, inferred);
  if (step === 3) return validateStep3BudgetGroup(draft, inferred);
  if (step === 4) return validateStep4Preferences(draft);
  return validateStep5Create(draft, user, inferred, preview);
}

/**
 * Highest step index (1..5) the user is allowed to jump to in the stepper.
 */
export function getMaxUnlockedStep(
  draft: TripWizardDraft,
  user: WizardAuthUser | null | undefined,
  inferred: InferredPlanSummary
): WizardStep {
  if (!validateStep1Auth(user).valid) return 1;
  if (!validateStep2Bookings(draft, inferred).valid) return 2;
  if (!validateStep3BudgetGroup(draft, inferred).valid) return 3;
  if (!validateStep4Preferences(draft).valid) return 4;
  return 5;
}

/**
 * Low-friction validation for the single-canvas Quick Create flow.
 * Enforces Google auth, valid dates/title or booking, non-negative costs,
 * budgetCap >= bookedTotal (when bookedTotal > 0), and valid pending emails.
 * Vibes, pace, cash buffer, and collaborator invites are optional with safe defaults.
 */
export function validateQuickCreate(
  draft: TripWizardDraft,
  user: WizardAuthUser | null | undefined,
  inferred: InferredPlanSummary
): StepValidationResult {
  const blockers: string[] = [];
  const fieldErrors: Record<string, string> = {};

  const authCheck = validateStep1Auth(user);
  if (!authCheck.valid) {
    blockers.push(...authCheck.blockers);
    Object.assign(fieldErrors, authCheck.fieldErrors);
  }

  const basicsCheck = validateStep2Bookings(draft, inferred);
  if (!basicsCheck.valid) {
    blockers.push(...basicsCheck.blockers);
    Object.assign(fieldErrors, basicsCheck.fieldErrors);
  }

  const cap = Number(draft.budgetCap);
  if (cap > 0 && cap < 1000) {
    fieldErrors['wiz-budget-cap'] = 'Enter a budget cap of at least ₹1,000.';
    blockers.push('Budget cap ≥ ₹1,000');
  } else if (inferred.bookedTotal > 0 && cap > 0 && cap < inferred.bookedTotal) {
    fieldErrors['wiz-budget-cap'] = `Budget cap (₹${Math.round(cap).toLocaleString('en-IN')}) is below booked total (₹${inferred.bookedTotal.toLocaleString('en-IN')}).`;
    blockers.push(`Budget cap ≥ booked total (₹${inferred.bookedTotal.toLocaleString('en-IN')})`);
  }

  const bufRaw = String(draft.cashBuffer ?? '').trim();
  const bufNum = bufRaw === '' ? 0 : Number(bufRaw);
  if (!Number.isFinite(bufNum) || bufNum < 0) {
    fieldErrors['wiz-cash-buffer'] = 'Cash buffer cannot be negative.';
    blockers.push('Valid cash buffer');
  }

  const pendingEmails = Array.isArray(draft.pendingInviteEmails) ? draft.pendingInviteEmails : [];
  if (pendingEmails.length > MAX_GROUP_MEMBERS - 1) {
    fieldErrors['wiz-invite-email'] = `You can invite up to ${MAX_GROUP_MEMBERS - 1} collaborators (${MAX_GROUP_MEMBERS} total Google accounts including you).`;
    blockers.push(`Max ${MAX_GROUP_MEMBERS - 1} pending email invites`);
  } else if (pendingEmails.length > 0) {
    const seenEmails = new Set<string>();
    for (const rawEmail of pendingEmails) {
      const norm = normalizeInviteEmail(rawEmail);
      if (!norm) {
        fieldErrors['wiz-invite-email'] = 'Every pending invite must be a valid Google email address.';
        blockers.push('Valid pending invite emails');
        break;
      }
      if (seenEmails.has(norm)) {
        fieldErrors['wiz-invite-email'] = `Duplicate invite email "${norm}". Remove duplicates before continuing.`;
        blockers.push('Unique pending invite emails');
        break;
      }
      seenEmails.add(norm);
    }
  }

  return { valid: blockers.length === 0, blockers, fieldErrors };
}

