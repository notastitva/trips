import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  getMaxUnlockedStep,
  validateBookingDraft,
  validateStep1Auth,
  validateStep2Bookings,
  validateStep3BudgetGroup,
  validateStep4Preferences,
  validateStep5Create,
  validateQuickCreate,
  validateTextInput,
  type WizardAuthUser,
} from '../src/shared/wizardValidation.ts';
import { adaptTripToUpdatedBookings, buildOfflineTripDefinition, inferDateRangeAndLegs } from '../src/shared/tripPlannerEngine.ts';
import type { TripWizardDraft } from '../src/shared/tripModel.ts';

const VERIFIED_USER: WizardAuthUser = {
  uid: 'u_123',
  displayName: 'Astitva',
  email: 'astitva@example.com',
  isGoogleVerified: true,
};

function makeDraft(overrides: Partial<TripWizardDraft> = {}): TripWizardDraft {
  return {
    step: 2,
    inputMode: 'bookings',
    title: 'Goa Getaway',
    startDate: '2027-02-12',
    endDate: '2027-02-16',
    manualLocations: ['Goa'],
    bookings: [],
    budgetCap: 45000,
    cashBuffer: '2000',
    hasCashHeavyLeg: false,
    travelers: [
      { id: 'tr_me', name: 'Astitva', color: '#0d9488', isGuest: false },
      { id: 'tr_2', name: 'Priya', color: '#d97706', isGuest: true },
    ],
    preferences: {
      vibes: ['sunset', 'cafes'],
      pace: 'balanced',
      mustDos: '',
      constraints: '',
      perLegNotes: {},
    },
    uploadedDocIds: [],
    updatedAt: 1,
    ...overrides,
  };
}

describe('wizardValidation stop checks', () => {
  it('Step 1 blocks signed-out and unverified accounts; allows verified Google users', () => {
    assert.equal(validateStep1Auth(null).valid, false);
    assert.equal(validateStep1Auth({ ...VERIFIED_USER, isGoogleVerified: false }).valid, false);
    assert.equal(validateStep1Auth(VERIFIED_USER).valid, true);
  });

  it('validateTextInput blocks empty or too-short pasted text', () => {
    assert.equal(validateTextInput('').valid, false);
    assert.equal(validateTextInput('Goa 5 days').valid, false);
    assert.equal(validateTextInput('5 days in Goa for 4 friends, budget ₹45k').valid, true);
  });

  it('Step 2 allows EITHER >=1 valid booking OR (Trip Name + valid Dates), and blocks broken dates', () => {
    // Missing title with no bookings -> blocked
    assert.equal(validateStep2Bookings(makeDraft({ title: '' })).valid, false);
    // Reversed dates -> blocked
    assert.equal(validateStep2Bookings(makeDraft({ startDate: '2027-02-20', endDate: '2027-02-15' })).valid, false);
    // >60 day trip -> blocked
    assert.equal(validateStep2Bookings(makeDraft({ startDate: '2027-01-01', endDate: '2027-04-15' })).valid, false);
    // Valid title + valid dates with no bookings -> allowed
    assert.equal(validateStep2Bookings(makeDraft()).valid, true);
    // Empty title WITH valid booking -> allowed
    const withBooking = makeDraft({
      title: '',
      startDate: '',
      endDate: '',
      bookings: [{ id: 'b1', type: 'flight', label: '6E 201', from: 'DEL', to: 'GOI', date: '2027-02-12', cost: 6000, prepaid: true }],
    });
    assert.equal(validateStep2Bookings(withBooking).valid, true);
  });

  it('validateBookingDraft enforces stay check-out, transit names, same-day times, and non-negative cost', () => {
    assert.equal(
      validateBookingDraft({ type: 'stay', label: '', destination: 'Goa', date: '2027-02-12', cost: 5000 }).valid,
      false
    );
    assert.equal(
      validateBookingDraft({ type: 'stay', label: 'Villa', destination: 'Goa', date: '2027-02-12', endDate: '2027-02-12', cost: 5000 }).valid,
      false
    );
    assert.equal(
      validateBookingDraft({ type: 'flight', label: '6E', from: 'DEL', to: 'GOI', date: '2027-02-12', startTime: '14:00', endTime: '12:00', cost: 4000 }).valid,
      false
    );
    assert.equal(
      validateBookingDraft({ type: 'flight', label: '6E', from: 'DEL', to: 'GOI', date: '2027-02-12', cost: -100 }).valid,
      false
    );
    assert.equal(
      validateBookingDraft({ type: 'stay', label: 'Villa', destination: 'Goa', date: '2027-02-12', endDate: '2027-02-15', cost: 12000 }).valid,
      true
    );
  });

  it('Step 3 enforces hard stop when budgetCap < 1000 or < bookedTotal, and blocks duplicate travelers', () => {
    const draft = makeDraft({
      bookings: [{ id: 'b1', type: 'stay', label: 'Resort', destination: 'Goa', date: '2027-02-12', endDate: '2027-02-16', cost: 30000, prepaid: true }],
      budgetCap: 25000,
    });
    const inf = inferDateRangeAndLegs(draft.bookings, draft.manualLocations, draft.startDate, draft.endDate);
    assert.equal(validateStep3BudgetGroup(draft, inf).valid, false);
    assert.equal(validateStep3BudgetGroup({ ...draft, budgetCap: 500 }, inf).valid, false);
    assert.equal(validateStep3BudgetGroup({ ...draft, budgetCap: 35000 }, inf).valid, true);

    const dupTraveler = makeDraft({
      travelers: [
        { id: 't1', name: 'Priya', color: '#0d9488', isGuest: false },
        { id: 't2', name: 'priya', color: '#d97706', isGuest: true },
      ],
    });
    assert.equal(validateStep3BudgetGroup(dupTraveler, inferDateRangeAndLegs([], ['Goa'], '2027-02-12', '2027-02-16')).valid, false);

    const badEmail = makeDraft({ pendingInviteEmails: ['Priya'] });
    const badRes = validateStep3BudgetGroup(badEmail, inf);
    assert.equal(badRes.valid, false);
    assert.ok(badRes.fieldErrors['wiz-invite-email']);

    const dupEmail = makeDraft({ pendingInviteEmails: ['priya@gmail.com', 'PRIYA@gmail.com'] });
    assert.equal(validateStep3BudgetGroup(dupEmail, inf).valid, false);

    const tooManyEmails = makeDraft({
      pendingInviteEmails: Array.from({ length: 12 }, (_, i) => `user${i}@gmail.com`),
    });
    assert.equal(validateStep3BudgetGroup(tooManyEmails, inf).valid, false);

    const okEmails = makeDraft({ pendingInviteEmails: ['priya@gmail.com', 'rohan@gmail.com'] });
    assert.equal(validateStep3BudgetGroup(okEmails, inf).valid, true);
  });

  it('Step 4 requires at least 1 vibe and valid pace', () => {
    assert.equal(validateStep4Preferences(makeDraft({ preferences: { vibes: [], pace: 'balanced', mustDos: '', constraints: '', perLegNotes: {} } })).valid, false);
    assert.equal(validateStep4Preferences(makeDraft()).valid, true);
  });

  it('Step 5 and getMaxUnlockedStep enforce full gate progression', () => {
    const draft = makeDraft();
    const inf = inferDateRangeAndLegs(draft.bookings, draft.manualLocations, draft.startDate, draft.endDate);
    assert.equal(getMaxUnlockedStep(draft, null, inf), 1);
    assert.equal(getMaxUnlockedStep(makeDraft({ title: '' }), VERIFIED_USER, inf), 2);
    assert.equal(getMaxUnlockedStep(makeDraft({ budgetCap: 200 }), VERIFIED_USER, inf), 3);
    assert.equal(getMaxUnlockedStep(makeDraft({ preferences: { vibes: [], pace: 'balanced', mustDos: '', constraints: '', perLegNotes: {} } }), VERIFIED_USER, inf), 4);
    assert.equal(getMaxUnlockedStep(draft, VERIFIED_USER, inf), 5);

    assert.equal(validateStep5Create(draft, VERIFIED_USER, inf, null).valid, false);
    const preview = buildOfflineTripDefinition(draft);
    assert.equal(validateStep5Create(draft, VERIFIED_USER, inf, preview).valid, true);
  });

  it('adaptTripToUpdatedBookings respects edited manualLocations', () => {
    const original = buildOfflineTripDefinition(makeDraft({ manualLocations: ['Jaipur'] }));
    const adapted = adaptTripToUpdatedBookings(original, [], undefined, {
      manualLocations: ['Udaipur', 'Jodhpur'],
    });
    assert.deepEqual(
      adapted.legs.map((l) => l.name),
      ['Udaipur', 'Jodhpur']
    );
  });

  it('validateQuickCreate allows creating with just title and valid dates while enforcing safety checks', () => {
    const minimal = makeDraft({
      title: 'Goa Weekend',
      startDate: '2027-02-12',
      endDate: '2027-02-14',
      bookings: [],
      preferences: { vibes: [], pace: 'balanced', mustDos: '', constraints: '', perLegNotes: {} },
    });
    const inf = inferDateRangeAndLegs(minimal.bookings, minimal.manualLocations, minimal.startDate, minimal.endDate);
    assert.equal(validateQuickCreate(minimal, VERIFIED_USER, inf).valid, true);
    assert.equal(validateQuickCreate(minimal, null, inf).valid, false);

    const underBooked = makeDraft({
      title: 'Goa',
      startDate: '2027-02-12',
      endDate: '2027-02-14',
      budgetCap: 5000,
      bookings: [
        { id: 'b1', type: 'flight', label: 'IndiGo', from: 'DEL', to: 'GOI', date: '2027-02-12', cost: 12000, prepaid: true },
      ],
    });
    const infBooked = inferDateRangeAndLegs(underBooked.bookings, underBooked.manualLocations, underBooked.startDate, underBooked.endDate);
    assert.equal(validateQuickCreate(underBooked, VERIFIED_USER, infBooked).valid, false);
  });
});
