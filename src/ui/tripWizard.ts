import {
  MAX_TRAVELERS,
  TRAVELER_COLORS,
  VIBE_OPTIONS,
  addDaysIso,
  createTraveler,
  formatDateRangeLabel,
  formatShortDate,
  isValidIsoDate,
  makeSafeId,
  sanitizeBookingItem,
  sanitizeTripDefinition,
  todayIsoDate,
  type BookingItem,
  type BookingType,
  type TripDefinition,
  type TripPace,
  type TripWizardDraft,
} from '../shared/tripModel.ts';
import {
  adaptTripToUpdatedBookings,
  buildOfflineTripDefinition,
  inferDateRangeAndLegs,
} from '../shared/tripPlannerEngine.ts';
import {
  deleteVaultDocument,
  inferVaultCategoryFromFilename,
  retagVaultDocuments,
  saveVaultDocument,
  validateVaultInput,
  formatFileSize,
} from '../shared/docVault.ts';
import {
  loadWizardDraft,
  saveWizardDraft,
  type StorageAdapter,
} from '../shared/tripStore.ts';
import { closeManagedModal, openManagedModal } from '../shared/modalFocus.ts';
import { parseTextOnlyTripOffline, type ParsedTextTripResult } from '../shared/textItineraryParser.ts';
import {
  TEXT_ITINERARY_MAX_CHARS,
  getMaxUnlockedStep,
  validateBookingDraft,
  validateStep1Auth,
  validateStep2Bookings,
  validateStep3BudgetGroup,
  validateStep4Preferences,
  validateTextInput,
  validateWizardStep,
  type WizardAuthUser,
  type WizardStep,
} from '../shared/wizardValidation.ts';
import type { AuthErrorInfo, AuthSignInResult } from '../shared/authHelpers.ts';
import {
  MAX_GROUP_MEMBERS,
  loadSuggestedEmails,
  normalizeInviteEmail,
  saveSuggestedEmail,
} from '../shared/invites.ts';
import {
  buildBookingIconLabel,
  compressImageForAi,
  escapeHtml,
  fileToDataUrl,
  formatINR,
  renderAvatar,
} from './domUtils.ts';

export interface WizardControllerOptions {
  storage: StorageAdapter;
  getCurrentUser: () => WizardAuthUser | null;
  isAuthResolved: () => boolean;
  requestGoogleSignIn: () => Promise<AuthSignInResult>;
  requestGoogleSignInRedirect?: () => Promise<AuthSignInResult>;
  requestGoogleSignOut: () => Promise<void>;
  onTripCreated: (trip: TripDefinition, isAdapt: boolean, pendingInviteEmails: string[]) => void;
  showToast: (msg: string) => void;
  refreshVaultList: () => Promise<void>;
}

const SAMPLE_PROMPT_TEXT =
  '5 days in Goa for 4 friends (Aman, Priya, Rohan, Neha) from 2027-02-12 to 2027-02-16. Budget ₹48k. Relaxed pace with beaches, sunset viewpoints, cafes, and nightlife. Vegetarian only.';

const SAMPLE_ITINERARY_TEXT = `Rajasthan Loop
2027-03-10 to 2027-03-13
Budget ₹55,000 for 2 adults
Vibes: heritage, cafes, sunset

Day 1 - Jaipur
Morning: 09:00 - 11:30 Hawa Mahal & Bapu Bazaar (₹800)
Afternoon: 13:00 - 15:00 City Palace Jaipur (₹1400)
Evening: 17:30 - 19:00 Nahargarh Fort sunset & dinner (₹1800)

Day 2 - Jaipur
Morning: 08:30 - 11:30 Amber Fort (₹1200)
Afternoon: 13:00 - 15:00 Tapri Central Cafe (₹900)
Evening: 17:00 - 19:00 Jal Mahal promenade

Day 3 - Udaipur
Morning: 07:00 - 12:30 Train Jaipur to Udaipur (₹2200)
Afternoon: 14:30 - 16:30 Check in Lakeview Haveli
Evening: 17:30 - 19:30 Lake Pichola sunset boat ride (₹1600)

Day 4 - Udaipur
Morning: 09:30 - 12:00 City Palace Udaipur (₹1000)
Afternoon: 13:00 - 15:00 Old city cafes & souvenir shopping (₹1100)`;

const MISSING_FIELD_LABELS: Record<string, string> = {
  title: 'Trip name',
  locations: 'Destination',
  startDate: 'Start date',
  endDate: 'Return date',
  budgetCap: 'Budget cap',
  travelers: 'Travelers',
  vibes: 'At least 1 vibe',
};

const PACE_OPTIONS: Array<{ id: TripPace; label: string; desc: string }> = [
  { id: 'relaxed', label: 'Relaxed', desc: '2–3 stops/day, slow mornings' },
  { id: 'balanced', label: 'Balanced', desc: '3–4 stops/day, steady flow' },
  { id: 'packed', label: 'Packed', desc: '4–6 stops/day, see it all' },
];

function createEmptyDraft(user: WizardAuthUser | null, inputMode: 'bookings' | 'text' = 'bookings'): TripWizardDraft {
  const start = addDaysIso(todayIsoDate(), 14);
  const end = addDaysIso(start, 4);
  return {
    step: 1,
    ownerUid: user?.uid || undefined,
    inputMode,
    sourceText: '',
    textMissingFields: [],
    importedDays: [],
    title: '',
    startDate: start,
    endDate: end,
    manualLocations: [],
    bookings: [],
    budgetCap: 50000,
    cashBuffer: '2000',
    hasCashHeavyLeg: false,
    travelers: [
      createTraveler(user?.displayName || 'Me', 0, {
        id: 'tr_me',
        uid: user?.uid,
        isGuest: false,
      }),
    ],
    preferences: {
      vibes: [],
      pace: 'balanced',
      mustDos: '',
      constraints: '',
      perLegNotes: {},
    },
    uploadedDocIds: [],
    updatedAt: Date.now(),
  };
}

export class TripWizardController {
  private opts: WizardControllerOptions;
  private modal: HTMLElement | null;
  private bodyEl: HTMLElement | null;
  private draft: TripWizardDraft;
  private adaptSource: TripDefinition | null = null;
  private generatedPreview: TripDefinition | null = null;
  private generatedSourceLabel = '';
  private busyMsg = '';
  private errorMsg = '';
  private showManualBookingForm = false;
  private editingBookingId: string | null = null;
  private bookingFormErrors: Record<string, string> = {};
  private inlineNotice: { target: string; message: string } | null = null;
  private uploadedDocsMeta: Array<{ id: string; name: string; sizeBytes: number }> = [];
  private showAttemptedErrors = new Set<number>();
  private resumedDraftBanner = false;
  private aiConfigured: boolean | null = null;
  private healthChecked = false;
  private advanceAfterSignIn = false;
  private authError: AuthErrorInfo | null = null;
  private authResolveTimedOut = false;
  private authResolveTimer: ReturnType<typeof setTimeout> | null = null;
  private isFinalizing = false;

  constructor(opts: WizardControllerOptions) {
    this.opts = opts;
    this.modal = document.getElementById('trip-wizard-modal');
    this.bodyEl = document.getElementById('trip-wizard-body');
    const saved = loadWizardDraft(opts.storage);
    this.draft = saved || createEmptyDraft(opts.getCurrentUser());
    this.wireEvents();
  }

  public isBusy(): boolean {
    return Boolean(this.busyMsg || this.isFinalizing);
  }

  private clearAuthResolveTimer(): void {
    if (this.authResolveTimer) {
      clearTimeout(this.authResolveTimer);
      this.authResolveTimer = null;
    }
  }

  private startAuthResolveTimer(): void {
    this.clearAuthResolveTimer();
    this.authResolveTimedOut = false;
    if (this.opts.isAuthResolved() || this.opts.getCurrentUser()) return;
    this.authResolveTimer = setTimeout(() => {
      this.authResolveTimer = null;
      if (!this.opts.isAuthResolved() && !this.opts.getCurrentUser()) {
        this.authResolveTimedOut = true;
        if (this.modal?.classList.contains('is-open')) this.render();
      }
    }, 5000);
  }

  private async checkAiHealth(): Promise<void> {
    if (this.healthChecked || navigator.onLine === false) return;
    this.healthChecked = true;
    try {
      const res = await fetch('./api/health');
      if (res.ok) {
        const json = (await res.json()) as { aiConfigured?: boolean };
        this.aiConfigured = Boolean(json.aiConfigured);
        if (this.modal?.classList.contains('is-open')) this.render();
      }
    } catch {
      this.aiConfigured = false;
    }
  }

  private syncUserToDraft(user: WizardAuthUser | null): void {
    if (!user) return;
    if (!this.adaptSource && !this.draft.ownerUid) {
      this.draft.ownerUid = user.uid;
    }
    const meIdx = this.draft.travelers.findIndex((t) => t.id === 'tr_me' || t.uid === user.uid);
    if (meIdx >= 0) {
      const existing = this.draft.travelers[meIdx];
      this.draft.travelers[meIdx] = {
        ...existing,
        uid: user.uid,
        isGuest: false,
        name: existing.name === 'Me' || !existing.name ? user.displayName.slice(0, 40) : existing.name,
      };
    }
  }

  public handleAuthStatus(
    user: WizardAuthUser | null,
    authError?: AuthErrorInfo | null,
    syncState?: string,
    message?: string
  ): void {
    if (user && validateStep1Auth(user).valid) {
      this.authError = null;
      this.clearAuthResolveTimer();
    } else if (authError) {
      this.authError = authError;
      this.busyMsg = '';
      this.errorMsg = authError.isCancellation ? '' : authError.message;
      this.clearAuthResolveTimer();
    } else if (syncState === 'error' && message) {
      this.busyMsg = '';
      this.errorMsg = message;
      this.clearAuthResolveTimer();
    }
    this.handleAuthChanged(user);
  }

  public handleAuthChanged(user: WizardAuthUser | null): void {
    if (user && validateStep1Auth(user).valid) {
      this.authError = null;
      this.clearAuthResolveTimer();
    } else if (this.opts.isAuthResolved()) {
      this.clearAuthResolveTimer();
    }
    if (!this.modal?.classList.contains('is-open')) return;
    if (user && validateStep1Auth(user).valid) {
      this.syncUserToDraft(user);
      this.busyMsg = '';
      if (this.advanceAfterSignIn && this.draft.step === 1) {
        this.advanceAfterSignIn = false;
        this.draft.step = 2;
        this.errorMsg = '';
        this.persistDraft();
      }
    } else if (!user && this.draft.step > 1) {
      this.draft.step = 1;
      this.errorMsg = this.authError?.message || 'Sign in with Google to continue planning your trip.';
    }
    this.render();
  }

  public openNew(forceReset = false, initialMode?: 'bookings' | 'text'): void {
    this.adaptSource = null;
    this.generatedPreview = null;
    this.generatedSourceLabel = '';
    this.busyMsg = '';
    this.errorMsg = '';
    this.authError = null;
    this.inlineNotice = null;
    this.bookingFormErrors = {};
    this.editingBookingId = null;
    this.showManualBookingForm = false;
    this.showAttemptedErrors.clear();
    this.resumedDraftBanner = false;

    const user = this.opts.getCurrentUser();
    const saved = loadWizardDraft(this.opts.storage);
    const sameUser = !saved?.ownerUid || !user?.uid || saved.ownerUid === user.uid;

    if (forceReset || !saved || saved.adaptTripId || !sameUser) {
      this.draft = createEmptyDraft(user, initialMode || 'bookings');
      this.uploadedDocsMeta = [];
    } else {
      this.draft = saved;
      if (initialMode) this.draft.inputMode = initialMode;
      this.resumedDraftBanner = Boolean(
        saved.title || saved.bookings.length || saved.manualLocations.length || (saved.sourceText && saved.sourceText.trim())
      );
      this.syncUserToDraft(user);
    }

    // Strict Google Sign-In Gate: Step 1 is ALWAYS Account if not verified
    if (!validateStep1Auth(user).valid) {
      this.draft.step = 1;
      this.advanceAfterSignIn = true;
    } else if (this.draft.step === 1) {
      this.draft.step = 2;
    }

    this.persistDraft();
    this.startAuthResolveTimer();
    this.render();
    openManagedModal(this.modal);
    void this.checkAiHealth();
  }

  public openAdapt(existing: TripDefinition): void {
    this.adaptSource = existing;
    this.generatedPreview = null;
    this.generatedSourceLabel = '';
    this.busyMsg = '';
    this.errorMsg = '';
    this.authError = null;
    this.inlineNotice = null;
    this.bookingFormErrors = {};
    this.editingBookingId = null;
    this.showManualBookingForm = false;
    this.showAttemptedErrors.clear();
    this.resumedDraftBanner = false;

    const user = this.opts.getCurrentUser();
    this.draft = {
      step: validateStep1Auth(user).valid ? 2 : 1,
      adaptTripId: existing.id,
      ownerUid: user?.uid,
      inputMode: 'bookings',
      sourceText: '',
      textMissingFields: [],
      importedDays: [],
      title: existing.title,
      startDate: existing.startDate,
      endDate: existing.endDate,
      manualLocations: existing.legs.map((l) => l.name),
      bookings: existing.bookings.map((b) => ({ ...b })),
      budgetCap: existing.defaultBudgetCap,
      cashBuffer: existing.defaultCashBuffer,
      hasCashHeavyLeg: existing.legs.some((l) => l.cashHeavy),
      travelers: existing.travelers.map((t) => ({ ...t })),
      preferences: {
        ...existing.preferences,
        vibes: [...(existing.preferences.vibes || [])],
        perLegNotes: { ...(existing.preferences.perLegNotes || {}) },
      },
      uploadedDocIds: [],
      updatedAt: Date.now(),
    };

    if (!validateStep1Auth(user).valid) {
      this.advanceAfterSignIn = true;
    }

    this.startAuthResolveTimer();
    this.render();
    openManagedModal(this.modal);
    void this.checkAiHealth();
  }

  public close(): void {
    if (this.busyMsg || this.isFinalizing) {
      this.opts.showToast('Please wait for the current action to finish.');
      return;
    }
    this.clearAuthResolveTimer();
    this.advanceAfterSignIn = false;
    closeManagedModal(this.modal);
  }

  private persistDraft(): void {
    if (this.adaptSource) return;
    this.draft.updatedAt = Date.now();
    saveWizardDraft(this.opts.storage, this.draft);
  }

  private getInferred() {
    return inferDateRangeAndLegs(
      this.draft.bookings,
      this.draft.manualLocations,
      isValidIsoDate(this.draft.startDate) ? this.draft.startDate : undefined,
      isValidIsoDate(this.draft.endDate) ? this.draft.endDate : undefined,
      this.draft.hasCashHeavyLeg
    );
  }

  private async cleanupOrphanDraftDocs(): Promise<void> {
    if (!this.draft.uploadedDocIds.length) return;
    for (const id of this.draft.uploadedDocIds) {
      await deleteVaultDocument(id).catch(() => {});
    }
    this.uploadedDocsMeta = [];
  }

  private async handleBookingFilesUpload(files: FileList | File[]): Promise<void> {
    const fileArr = Array.from(files);
    if (!fileArr.length) return;
    this.errorMsg = '';
    this.busyMsg = `Reading ${fileArr.length} booking file${fileArr.length === 1 ? '' : 's'}…`;
    this.render();

    let addedCount = 0;
    const errors: string[] = [];
    const targetTripId = this.adaptSource ? this.adaptSource.id : 'draft_pending';

    for (const file of fileArr) {
      const preCheck = validateVaultInput({
        name: file.name,
        mimeType: file.type || 'application/octet-stream',
        sizeBytes: file.size,
      });
      if (preCheck) {
        errors.push(`${file.name}: ${preCheck}`);
        continue;
      }

      try {
        const dataUrl = await fileToDataUrl(file);
        const docId = makeSafeId('doc');
        await saveVaultDocument({
          id: docId,
          tripId: targetTripId,
          name: file.name,
          category: inferVaultCategoryFromFilename(file.name),
          mimeType: file.type || 'application/octet-stream',
          sizeBytes: file.size,
          dataUrl,
          addedAt: Date.now(),
        });
        if (!this.adaptSource) {
          this.draft.uploadedDocIds.push(docId);
          this.uploadedDocsMeta.push({ id: docId, name: file.name, sizeBytes: file.size });
        }

        if (navigator.onLine !== false) {
          const compressed = await compressImageForAi(file);
          const res = await fetch('./api/ai', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              mode: 'booking_parse',
              document: compressed,
            }),
          });
          if (res.ok) {
            const json = (await res.json()) as { bookings?: unknown[] };
            const parsed = Array.isArray(json.bookings) ? json.bookings : [];
            for (const rawB of parsed) {
              const clean = sanitizeBookingItem({ ...(rawB as Record<string, unknown>), id: makeSafeId('bk') });
              if (clean) {
                this.draft.bookings.push(clean);
                addedCount += 1;
              }
            }
          } else {
            const errJson = (await res.json().catch(() => ({}))) as { error?: string };
            errors.push(errJson.error || `Saved ${file.name} offline — enter booking details manually below.`);
          }
        } else {
          errors.push(`Saved ${file.name} offline — add booking dates manually below.`);
        }
      } catch (err) {
        errors.push(err instanceof Error ? err.message : `Could not read ${file.name}.`);
      }
    }

    if (addedCount > 0) {
      const inferred = this.getInferred();
      this.draft.startDate = inferred.startDate;
      this.draft.endDate = inferred.endDate;
      if (!this.draft.title.trim()) {
        this.draft.title = inferred.legs.map((l) => l.name).join(' & ');
      }
      this.opts.showToast(`Extracted ${addedCount} booking${addedCount === 1 ? '' : 's'}!`);
    }
    if (errors.length) this.errorMsg = errors[0];

    this.busyMsg = '';
    this.persistDraft();
    this.render();
  }

  private async handleParseBookingText(text: string): Promise<void> {
    if (!text.trim()) {
      this.inlineNotice = { target: 'paste-booking', message: 'Paste a flight/train/hotel confirmation snippet first.' };
      this.render();
      return;
    }
    this.inlineNotice = null;
    this.errorMsg = '';
    this.busyMsg = 'Extracting booking details…';
    this.render();

    try {
      const res = await fetch('./api/ai', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'booking_parse', text }),
      });
      const json = (await res.json().catch(() => ({}))) as { bookings?: unknown[]; error?: string };
      if (!res.ok) {
        this.errorMsg = json.error || 'Could not parse text automatically — try "+ Add Manually".';
      } else {
        const list = Array.isArray(json.bookings) ? json.bookings : [];
        let count = 0;
        for (const rawB of list) {
          const clean = sanitizeBookingItem({ ...(rawB as Record<string, unknown>), id: makeSafeId('bk') });
          if (clean) {
            this.draft.bookings.push(clean);
            count += 1;
          }
        }
        if (count > 0) {
          const inferred = this.getInferred();
          this.draft.startDate = inferred.startDate;
          this.draft.endDate = inferred.endDate;
          if (!this.draft.title.trim()) {
            this.draft.title = inferred.legs.map((l) => l.name).join(' & ');
          }
          this.opts.showToast(`Added ${count} booking${count === 1 ? '' : 's'} from text.`);
        } else {
          this.errorMsg = 'No bookings detected — try adding them manually.';
        }
      }
    } catch {
      this.errorMsg = 'Offline or server unavailable — add bookings manually below.';
    }

    this.busyMsg = '';
    this.persistDraft();
    this.render();
  }

  private applyParsedTextResult(parsed: ParsedTextTripResult): void {
    this.draft.inputMode = 'text';
    this.draft.textParseSource = parsed.source;
    this.draft.textParseSummary = parsed.summary;
    this.draft.textMissingFields = parsed.missingFields;
    this.draft.importedDays = parsed.importedDays || [];
    this.generatedPreview = null;

    if (parsed.title) this.draft.title = parsed.title;
    if (isValidIsoDate(parsed.startDate)) this.draft.startDate = parsed.startDate;
    else this.draft.startDate = '';
    if (isValidIsoDate(parsed.endDate)) this.draft.endDate = parsed.endDate;
    else this.draft.endDate = '';

    if (parsed.locations.length) this.draft.manualLocations = [...parsed.locations];
    if (parsed.bookings.length) {
      this.draft.bookings = [...parsed.bookings];
    }
    if (parsed.budgetCap >= 1000) this.draft.budgetCap = parsed.budgetCap;
    if (parsed.travelers.length || parsed.travelerCountHint > 0 || parsed.travelerNamesHint.length > 0) {
      const user = this.opts.getCurrentUser();
      if (user) {
        this.draft.travelers = [
          {
            id: 'tr_me',
            uid: user.uid,
            isGuest: false,
            name: (user.displayName || user.email || 'Me').trim().slice(0, 40) || 'Me',
            color: TRAVELER_COLORS[0],
          },
        ];
      }
      if (parsed.travelerNamesHint.length > 0) {
        const preview = parsed.travelerNamesHint.slice(0, 5).join(', ');
        this.inlineNotice = {
          target: 'traveler',
          message: `Found names (${preview}) in text — invite them by Google email below so they can confirm and join.`,
        };
      } else if (parsed.travelerCountHint > 1 || parsed.travelers.length > 1) {
        this.inlineNotice = {
          target: 'traveler',
          message: `Mentioned ${parsed.travelerCountHint || parsed.travelers.length} travelers — invite friends by their Google email below so they can verify and join.`,
        };
      }
    }
    if (parsed.vibes.length) this.draft.preferences.vibes = [...parsed.vibes];
    if (parsed.pace) this.draft.preferences.pace = parsed.pace;
    if (parsed.mustDos) this.draft.preferences.mustDos = parsed.mustDos;
    if (parsed.constraints) this.draft.preferences.constraints = parsed.constraints;
    if (parsed.perLegNotes && Object.keys(parsed.perLegNotes).length) {
      this.draft.preferences.perLegNotes = { ...parsed.perLegNotes };
    }
  }

  private async handleParseTextOnlyTrip(): Promise<void> {
    this.syncStepInputsToDraft();
    const rawText = this.draft.sourceText || '';
    const check = validateTextInput(rawText);
    if (!check.valid) {
      this.inlineNotice = { target: 'source-text', message: check.fieldErrors.sourceText || check.blockers[0] };
      this.render();
      document.getElementById('wiz-source-text')?.focus();
      return;
    }

    this.inlineNotice = null;
    this.errorMsg = '';
    this.busyMsg = this.aiConfigured && navigator.onLine !== false
      ? 'Analyzing your trip text with AI…'
      : 'Parsing your trip text offline…';
    this.render();

    let parsed: ParsedTextTripResult | null = null;

    if (navigator.onLine !== false && this.aiConfigured !== false) {
      try {
        const res = await fetch('./api/ai', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mode: 'text_to_trip',
            text: rawText,
            currentDate: todayIsoDate(),
          }),
        });
        if (res.ok) {
          const json = (await res.json()) as { parsed?: ParsedTextTripResult };
          if (json.parsed && typeof json.parsed === 'object') {
            parsed = json.parsed;
            this.aiConfigured = true;
          }
        } else if (res.status === 503) {
          this.aiConfigured = false;
        } else {
          const errJson = (await res.json().catch(() => ({}))) as { error?: string };
          this.errorMsg = `${errJson.error || 'AI parser unavailable'} — used offline parser instead.`;
        }
      } catch {
        this.errorMsg = 'Offline — used the built-in offline text parser.';
      }
    }

    if (!parsed) {
      parsed = parseTextOnlyTripOffline(rawText, todayIsoDate());
    }

    this.applyParsedTextResult(parsed);
    this.busyMsg = '';
    this.showAttemptedErrors.add(2);
    this.persistDraft();
    this.render();

    const stopCount = parsed.importedDays.reduce((sum, d) => sum + d.stops.length, 0);
    if (parsed.missingFields.length) {
      this.opts.showToast('Text parsed! Please confirm the highlighted missing details.');
    } else if (stopCount > 0) {
      this.opts.showToast(`Imported ${parsed.importedDays.length} days & ${stopCount} stops!`);
    } else {
      this.opts.showToast('Trip details extracted — review and click Next.');
    }
  }

  private async runGenerate(useAi: boolean): Promise<void> {
    this.errorMsg = '';
    this.busyMsg = useAi ? 'Building your full itinerary & checklists…' : 'Creating structured tracker…';
    this.render();

    if (this.adaptSource) {
      this.generatedPreview = adaptTripToUpdatedBookings(
        this.adaptSource,
        this.draft.bookings,
        this.draft.preferences,
        {
          title: this.draft.title || this.adaptSource.title,
          startDate: this.draft.startDate,
          endDate: this.draft.endDate,
          manualLocations: this.draft.manualLocations,
          budgetCap: this.draft.budgetCap,
          cashBuffer: this.draft.cashBuffer,
          hasCashHeavyLeg: this.draft.hasCashHeavyLeg,
          travelers: this.draft.travelers,
        }
      );
      this.generatedSourceLabel = 'Adapted Plan';
      this.busyMsg = '';
      this.render();
      return;
    }

    if (useAi && navigator.onLine !== false) {
      try {
        const res = await fetch('./api/ai', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mode: 'generate_trip_plan',
            title: this.draft.title,
            startDate: this.draft.startDate,
            endDate: this.draft.endDate,
            manualLocations: this.draft.manualLocations,
            bookings: this.draft.bookings,
            budgetCap: this.draft.budgetCap,
            cashBuffer: this.draft.cashBuffer,
            hasCashHeavyLeg: this.draft.hasCashHeavyLeg,
            travelers: this.draft.travelers,
            preferences: this.draft.preferences,
          }),
        });
        const json = (await res.json().catch(() => ({}))) as { trip?: unknown; error?: string };
        if (res.ok && json.trip) {
          const sanitized = sanitizeTripDefinition(json.trip);
          if (sanitized) {
            this.generatedPreview = sanitized;
            this.generatedSourceLabel = 'Generated with AI';
            this.busyMsg = '';
            this.render();
            return;
          }
        }
        this.errorMsg = json.error
          ? `${json.error} Built a ready-to-edit tracker below.`
          : 'AI unavailable — built a ready-to-edit offline tracker below.';
      } catch {
        this.errorMsg = 'Offline — built a ready-to-edit offline tracker below.';
      }
    }

    this.generatedPreview = buildOfflineTripDefinition(this.draft);
    const hasImported = Boolean(this.draft.importedDays?.some((d) => d.stops.length > 0));
    this.generatedSourceLabel = hasImported
      ? `From Text (${this.draft.textParseSource === 'ai' ? 'AI' : 'Offline Parser'})`
      : 'Offline Template';
    this.busyMsg = '';
    this.render();
  }

  private async finalizeTrip(): Promise<void> {
    if (this.isFinalizing) return;
    const inferred = this.getInferred();
    const check = validateWizardStep(5, this.draft, this.opts.getCurrentUser(), inferred, this.generatedPreview);
    if (!check.valid) {
      this.errorMsg = check.blockers[0] || 'Complete all required steps before creating your trip.';
      this.render();
      return;
    }

    this.isFinalizing = true;
    try {
      const trip = this.generatedPreview!;
      if (!this.adaptSource && this.draft.uploadedDocIds.length) {
        await retagVaultDocuments(this.draft.uploadedDocIds, trip.id).catch(() => {});
      }

      const isAdapt = Boolean(this.adaptSource);
      const pendingInviteEmails = (this.draft.pendingInviteEmails || [])
        .map((e) => normalizeInviteEmail(e))
        .filter((e): e is string => Boolean(e));
      saveWizardDraft(this.opts.storage, null);
      this.draft = createEmptyDraft(this.opts.getCurrentUser());
      this.uploadedDocsMeta = [];
      this.generatedPreview = null;
      this.generatedSourceLabel = '';
      this.adaptSource = null;
      this.showAttemptedErrors.clear();
      this.resumedDraftBanner = false;

      this.isFinalizing = false;
      this.close();
      this.opts.onTripCreated(trip, isAdapt, pendingInviteEmails);
      void this.opts.refreshVaultList();
    } finally {
      this.isFinalizing = false;
    }
  }

  private renderStepper(): string {
    const labels = this.adaptSource
      ? ['Account', 'Bookings', 'Budget', 'Prefs', 'Apply']
      : ['Account', 'Trip Input', 'Budget', 'Vibes', 'Create'];
    const user = this.opts.getCurrentUser();
    const inferred = this.getInferred();
    const maxUnlocked = getMaxUnlockedStep(this.draft, user, inferred);

    return (
      '<ol class="wizard-stepper" aria-label="Trip setup steps">' +
      labels
        .map((label, idx) => {
          const stepNum = (idx + 1) as WizardStep;
          const active = this.draft.step === stepNum;
          const done = stepNum < this.draft.step && stepNum <= maxUnlocked;
          const locked = stepNum > maxUnlocked;
          const hasErr = this.showAttemptedErrors.has(stepNum) && !validateWizardStep(stepNum, this.draft, user, inferred, this.generatedPreview).valid;
          return (
            `<li class="wizard-step${active ? ' is-active' : ''}${done ? ' is-done' : ''}${locked ? ' is-locked' : ''}${hasErr ? ' is-error' : ''}">` +
              `<button type="button" class="wizard-step-btn" data-wiz-action="jump-step" data-step="${stepNum}" ${locked ? 'aria-disabled="true"' : ''} aria-current="${active ? 'step' : 'false'}">` +
                `<span class="wizard-step-dot">${done ? '✓' : locked ? '🔒' : stepNum}</span>` +
                `<span class="wizard-step-label">${escapeHtml(label)}</span>` +
              '</button>' +
            '</li>'
          );
        })
        .join('') +
      '</ol>'
    );
  }

  private renderStep1Account(): string {
    const user = this.opts.getCurrentUser();
    const resolved = this.opts.isAuthResolved() || this.authResolveTimedOut;
    const authValid = validateStep1Auth(user);

    if (!resolved && !user) {
      return (
        '<div class="wizard-section">' +
          '<div class="wizard-auth-card">' +
            '<div class="wizard-auth-spinner" aria-hidden="true"></div>' +
            '<h3>Checking Google sign-in…</h3>' +
            '<p class="wizard-muted-note m-0">Verifying your existing session before opening the planner.</p>' +
          '</div>' +
        '</div>'
      );
    }

    if (!authValid.valid) {
      const isBusy = Boolean(this.busyMsg);
      const canRedirect = Boolean(this.authError?.canRetryWithRedirect && this.opts.requestGoogleSignInRedirect);
      return (
        '<div class="wizard-section">' +
          '<div class="wizard-auth-card">' +
            '<div class="wizard-auth-icon" aria-hidden="true">G</div>' +
            `<h3>Sign in with Google to ${this.adaptSource ? 'adapt this trip' : 'plan your trip'}</h3>` +
            '<p class="wizard-muted-note">' +
              'A verified Google account is required as Step 1 so your trip is securely owned by you, synced across devices, and protected by invite-only collaboration.' +
            '</p>' +
            `<button type="button" class="btn btn-teal wizard-google-btn" data-wiz-action="google-sign-in"${isBusy ? ' disabled' : ''}>` +
              (isBusy ? 'Opening Google Sign-In…' : 'Continue with Google') +
            '</button>' +
            (canRedirect && !isBusy
              ? '<button type="button" class="btn btn-sm mt-xs" data-wiz-action="google-sign-in-redirect">Use Redirect Sign-In Instead</button>'
              : '') +
            '<ul class="wizard-auth-points">' +
              '<li>Works offline after your first sign-in</li>' +
              '<li>Only people you explicitly invite can view or edit</li>' +
              '<li>Supports bookings upload, text-only itineraries &amp; expense splits</li>' +
            '</ul>' +
          '</div>' +
        '</div>'
      );
    }

    return (
      '<div class="wizard-section">' +
        '<div class="wizard-card wizard-account-chip">' +
          '<div class="wizard-account-left">' +
            renderAvatar(user!.displayName, '#0d9488', 'md') +
            '<div class="wizard-account-meta">' +
              `<strong>${escapeHtml(user!.displayName)}</strong>` +
              `<span>${escapeHtml(user!.email || 'Verified Google Account')}</span>` +
              '<span class="wizard-verified-pill">✓ Verified Google Account</span>' +
            '</div>' +
          '</div>' +
          '<div class="wizard-account-actions">' +
            '<button type="button" class="btn btn-sm" data-wiz-action="google-switch">Switch</button>' +
            '<button type="button" class="btn btn-sm" data-wiz-action="google-sign-out">Sign Out</button>' +
          '</div>' +
        '</div>' +
        '<p class="wizard-muted-note m-0">Your account is linked as the trip organizer. Tap <strong>Next →</strong> to add bookings, paste a text-only itinerary, or enter dates and destinations.</p>' +
      '</div>'
    );
  }

  private renderTextOnlyPanel(): string {
    const rawText = this.draft.sourceText || '';
    const textErr = this.inlineNotice?.target === 'source-text' ? this.inlineNotice.message : '';
    const missing = (this.draft.textMissingFields || []).filter((k) => {
      if (k === 'title') return !this.draft.title.trim();
      if (k === 'locations') return !this.draft.manualLocations.length && !this.draft.bookings.length;
      if (k === 'startDate') return !isValidIsoDate(this.draft.startDate);
      if (k === 'endDate') return !isValidIsoDate(this.draft.endDate);
      if (k === 'budgetCap') return Number(this.draft.budgetCap) < 1000;
      if (k === 'travelers') return this.draft.travelers.length === 0;
      if (k === 'vibes') return !this.draft.preferences.vibes.length;
      return false;
    });
    const importedStops = (this.draft.importedDays || []).reduce((s, d) => s + d.stops.length, 0);

    return (
      '<div class="wizard-card">' +
        '<div class="wizard-subhead">' +
          '<span>Paste a trip prompt or day-by-day itinerary</span>' +
          `<span class="wizard-char-count tabular">${rawText.length}/${TEXT_ITINERARY_MAX_CHARS}</span>` +
        '</div>' +
        '<p class="wizard-muted-note m-0 mt-xs">Paste WhatsApp notes, a ChatGPT/email itinerary, or just a quick description. We preserve your stops and flag any missing required details.</p>' +
        '<div class="wizard-sample-chips mt-sm">' +
          '<button type="button" class="btn btn-sm" data-wiz-action="fill-sample-prompt">Try Sample Prompt</button>' +
          '<button type="button" class="btn btn-sm" data-wiz-action="fill-sample-itinerary">Try Day-by-Day Sample</button>' +
        '</div>' +
        `<textarea id="wiz-source-text" class="text-input wizard-text-box mt-sm${textErr ? ' is-invalid' : ''}" rows="6" maxlength="${TEXT_ITINERARY_MAX_CHARS}" placeholder="e.g., 5 days in Goa for 4 friends from 2027-02-12 to 2027-02-16. Budget ₹48k. Beaches, cafes & nightlife…&#10;&#10;Or paste:&#10;Day 1 - Jaipur&#10;Morning: 09:00 Hawa Mahal (₹500)&#10;Evening: Nahargarh Fort sunset" aria-invalid="${textErr ? 'true' : 'false'}">${escapeHtml(rawText)}</textarea>` +
        (textErr ? `<p class="wizard-field-error" role="alert">${escapeHtml(textErr)}</p>` : '') +
        '<div class="wizard-text-actions mt-sm">' +
          '<span class="wizard-muted-note" style="font-size:12px;">' +
            (this.aiConfigured === false
              ? 'Offline parser ready (AI key not set on this host)'
              : navigator.onLine === false
                ? 'Offline parser active (no internet)'
                : 'AI + Offline fallback ready') +
          '</span>' +
          '<button type="button" class="btn btn-teal btn-sm" data-wiz-action="parse-trip-text">Build from Text</button>' +
        '</div>' +
      '</div>' +
      (this.draft.textParseSummary
        ? '<div class="wizard-parse-summary">' +
            `<div class="wizard-parse-summary-head"><strong>${escapeHtml(this.draft.textParseSummary)}</strong><span class="wizard-source-badge">${this.draft.textParseSource === 'ai' ? 'AI Extracted' : 'Offline Parsed'}</span></div>` +
            (importedStops > 0
              ? `<p class="m-0" style="font-size:12.5px;">Preserved <strong>${(this.draft.importedDays || []).length} day(s)</strong> and <strong>${importedStops} stop(s)</strong> — they will carry straight into your tracker.</p>`
              : '') +
            (missing.length
              ? `<div class="wizard-warning-box mt-xs"><p><strong>Stop check — still needed:</strong> ${escapeHtml(missing.map((m) => MISSING_FIELD_LABELS[m] || m).join(', '))}. Fill them in below or on the next step.</p></div>`
              : '<p class="wizard-ok-note m-0 mt-xs">All key details detected! Review below and tap Next →.</p>') +
          '</div>'
        : '')
    );
  }

  private renderStep2Bookings(): string {
    const inferred = this.getInferred();
    const showErrs = this.showAttemptedErrors.has(2);
    const val = validateStep2Bookings(this.draft, inferred);
    const fe = showErrs ? val.fieldErrors : {};
    const sortedBookings = this.draft.bookings
      .slice()
      .sort((a, b) => (a.date || '').localeCompare(b.date || '') || (a.startTime || '').localeCompare(b.startTime || ''));
    const mode = this.adaptSource ? 'bookings' : (this.draft.inputMode || 'bookings');

    const bookingsPanel =
      '<div class="wizard-dropzone" id="wizard-dropzone">' +
        '<div class="wizard-dropzone-copy">' +
          '<strong>Drag &amp; drop or upload tickets, hotel vouchers or permits</strong>' +
          '<span>PDF, JPG, PNG, or WebP (max 5 MB) — saved privately on this device</span>' +
        '</div>' +
        '<label class="btn btn-teal btn-sm" for="wizard-file-input">+ Upload Files</label>' +
        '<input id="wizard-file-input" type="file" accept="image/jpeg,image/png,image/webp,application/pdf" multiple class="sr-only" />' +
      '</div>' +

      (this.uploadedDocsMeta.length
        ? '<div class="wizard-doc-chips">' +
            this.uploadedDocsMeta
              .map(
                (d) =>
                  '<span class="wizard-doc-chip">' +
                    `<span>${escapeHtml(d.name)} · ${escapeHtml(formatFileSize(d.sizeBytes))}</span>` +
                    `<button type="button" class="chip-x" data-wiz-action="remove-uploaded-doc" data-id="${escapeHtml(d.id)}" aria-label="Remove ${escapeHtml(d.name)}">×</button>` +
                  '</span>'
              )
              .join('') +
          '</div>'
        : '') +

      '<div class="wizard-paste-row">' +
        '<textarea id="wizard-paste-text" class="text-input wizard-paste-box" rows="2" placeholder="Or paste a booking confirmation snippet / email text…"></textarea>' +
        '<button type="button" class="btn btn-sm" data-wiz-action="parse-text">Extract</button>' +
      '</div>' +
      (this.inlineNotice?.target === 'paste-booking'
        ? `<p class="wizard-field-error" role="alert">${escapeHtml(this.inlineNotice.message)}</p>`
        : '');

    const hasRealBooking = this.draft.bookings.some((b) => isValidIsoDate(b.date) && Boolean(b.label || b.to || b.destination));

    return (
      '<div class="wizard-section">' +
        (!this.adaptSource
          ? '<div class="wizard-mode-tabs" role="tablist" aria-label="Planning input mode">' +
              `<button type="button" role="tab" aria-selected="${mode === 'bookings'}" class="wizard-mode-tab${mode === 'bookings' ? ' is-active' : ''}" data-wiz-action="set-input-mode" data-mode="bookings">Bookings &amp; Details</button>` +
              `<button type="button" role="tab" aria-selected="${mode === 'text'}" class="wizard-mode-tab${mode === 'text' ? ' is-active' : ''}" data-wiz-action="set-input-mode" data-mode="text">Paste Text Only</button>` +
            '</div>'
          : '') +

        (mode === 'text' ? this.renderTextOnlyPanel() : bookingsPanel) +

        '<div class="wizard-subhead">' +
          `<span>Your Bookings (${sortedBookings.length})</span>` +
          '<button type="button" class="btn btn-sm" data-wiz-action="toggle-manual-booking">' +
            (this.showManualBookingForm ? 'Close Form' : '+ Add Manually') +
          '</button>' +
        '</div>' +

        (this.showManualBookingForm ? this.renderManualBookingForm() : '') +

        (sortedBookings.length
          ? '<div class="wizard-booking-list">' +
            sortedBookings
              .map(
                (b) =>
                  '<div class="wizard-booking-card">' +
                    '<div class="wizard-booking-main">' +
                      `<span class="wizard-booking-badge">${escapeHtml(buildBookingIconLabel(b.type))}</span>` +
                      '<div class="wizard-booking-copy">' +
                        `<strong>${escapeHtml(b.from && b.to ? `${b.from} → ${b.to}` : b.label)}</strong>` +
                        '<span>' +
                          escapeHtml(
                            [
                              b.date ? formatShortDate(b.date) + (b.endDate && b.endDate !== b.date ? ` – ${formatShortDate(b.endDate)}` : '') : 'Date TBD',
                              b.startTime ? (b.endTime ? `${b.startTime}–${b.endTime}` : b.startTime) : '',
                              b.pnr ? `PNR ${b.pnr}` : '',
                              b.cost > 0 ? formatINR(b.cost) : '',
                            ]
                              .filter(Boolean)
                              .join(' · ')
                          ) +
                        '</span>' +
                      '</div>' +
                    '</div>' +
                    '<div class="wizard-booking-actions">' +
                      `<button type="button" class="btn btn-sm btn-ghost" data-wiz-action="edit-booking" data-id="${escapeHtml(b.id)}" aria-label="Edit booking">Edit</button>` +
                      `<button type="button" class="btn btn-icon btn-ghost" data-wiz-action="remove-booking" data-id="${escapeHtml(b.id)}" aria-label="Remove booking">×</button>` +
                    '</div>' +
                  '</div>'
              )
              .join('') +
            '</div>'
          : '<p class="wizard-muted-note m-0">No bookings yet — add a booking above, <strong>or</strong> fill in Trip Name and valid Dates below.</p>') +

        (fe['bookings'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(fe['bookings'])}</p>` : '') +

        '<div class="wizard-card mt-xs">' +
          '<div class="wizard-grid-2">' +
            '<div class="form-field span-2">' +
              `<label for="wiz-trip-title">Trip Name ${hasRealBooking ? '<span class="opt-tag">(optional with booking)</span>' : '<span class="req-star" aria-hidden="true">*</span>'}</label>` +
              `<input id="wiz-trip-title" type="text" class="text-input${fe['wiz-trip-title'] ? ' is-invalid' : ''}" maxlength="100" placeholder="e.g., Jaipur & Udaipur Getaway" value="${escapeHtml(this.draft.title)}" aria-invalid="${fe['wiz-trip-title'] ? 'true' : 'false'}" />` +
              (fe['wiz-trip-title'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(fe['wiz-trip-title'])}</p>` : '') +
            '</div>' +
            '<div class="form-field">' +
              `<label for="wiz-start-date">Start Date ${hasRealBooking ? '' : '<span class="req-star" aria-hidden="true">*</span>'}</label>` +
              `<input id="wiz-start-date" type="date" class="text-input${fe['wiz-start-date'] ? ' is-invalid' : ''}" value="${escapeHtml(this.draft.startDate)}" aria-invalid="${fe['wiz-start-date'] ? 'true' : 'false'}" />` +
              (fe['wiz-start-date'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(fe['wiz-start-date'])}</p>` : '') +
            '</div>' +
            '<div class="form-field">' +
              `<label for="wiz-end-date">Return Date ${hasRealBooking ? '' : '<span class="req-star" aria-hidden="true">*</span>'}</label>` +
              `<input id="wiz-end-date" type="date" class="text-input${fe['wiz-end-date'] ? ' is-invalid' : ''}" value="${escapeHtml(this.draft.endDate)}" aria-invalid="${fe['wiz-end-date'] ? 'true' : 'false'}" />` +
              (fe['wiz-end-date'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(fe['wiz-end-date'])}</p>` : '') +
            '</div>' +
            '<div class="form-field span-2">' +
              '<label for="wiz-dest-input">Destinations (for multi-location routes)</label>' +
              (this.draft.manualLocations.length
                ? '<div class="wizard-dest-chips mb-xs">' +
                    this.draft.manualLocations
                      .map(
                        (loc, idx) =>
                          '<span class="wizard-dest-chip">' +
                            `<span>${idx > 0 ? '→ ' : ''}${escapeHtml(loc)}</span>` +
                            `<button type="button" class="chip-x" data-wiz-action="remove-dest" data-idx="${idx}" aria-label="Remove ${escapeHtml(loc)}">×</button>` +
                          '</span>'
                      )
                      .join('') +
                  '</div>'
                : '') +
              '<div class="wizard-add-traveler-row">' +
                `<input id="wiz-dest-input" type="text" class="text-input${fe['wiz-dest-input'] ? ' is-invalid' : ''}" placeholder="Add city (e.g., Jaipur, Udaipur) and press Add" />` +
                '<button type="button" class="btn btn-sm" data-wiz-action="add-dest">+ Add</button>' +
              '</div>' +
              (fe['wiz-dest-input'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(fe['wiz-dest-input'])}</p>` : '') +
            '</div>' +
          '</div>' +

          '<div class="wizard-inferred-bar" id="wizard-inferred-bar">' +
            this.renderInferredBarContent(inferred) +
          '</div>' +

          (inferred.transferWarnings.length
            ? `<div class="wizard-warning-box">${inferred.transferWarnings.map((w) => `<p>${escapeHtml(w)}</p>`).join('')}</div>`
            : '') +
        '</div>' +
      '</div>'
    );
  }

  private renderInferredBarContent(inferred: ReturnType<typeof inferDateRangeAndLegs>): string {
    const hasLegNames = inferred.legs.length && inferred.legs[0].name !== 'Main Destination';
    return (
      `<strong>Detected route:</strong> ${escapeHtml(hasLegNames ? inferred.legs.map((l) => `${l.name} (${l.endDay - l.startDay + 1}D)`).join(' → ') : 'Add a booking or destination')}` +
      (isValidIsoDate(this.draft.startDate) && isValidIsoDate(this.draft.endDate) && this.draft.endDate >= this.draft.startDate
        ? `<span class="tabular"> · ${escapeHtml(formatDateRangeLabel(inferred.startDate, inferred.endDate, inferred.totalDays))}</span>`
        : '')
    );
  }

  private renderManualBookingForm(): string {
    const editing = this.editingBookingId
      ? this.draft.bookings.find((b) => b.id === this.editingBookingId) || null
      : null;
    const bType = editing?.type || 'flight';
    const isStay = bType === 'stay';
    const e = this.bookingFormErrors;

    return (
      '<form class="wizard-manual-form" data-wiz-manual-form novalidate>' +
        `<div class="wizard-subhead mb-xs"><span>${editing ? 'Edit Booking' : 'Add Booking'}</span></div>` +
        '<div class="wizard-grid-2">' +
          '<div class="form-field">' +
            '<label for="wb-type">Type</label>' +
            '<select id="wb-type" class="form-select">' +
              (['flight', 'stay', 'train', 'bus', 'ferry', 'cab', 'permit', 'activity'] as BookingType[])
                .map((t) => `<option value="${t}"${bType === t ? ' selected' : ''}>${escapeHtml(buildBookingIconLabel(t))}</option>`)
                .join('') +
            '</select>' +
          '</div>' +
          '<div class="form-field">' +
            `<label for="wb-label">${isStay ? 'Property / Hotel Name *' : 'Name / Airline / Operator *'}</label>` +
            `<input id="wb-label" type="text" class="text-input${e['wb-label'] ? ' is-invalid' : ''}" placeholder="${isStay ? 'e.g., Taj Lakeview' : 'e.g., IndiGo 6E 204'}" value="${escapeHtml(editing?.label || '')}" />` +
            (e['wb-label'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(e['wb-label'])}</p>` : '') +
          '</div>' +
          '<div class="form-field">' +
            `<label for="wb-from">${isStay ? 'Area / Landmark (optional)' : 'From (optional)'}</label>` +
            `<input id="wb-from" type="text" class="text-input" placeholder="${isStay ? 'e.g., Lake Pichola' : 'e.g., DEL'}" value="${escapeHtml(editing?.from || '')}" />` +
          '</div>' +
          '<div class="form-field">' +
            `<label for="wb-to">${isStay ? 'City / Destination *' : 'To / City / Destination'}</label>` +
            `<input id="wb-to" type="text" class="text-input${e['wb-to'] ? ' is-invalid' : ''}" placeholder="e.g., Jaipur" value="${escapeHtml(editing?.to || editing?.destination || '')}" />` +
            (e['wb-to'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(e['wb-to'])}</p>` : '') +
          '</div>' +
          '<div class="form-field">' +
            `<label for="wb-date">${isStay ? 'Check-in Date *' : 'Date *'}</label>` +
            `<input id="wb-date" type="date" class="text-input${e['wb-date'] ? ' is-invalid' : ''}" value="${escapeHtml(editing?.date || this.draft.startDate || addDaysIso(todayIsoDate(), 14))}" />` +
            (e['wb-date'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(e['wb-date'])}</p>` : '') +
          '</div>' +
          '<div class="form-field">' +
            `<label for="wb-end-date">${isStay ? 'Check-out Date' : 'End Date (optional)'}</label>` +
            `<input id="wb-end-date" type="date" class="text-input${e['wb-end-date'] ? ' is-invalid' : ''}" value="${escapeHtml(editing?.endDate || '')}" />` +
            (e['wb-end-date'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(e['wb-end-date'])}</p>` : '') +
          '</div>' +
          '<div class="form-field">' +
            '<label for="wb-start-time">Start Time (optional)</label>' +
            `<input id="wb-start-time" type="time" class="text-input${e['wb-start-time'] ? ' is-invalid' : ''}" value="${escapeHtml(editing?.startTime || '')}" />` +
            (e['wb-start-time'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(e['wb-start-time'])}</p>` : '') +
          '</div>' +
          '<div class="form-field">' +
            '<label for="wb-end-time">End Time (optional)</label>' +
            `<input id="wb-end-time" type="time" class="text-input${e['wb-end-time'] ? ' is-invalid' : ''}" value="${escapeHtml(editing?.endTime || '')}" />` +
            (e['wb-end-time'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(e['wb-end-time'])}</p>` : '') +
          '</div>' +
          '<div class="form-field">' +
            '<label for="wb-pnr">PNR / Booking Ref</label>' +
            `<input id="wb-pnr" type="text" class="text-input" placeholder="e.g., ABC123" value="${escapeHtml(editing?.pnr || '')}" />` +
          '</div>' +
          '<div class="form-field">' +
            '<label for="wb-cost">Total Cost (₹)</label>' +
            `<input id="wb-cost" type="number" min="0" step="100" class="text-input tabular${e['wb-cost'] ? ' is-invalid' : ''}" placeholder="0" value="${editing?.cost || ''}" />` +
            (e['wb-cost'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(e['wb-cost'])}</p>` : '') +
          '</div>' +
        '</div>' +
        '<div class="wizard-manual-actions">' +
          `<label class="wizard-inline-check"><input id="wb-prepaid" type="checkbox"${editing ? (editing.prepaid ? ' checked' : '') : ' checked'} /> Already paid online</label>` +
          '<div style="display:flex;gap:6px;">' +
            '<button type="button" class="btn btn-sm" data-wiz-action="cancel-manual-booking">Cancel</button>' +
            `<button type="submit" class="btn btn-sm btn-teal">${editing ? 'Save Changes' : 'Add Booking'}</button>` +
          '</div>' +
        '</div>' +
      '</form>'
    );
  }

  private renderStep3BudgetGroup(): string {
    const inferred = this.getInferred();
    const minNeeded = Math.max(1000, inferred.bookedTotal);
    const suggestedCap = Math.max(
      minNeeded,
      inferred.bookedTotal + inferred.totalDays * Math.max(1, this.draft.travelers.length) * 2500
    );
    const cap = Number(this.draft.budgetCap) || 0;
    const bookedPct = cap > 0 ? Math.min(100, Math.round((inferred.bookedTotal / cap) * 100)) : 0;
    const remaining = Math.max(0, cap - inferred.bookedTotal);
    const perPerson = Math.round(cap / Math.max(1, this.draft.travelers.length));
    const showErrs = this.showAttemptedErrors.has(3);
    const val = validateStep3BudgetGroup(this.draft, inferred);
    const fe = showErrs ? val.fieldErrors : {};
    const underBooked = inferred.bookedTotal > 0 && cap < inferred.bookedTotal;
    const user = this.opts.getCurrentUser();

    return (
      '<div class="wizard-section">' +
        '<div class="wizard-card">' +
          '<h3 class="wizard-card-title">Budget (in ₹ INR)</h3>' +
          `<p class="wizard-muted-note m-0">Booked so far: <strong class="tabular">${escapeHtml(formatINR(inferred.bookedTotal))}</strong> across ${inferred.totalDays} days (${this.draft.travelers.length} ${this.draft.travelers.length === 1 ? 'person' : 'people'}).</p>` +
          '<div class="wizard-budget-meter mt-sm" aria-hidden="true">' +
            `<div class="wizard-budget-booked${underBooked ? ' is-over' : ''}" style="width:${bookedPct}%"></div>` +
          '</div>' +
          '<div class="wizard-budget-meta tabular">' +
            `<span>Booked: <strong>${escapeHtml(formatINR(inferred.bookedTotal))}</strong></span>` +
            `<span>Left for trip: <strong>${escapeHtml(formatINR(remaining))}</strong></span>` +
            `<span>Per person: <strong>${escapeHtml(formatINR(perPerson))}</strong></span>` +
          '</div>' +
          '<div class="wizard-grid-2 mt-sm">' +
            '<div class="form-field">' +
              '<label for="wiz-budget-cap">Total Trip Budget Cap (₹) <span class="req-star" aria-hidden="true">*</span></label>' +
              `<input id="wiz-budget-cap" type="number" min="1000" step="500" class="text-input tabular${fe['wiz-budget-cap'] || underBooked ? ' is-invalid' : ''}" value="${escapeHtml(String(this.draft.budgetCap))}" aria-invalid="${fe['wiz-budget-cap'] || underBooked ? 'true' : 'false'}" />` +
              (fe['wiz-budget-cap'] || underBooked
                ? `<p class="wizard-field-error" role="alert">${escapeHtml(fe['wiz-budget-cap'] || `Budget cap is below already-booked total (${formatINR(inferred.bookedTotal)}). Raise it to continue.`)}</p>`
                : '') +
            '</div>' +
            '<div class="form-field">' +
              '<label for="wiz-cash-buffer">Extra Cash Buffer (₹)</label>' +
              `<input id="wiz-cash-buffer" type="number" min="0" step="500" class="text-input tabular${fe['wiz-cash-buffer'] ? ' is-invalid' : ''}" value="${escapeHtml(this.draft.cashBuffer)}" />` +
              (fe['wiz-cash-buffer'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(fe['wiz-cash-buffer'])}</p>` : '') +
            '</div>' +
          '</div>' +
          '<div class="wizard-chip-row mt-sm">' +
            (inferred.bookedTotal > 0
              ? `<button type="button" class="btn btn-sm" data-wiz-action="set-budget" data-val="${minNeeded}">Minimum: ${escapeHtml(formatINR(minNeeded))}</button>`
              : '') +
            `<button type="button" class="btn btn-sm" data-wiz-action="set-budget" data-val="${suggestedCap}">Suggested: ${escapeHtml(formatINR(suggestedCap))}</button>` +
            `<button type="button" class="btn btn-sm" data-wiz-action="set-budget" data-val="${Math.round(suggestedCap * 1.25)}">Comfortable: ${escapeHtml(formatINR(Math.round(suggestedCap * 1.25)))}</button>` +
          '</div>' +
          '<label class="wizard-inline-check mt-md">' +
            `<input id="wiz-cash-heavy" type="checkbox"${this.draft.hasCashHeavyLeg ? ' checked' : ''} /> ` +
            'Includes islands, mountains, or low-ATM areas (remind me to carry cash)' +
          '</label>' +
        '</div>' +

        '<div class="wizard-card">' +
          '<div class="wizard-subhead">' +
            '<h3 class="wizard-card-title m-0">Who is going? <span class="req-star" aria-hidden="true">*</span></h3>' +
            `<span class="wizard-char-count tabular">${this.draft.travelers.length} confirmed${(this.draft.pendingInviteEmails?.length || 0) > 0 ? ` · ${this.draft.pendingInviteEmails!.length} pending` : ''} / ${MAX_GROUP_MEMBERS}</span>` +
          '</div>' +
          '<p class="wizard-muted-note m-0 mt-xs">Add friends by their Google email — names alone cannot be verified. Invitees stay <strong>Pending</strong> until they confirm and join with Google.</p>' +
          '<div class="wizard-traveler-list mt-sm">' +
            this.draft.travelers
              .map(
                (t, idx) =>
                  '<div class="wizard-traveler-chip">' +
                    renderAvatar(t.name, t.color) +
                    `<span>${escapeHtml(t.name)}${user && (t.uid === user.uid || idx === 0) ? ' <span class="me-pill">You · Verified</span>' : t.uid ? ' <span class="me-pill">Verified</span>' : ' <span class="guest-pill">Legacy</span>'}</span>` +
                    (this.draft.travelers.length > 1 && idx > 0
                      ? `<button type="button" class="chip-x" data-wiz-action="remove-traveler" data-id="${escapeHtml(t.id)}" aria-label="Remove ${escapeHtml(t.name)}">×</button>`
                      : '') +
                  '</div>'
              )
              .join('') +
            (this.draft.pendingInviteEmails || [])
              .map(
                (em) =>
                  '<div class="wizard-traveler-chip">' +
                    renderAvatar(em, '#64748b') +
                    `<span>${escapeHtml(em)} <span class="invite-status-pill is-pending">Pending</span></span>` +
                    `<button type="button" class="chip-x" data-wiz-action="remove-pending-email" data-email="${escapeHtml(em)}" aria-label="Cancel invite for ${escapeHtml(em)}">×</button>` +
                  '</div>'
              )
              .join('') +
          '</div>' +
          '<form class="wizard-add-traveler-row mt-sm" data-wiz-traveler-form novalidate>' +
            '<input id="wiz-invite-email" type="email" list="wiz-suggested-emails" class="text-input" maxlength="320" autocomplete="email" placeholder="Invite by Google email (e.g., friend@gmail.com)…" />' +
            '<datalist id="wiz-suggested-emails">' +
              (user
                ? loadSuggestedEmails(this.opts.storage, user.uid)
                    .filter((em) => em !== normalizeInviteEmail(user.email || '') && !(this.draft.pendingInviteEmails || []).includes(em))
                    .map((em) => `<option value="${escapeHtml(em)}"></option>`)
                    .join('')
                : '') +
            '</datalist>' +
            '<button type="submit" class="btn btn-sm btn-teal">+ Invite</button>' +
          '</form>' +
          (() => {
            if (!user) return '';
            const myEmail = normalizeInviteEmail(user.email || '');
            const added = new Set(this.draft.pendingInviteEmails || []);
            const suggestions = loadSuggestedEmails(this.opts.storage, user.uid)
              .filter((em) => em !== myEmail && !added.has(em))
              .slice(0, 6);
            if (!suggestions.length) return '';
            return (
              '<div class="wizard-chip-row mt-xs">' +
                '<span class="wizard-muted-note" style="font-size:12px;">Suggested:</span>' +
                suggestions
                  .map(
                    (em) =>
                      `<button type="button" class="btn btn-sm" data-wiz-action="add-suggested-email" data-email="${escapeHtml(em)}">+ ${escapeHtml(em)}</button>`
                  )
                  .join('') +
              '</div>'
            );
          })() +
          (this.inlineNotice?.target === 'traveler'
            ? `<p class="wizard-field-error" role="alert">${escapeHtml(this.inlineNotice.message)}</p>`
            : fe['wiz-invite-email']
              ? `<p class="wizard-field-error" role="alert">${escapeHtml(fe['wiz-invite-email'])}</p>`
              : fe['wiz-traveler-name']
                ? `<p class="wizard-field-error" role="alert">${escapeHtml(fe['wiz-traveler-name'])}</p>`
                : '') +
        '</div>' +
      '</div>'
    );
  }

  private renderStep4Preferences(): string {
    const inferred = this.getInferred();
    const vibes = new Set(this.draft.preferences.vibes);
    const pace = this.draft.preferences.pace;
    const showErrs = this.showAttemptedErrors.has(4);
    const val = validateStep4Preferences(this.draft);
    const fe = showErrs ? val.fieldErrors : {};
    const perLegNotes = this.draft.preferences.perLegNotes || {};

    return (
      '<div class="wizard-section">' +
        '<div class="wizard-card">' +
          '<div class="wizard-subhead">' +
            '<h3 class="wizard-card-title m-0">What vibe do you want? <span class="req-star" aria-hidden="true">*</span></h3>' +
            `<span class="wizard-char-count tabular">${vibes.size} selected (min 1)</span>` +
          '</div>' +
          '<div class="wizard-chip-row mt-sm">' +
            VIBE_OPTIONS.map(
              (v) =>
                `<button type="button" class="filter-pill${vibes.has(v.id) ? ' is-active' : ''}" data-wiz-action="toggle-vibe" data-vibe="${v.id}" aria-pressed="${vibes.has(v.id)}">${escapeHtml(v.label)}</button>`
            ).join('') +
          '</div>' +
          (fe['wiz-vibes'] ? `<p class="wizard-field-error mt-xs" role="alert">${escapeHtml(fe['wiz-vibes'])}</p>` : '') +

          '<div class="wizard-subhead mt-md"><span>Trip Pace <span class="req-star" aria-hidden="true">*</span></span></div>' +
          '<div class="wizard-pace-grid mt-xs">' +
            PACE_OPTIONS.map(
              (p) =>
                `<button type="button" class="wizard-pace-card${pace === p.id ? ' is-active' : ''}" data-wiz-action="set-pace" data-pace="${p.id}" aria-pressed="${pace === p.id}">` +
                  `<strong>${escapeHtml(p.label)}</strong>` +
                  `<span>${escapeHtml(p.desc)}</span>` +
                '</button>'
            ).join('') +
          '</div>' +
        '</div>' +

        '<div class="wizard-card">' +
          '<div class="form-field">' +
            '<div class="wizard-subhead"><label for="wiz-must-dos" class="m-0">Specific places or things to do</label><span class="wizard-char-count tabular" id="wiz-must-count">' + this.draft.preferences.mustDos.length + '/1200</span></div>' +
            `<textarea id="wiz-must-dos" class="text-input" rows="3" maxlength="1200" placeholder="e.g., Sunrise at Hawa Mahal, sunset boat ride on Lake Pichola, try local cafes…">${escapeHtml(this.draft.preferences.mustDos)}</textarea>` +
          '</div>' +
          '<div class="form-field mt-sm">' +
            '<div class="wizard-subhead"><label for="wiz-constraints" class="m-0">Rules, closures, or constraints</label><span class="wizard-char-count tabular" id="wiz-con-count">' + this.draft.preferences.constraints.length + '/800</span></div>' +
            `<textarea id="wiz-constraints" class="text-input" rows="2" maxlength="800" placeholder="e.g., Vegetarian only, avoid Mondays for palace museum, strict 15 kg baggage limit…">${escapeHtml(this.draft.preferences.constraints)}</textarea>` +
          '</div>' +
        '</div>' +

        (inferred.legs.length > 1
          ? '<div class="wizard-card">' +
              '<h3 class="wizard-card-title">Notes per destination (optional)</h3>' +
              '<div class="wizard-leg-notes-list mt-xs">' +
                inferred.legs
                  .map(
                    (l) =>
                      '<div class="form-field">' +
                        `<label for="wiz-leg-note-${escapeHtml(l.id)}">${escapeHtml(l.name)} (Days ${l.startDay}–${l.endDay})</label>` +
                        `<input id="wiz-leg-note-${escapeHtml(l.id)}" data-wiz-leg-note="${escapeHtml(l.name)}" type="text" class="text-input" maxlength="240" placeholder="Specific vibe, area, or plans for ${escapeHtml(l.name)}…" value="${escapeHtml(perLegNotes[l.name] || '')}" />` +
                      '</div>'
                  )
                  .join('') +
              '</div>' +
            '</div>'
          : '') +
      '</div>'
    );
  }

  private renderStep5Review(): string {
    const inferred = this.getInferred();
    const preview = this.generatedPreview;
    const hasImportedStops = Boolean(this.draft.importedDays?.some((d) => d.stops.length > 0));
    const displayTitle = this.draft.title || inferred.legs.map((l) => l.name).join(' & ');

    const summaryCard =
      '<div class="wizard-card">' +
        '<div class="wizard-subhead">' +
          `<h3 class="wizard-card-title m-0">${escapeHtml(displayTitle)}</h3>` +
          '<button type="button" class="inline-disclosure-btn" data-wiz-action="jump-step" data-step="2">Edit</button>' +
        '</div>' +
        '<div class="wizard-summary-grid mt-sm">' +
          `<div><span class="wizard-sum-k">Route</span><strong>${escapeHtml(inferred.legs.map((l) => l.name).join(' → '))}</strong></div>` +
          `<div><span class="wizard-sum-k">Dates</span><strong>${escapeHtml(formatDateRangeLabel(inferred.startDate, inferred.endDate, inferred.totalDays))}</strong></div>` +
          `<div><span class="wizard-sum-k">Budget</span><strong>${escapeHtml(formatINR(this.draft.budgetCap))}</strong></div>` +
          `<div><span class="wizard-sum-k">Group</span><strong>${this.draft.travelers.length} confirmed${(this.draft.pendingInviteEmails?.length || 0) > 0 ? ` · ${this.draft.pendingInviteEmails!.length} pending invite${this.draft.pendingInviteEmails!.length === 1 ? '' : 's'}` : ''} · ${escapeHtml(this.draft.preferences.pace)}</strong></div>` +
        '</div>' +
      '</div>';

    if (!preview) {
      const aiAvailable = this.aiConfigured !== false && navigator.onLine !== false;
      return (
        '<div class="wizard-section">' +
          summaryCard +
          '<div class="wizard-card wizard-gen-card">' +
            '<h3>Generate your Trip Tracker</h3>' +
            '<p class="wizard-muted-note">' +
              (hasImportedStops
                ? 'We found day-by-day stops from your pasted text. Build immediately to keep all your stops, or enrich them with AI.'
                : 'Build full stop recommendations & rules with AI, or create a clean offline tracker immediately.') +
            '</p>' +
            '<div class="wizard-gen-actions">' +
              (this.adaptSource
                ? '<button type="button" class="btn btn-teal" data-wiz-action="generate-offline">Preview Adapted Plan</button>'
                : hasImportedStops
                  ? '<button type="button" class="btn btn-teal" data-wiz-action="generate-offline">Build from Imported Text</button>' +
                    (aiAvailable ? '<button type="button" class="btn" data-wiz-action="generate-ai">Enrich with AI</button>' : '')
                  : (aiAvailable
                      ? '<button type="button" class="btn btn-teal" data-wiz-action="generate-ai">Generate with AI</button>' +
                        '<button type="button" class="btn" data-wiz-action="generate-offline">Build Offline Template</button>'
                      : '<button type="button" class="btn btn-teal" data-wiz-action="generate-offline">Build Offline Template</button>')) +
            '</div>' +
            (this.aiConfigured === false && !this.adaptSource
              ? '<p class="wizard-muted-note mt-sm m-0" style="font-size:12px;">AI generation is not configured on this host — Offline Template &amp; Text Parser work immediately.</p>'
              : '') +
          '</div>' +
        '</div>'
      );
    }

    const totalChecklist = preview.phaseChecklists.reduce(
      (sum, p) => sum + p.groups.reduce((gs, g) => gs + g.items.length, 0),
      0
    );

    return (
      '<div class="wizard-section">' +
        '<div class="wizard-card">' +
          '<div class="wizard-subhead">' +
            `<h3 class="wizard-card-title m-0">${escapeHtml(preview.title)}</h3>` +
            `<span class="wizard-source-badge">${escapeHtml(this.generatedSourceLabel || 'Ready')}</span>` +
          '</div>' +
          `<p class="wizard-muted-note m-0 mt-xs">${escapeHtml(preview.dateLabel)} · ${preview.legs.map((l) => escapeHtml(l.name)).join(' → ')} · ${totalChecklist} checklist items · ${preview.rules.length} rules</p>` +
          '<div class="wizard-preview-days mt-md">' +
            preview.days
              .map(
                (d) =>
                  '<div class="wizard-preview-day">' +
                    `<strong>Day ${d.day} · ${escapeHtml(d.shortDate)} (${escapeHtml(d.region)})</strong>` +
                    `<span>${d.stops.length} stop${d.stops.length === 1 ? '' : 's'}${d.stops.length ? ` — ${escapeHtml(d.stops.slice(0, 2).map((s) => s.title).join(', '))}${d.stops.length > 2 ? '…' : ''}` : ''}</span>` +
                  '</div>'
              )
              .join('') +
          '</div>' +
          (!this.adaptSource
            ? '<div class="wizard-gen-actions mt-md">' +
                (this.aiConfigured !== false && navigator.onLine !== false
                  ? '<button type="button" class="btn btn-sm" data-wiz-action="generate-ai">Regenerate with AI</button>'
                  : '') +
                '<button type="button" class="btn btn-sm" data-wiz-action="generate-offline">Rebuild Offline</button>' +
              '</div>'
            : '') +
        '</div>' +
      '</div>'
    );
  }

  private renderFooter(): string {
    const user = this.opts.getCurrentUser();
    const inferred = this.getInferred();
    const stepVal = validateWizardStep(this.draft.step, this.draft, user, inferred, this.generatedPreview);
    const blockersLine = !stepVal.valid && stepVal.blockers.length
      ? `<div class="wizard-blocker-line" id="wizard-blocker-line">Required to continue: ${escapeHtml(stepVal.blockers.slice(0, 3).join(' · '))}${stepVal.blockers.length > 3 ? ` +${stepVal.blockers.length - 3}` : ''}</div>`
      : '';

    const primaryBtn =
      this.draft.step < 5
        ? `<button type="button" class="btn btn-sm btn-teal${!stepVal.valid ? ' is-gated' : ''}" id="wizard-next-btn" data-wiz-action="next-step"${this.draft.step === 1 && !stepVal.valid ? ' disabled' : ''}>Next →</button>`
        : this.generatedPreview
          ? '<button type="button" class="btn btn-sm btn-teal" data-wiz-action="finalize-trip">' +
            (this.adaptSource ? 'Apply Updates' : 'Create Trip Tracker') +
            '</button>'
          : '';

    return (
      '<div class="wizard-footer-wrap">' +
        blockersLine +
        '<div class="wizard-footer">' +
          (this.draft.step > 1
            ? '<button type="button" class="btn btn-sm" data-wiz-action="prev-step">← Back</button>'
            : '<button type="button" class="btn btn-sm" data-wiz-action="close">Cancel</button>') +
          primaryBtn +
        '</div>' +
      '</div>'
    );
  }

  private render(): void {
    if (!this.bodyEl) return;
    const titleEl = document.getElementById('trip-wizard-title');
    if (titleEl) titleEl.textContent = this.adaptSource ? 'Adapt Trip Bookings' : 'Plan a New Trip';

    let content = '';
    if (this.draft.step === 1) content = this.renderStep1Account();
    else if (this.draft.step === 2) content = this.renderStep2Bookings();
    else if (this.draft.step === 3) content = this.renderStep3BudgetGroup();
    else if (this.draft.step === 4) content = this.renderStep4Preferences();
    else content = this.renderStep5Review();

    const resumeBanner =
      this.resumedDraftBanner && !this.adaptSource
        ? '<div class="wizard-resume-bar">' +
            '<span>Resumed your saved draft.</span>' +
            '<button type="button" class="inline-disclosure-btn" data-wiz-action="start-fresh">Start Fresh</button>' +
          '</div>'
        : '';

    this.bodyEl.innerHTML =
      this.renderStepper() +
      resumeBanner +
      (this.busyMsg ? `<div class="wizard-busy-bar" role="status">${escapeHtml(this.busyMsg)}</div>` : '') +
      (this.errorMsg ? `<div class="wizard-error-bar" role="alert">${escapeHtml(this.errorMsg)}</div>` : '') +
      content +
      this.renderFooter();
  }

  private updateLiveStatusOnly(): void {
    const blockerContainer = document.getElementById('wizard-blocker-line');
    const nextBtn = document.getElementById('wizard-next-btn');
    const inferredBar = document.getElementById('wizard-inferred-bar');
    const inferred = this.getInferred();
    if (inferredBar && this.draft.step === 2) {
      inferredBar.innerHTML = this.renderInferredBarContent(inferred);
    }
    const stepVal = validateWizardStep(this.draft.step, this.draft, this.opts.getCurrentUser(), inferred, this.generatedPreview);
    if (nextBtn) {
      nextBtn.classList.toggle('is-gated', !stepVal.valid);
    }
    if (blockerContainer) {
      if (stepVal.valid) {
        blockerContainer.remove();
      } else {
        blockerContainer.textContent = `Required to continue: ${stepVal.blockers.slice(0, 3).join(' · ')}`;
      }
    }
  }

  private scrollTop(): void {
    const sheet = this.modal?.querySelector('.wizard-sheet') as HTMLElement | null;
    if (sheet) sheet.scrollTop = 0;
  }

  private focusFirstInvalidField(fieldErrors: Record<string, string>): void {
    const firstKey = Object.keys(fieldErrors)[0];
    if (!firstKey) return;
    const el = document.getElementById(firstKey);
    if (el) {
      el.focus({ preventScroll: false });
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  private syncStepInputsToDraft(): void {
    if (this.draft.step === 2) {
      const sourceTa = document.getElementById('wiz-source-text') as HTMLTextAreaElement | null;
      const titleInput = document.getElementById('wiz-trip-title') as HTMLInputElement | null;
      const startInput = document.getElementById('wiz-start-date') as HTMLInputElement | null;
      const endInput = document.getElementById('wiz-end-date') as HTMLInputElement | null;
      if (sourceTa) this.draft.sourceText = sourceTa.value;
      if (titleInput) this.draft.title = titleInput.value.trim();
      if (startInput) this.draft.startDate = startInput.value;
      if (endInput) this.draft.endDate = endInput.value;
    } else if (this.draft.step === 3) {
      const capInput = document.getElementById('wiz-budget-cap') as HTMLInputElement | null;
      const bufInput = document.getElementById('wiz-cash-buffer') as HTMLInputElement | null;
      const cashCb = document.getElementById('wiz-cash-heavy') as HTMLInputElement | null;
      if (capInput) this.draft.budgetCap = capInput.value === '' ? 0 : Math.round(Number(capInput.value));
      if (bufInput) this.draft.cashBuffer = bufInput.value === '' ? '0' : String(Math.round(Number(bufInput.value)));
      if (cashCb) this.draft.hasCashHeavyLeg = cashCb.checked;
    } else if (this.draft.step === 4) {
      const mustDos = document.getElementById('wiz-must-dos') as HTMLTextAreaElement | null;
      const constraints = document.getElementById('wiz-constraints') as HTMLTextAreaElement | null;
      if (mustDos) this.draft.preferences.mustDos = mustDos.value;
      if (constraints) this.draft.preferences.constraints = constraints.value;
      const legInputs = Array.from(document.querySelectorAll<HTMLInputElement>('[data-wiz-leg-note]'));
      if (legInputs.length) {
        const nextNotes: Record<string, string> = { ...(this.draft.preferences.perLegNotes || {}) };
        for (const inp of legInputs) {
          const legName = inp.getAttribute('data-wiz-leg-note') || '';
          const v = inp.value.trim();
          if (legName) {
            if (v) nextNotes[legName] = v;
            else delete nextNotes[legName];
          }
        }
        this.draft.preferences.perLegNotes = nextNotes;
      }
    }
    this.persistDraft();
  }

  private addDestinationsFromInput(): void {
    const inp = document.getElementById('wiz-dest-input') as HTMLInputElement | null;
    if (!inp) return;
    const parts = inp.value
      .split(/[,→]+|->/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!parts.length) return;
    for (const p of parts) {
      if (this.draft.manualLocations.length >= 12) break;
      if (!this.draft.manualLocations.some((l) => l.toLowerCase() === p.toLowerCase())) {
        this.draft.manualLocations.push(p.slice(0, 60));
      }
    }
    inp.value = '';
    this.persistDraft();
    this.render();
    document.getElementById('wiz-dest-input')?.focus();
  }

  private wireEvents(): void {
    document.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement | null)?.closest('[data-wiz-action]') as HTMLElement | null;
      if (!btn || !this.modal?.contains(btn)) return;
      const action = btn.getAttribute('data-wiz-action');

      if (action === 'close') {
        this.close();
        return;
      }
      if (action === 'start-fresh') {
        void this.cleanupOrphanDraftDocs();
        this.draft = createEmptyDraft(this.opts.getCurrentUser(), this.draft.inputMode || 'bookings');
        if (validateStep1Auth(this.opts.getCurrentUser()).valid) this.draft.step = 2;
        this.resumedDraftBanner = false;
        this.showAttemptedErrors.clear();
        this.errorMsg = '';
        this.persistDraft();
        this.render();
        return;
      }
      if (action === 'google-sign-in') {
        if (this.busyMsg) return;
        this.advanceAfterSignIn = true;
        this.errorMsg = '';
        this.authError = null;
        this.busyMsg = 'Opening Google Sign-In…';
        // Invoke requestGoogleSignIn synchronously BEFORE re-rendering/awaiting so popup user activation is preserved
        const signInPromise = this.opts.requestGoogleSignIn();
        this.render();
        void signInPromise
          .then((res) => {
            this.busyMsg = '';
            if (res.ok) {
              this.authError = null;
              const user = this.opts.getCurrentUser();
              if (user && validateStep1Auth(user).valid) {
                this.syncUserToDraft(user);
                this.draft.step = 2;
                this.advanceAfterSignIn = false;
                this.errorMsg = '';
                this.persistDraft();
              }
            } else if (res.error) {
              this.authError = res.error;
              this.errorMsg = res.error.isCancellation ? '' : res.error.message;
            }
            this.render();
          })
          .catch(() => {
            this.busyMsg = '';
            this.errorMsg = 'Could not open Google Sign-In. Check your connection or ad blocker and try again.';
            this.render();
          });
        return;
      }
      if (action === 'google-sign-in-redirect') {
        if (this.busyMsg || !this.opts.requestGoogleSignInRedirect) return;
        this.advanceAfterSignIn = true;
        this.errorMsg = '';
        this.busyMsg = 'Redirecting to Google Sign-In…';
        const redirectPromise = this.opts.requestGoogleSignInRedirect();
        this.render();
        void redirectPromise
          .then((res) => {
            if (!res.ok && res.error) {
              this.busyMsg = '';
              this.authError = res.error;
              this.errorMsg = res.error.isCancellation ? '' : res.error.message;
              this.render();
            }
          })
          .catch(() => {
            this.busyMsg = '';
            this.errorMsg = 'Could not start redirect sign-in. Please try again.';
            this.render();
          });
        return;
      }
      if (action === 'google-sign-out') {
        if (this.busyMsg) return;
        this.advanceAfterSignIn = false;
        this.errorMsg = '';
        this.authError = null;
        void this.opts.requestGoogleSignOut().then(() => {
          this.render();
        });
        return;
      }
      if (action === 'google-switch') {
        if (this.busyMsg) return;
        this.advanceAfterSignIn = false;
        this.errorMsg = '';
        this.busyMsg = 'Opening Google account chooser…';
        // Call sign-in directly (provider has prompt: 'select_account') without signing out first
        const switchPromise = this.opts.requestGoogleSignIn();
        this.render();
        void switchPromise
          .then((res) => {
            this.busyMsg = '';
            if (res.ok) {
              this.authError = null;
              const user = this.opts.getCurrentUser();
              if (user && validateStep1Auth(user).valid) {
                this.syncUserToDraft(user);
                this.persistDraft();
              }
            } else if (res.error && !res.error.isCancellation) {
              this.authError = res.error;
              this.errorMsg = res.error.message;
            }
            this.render();
          })
          .catch(() => {
            this.busyMsg = '';
            this.errorMsg = 'Could not switch Google account right now.';
            this.render();
          });
        return;
      }
      if (action === 'set-input-mode') {
        this.syncStepInputsToDraft();
        this.draft.inputMode = btn.getAttribute('data-mode') === 'text' ? 'text' : 'bookings';
        this.inlineNotice = null;
        this.persistDraft();
        this.render();
        return;
      }
      if (action === 'fill-sample-prompt') {
        this.draft.sourceText = SAMPLE_PROMPT_TEXT;
        this.inlineNotice = null;
        this.persistDraft();
        this.render();
        return;
      }
      if (action === 'fill-sample-itinerary') {
        this.draft.sourceText = SAMPLE_ITINERARY_TEXT;
        this.inlineNotice = null;
        this.persistDraft();
        this.render();
        return;
      }
      if (action === 'parse-trip-text') {
        void this.handleParseTextOnlyTrip();
        return;
      }
      if (action === 'toggle-manual-booking') {
        this.syncStepInputsToDraft();
        this.editingBookingId = null;
        this.bookingFormErrors = {};
        this.showManualBookingForm = !this.showManualBookingForm;
        this.render();
        return;
      }
      if (action === 'cancel-manual-booking') {
        this.editingBookingId = null;
        this.bookingFormErrors = {};
        this.showManualBookingForm = false;
        this.render();
        return;
      }
      if (action === 'edit-booking') {
        this.syncStepInputsToDraft();
        this.editingBookingId = btn.getAttribute('data-id') || null;
        this.bookingFormErrors = {};
        this.showManualBookingForm = true;
        this.render();
        return;
      }
      if (action === 'remove-booking') {
        this.syncStepInputsToDraft();
        const id = btn.getAttribute('data-id');
        this.draft.bookings = this.draft.bookings.filter((b) => b.id !== id);
        if (this.editingBookingId === id) {
          this.editingBookingId = null;
          this.showManualBookingForm = false;
        }
        this.persistDraft();
        this.render();
        return;
      }
      if (action === 'remove-uploaded-doc') {
        const id = btn.getAttribute('data-id') || '';
        if (id) {
          void deleteVaultDocument(id).catch(() => {});
          this.draft.uploadedDocIds = this.draft.uploadedDocIds.filter((d) => d !== id);
          this.uploadedDocsMeta = this.uploadedDocsMeta.filter((d) => d.id !== id);
          this.persistDraft();
          this.render();
        }
        return;
      }
      if (action === 'add-dest') {
        this.syncStepInputsToDraft();
        this.addDestinationsFromInput();
        return;
      }
      if (action === 'remove-dest') {
        this.syncStepInputsToDraft();
        const idx = Number(btn.getAttribute('data-idx'));
        if (Number.isInteger(idx) && idx >= 0) {
          this.draft.manualLocations.splice(idx, 1);
          this.persistDraft();
          this.render();
        }
        return;
      }
      if (action === 'parse-text') {
        this.syncStepInputsToDraft();
        const ta = document.getElementById('wizard-paste-text') as HTMLTextAreaElement | null;
        void this.handleParseBookingText(ta?.value || '');
        return;
      }
      if (action === 'set-budget') {
        this.syncStepInputsToDraft();
        this.draft.budgetCap = Math.max(1000, Number(btn.getAttribute('data-val')) || 50000);
        this.persistDraft();
        this.render();
        return;
      }
      if (action === 'remove-traveler') {
        this.syncStepInputsToDraft();
        const id = btn.getAttribute('data-id');
        this.draft.travelers = this.draft.travelers.filter((t) => t.id !== id);
        this.persistDraft();
        this.render();
        return;
      }
      if (action === 'remove-pending-email') {
        this.syncStepInputsToDraft();
        const em = normalizeInviteEmail(btn.getAttribute('data-email') || '');
        if (em) {
          this.draft.pendingInviteEmails = (this.draft.pendingInviteEmails || []).filter((e) => e !== em);
          this.inlineNotice = null;
          this.persistDraft();
          this.render();
        }
        return;
      }
      if (action === 'add-suggested-email') {
        this.syncStepInputsToDraft();
        const em = btn.getAttribute('data-email') || '';
        this.queuePendingInviteEmail(em);
        return;
      }
      if (action === 'toggle-vibe') {
        this.syncStepInputsToDraft();
        const vibe = btn.getAttribute('data-vibe') || '';
        const set = new Set(this.draft.preferences.vibes);
        if (set.has(vibe)) set.delete(vibe);
        else set.add(vibe);
        this.draft.preferences.vibes = Array.from(set);
        this.persistDraft();
        this.render();
        return;
      }
      if (action === 'set-pace') {
        this.syncStepInputsToDraft();
        const pace = btn.getAttribute('data-pace') as TripPace;
        if (['relaxed', 'balanced', 'packed'].includes(pace)) this.draft.preferences.pace = pace;
        this.persistDraft();
        this.render();
        return;
      }
      if (action === 'jump-step') {
        this.syncStepInputsToDraft();
        const target = Number(btn.getAttribute('data-step')) as WizardStep;
        const user = this.opts.getCurrentUser();
        const inferred = this.getInferred();
        const maxUnlocked = getMaxUnlockedStep(this.draft, user, inferred);
        if (target >= 1 && target <= 5 && target <= maxUnlocked) {
          this.draft.step = target;
          this.errorMsg = '';
          this.persistDraft();
          this.render();
          this.scrollTop();
        } else {
          this.showAttemptedErrors.add(maxUnlocked);
          const check = validateWizardStep(maxUnlocked, this.draft, user, inferred, this.generatedPreview);
          this.errorMsg = `Complete Step ${maxUnlocked} first: ${check.blockers.join(', ')}.`;
          this.draft.step = maxUnlocked;
          this.render();
          this.focusFirstInvalidField(check.fieldErrors);
        }
        return;
      }
      if (action === 'next-step') {
        this.syncStepInputsToDraft();
        // Usability: if user pasted text in Step 2 and tapped Next without clicking "Build from Text", auto-parse it offline first
        if (
          this.draft.step === 2 &&
          this.draft.inputMode === 'text' &&
          !this.draft.textParseSummary &&
          !(this.draft.importedDays && this.draft.importedDays.length) &&
          this.draft.sourceText &&
          validateTextInput(this.draft.sourceText).valid
        ) {
          const parsed = parseTextOnlyTripOffline(this.draft.sourceText, todayIsoDate());
          this.applyParsedTextResult(parsed);
          this.opts.showToast('Extracted trip details from your text.');
        }
        const user = this.opts.getCurrentUser();
        const inferred = this.getInferred();
        const check = validateWizardStep(this.draft.step, this.draft, user, inferred, this.generatedPreview);
        if (!check.valid) {
          this.showAttemptedErrors.add(this.draft.step);
          this.errorMsg = `Please complete before continuing: ${check.blockers.join(', ')}.`;
          this.render();
          this.focusFirstInvalidField(check.fieldErrors);
          const btnEl = document.getElementById('wizard-next-btn');
          if (btnEl) {
            btnEl.classList.remove('is-shake');
            void btnEl.offsetWidth;
            btnEl.classList.add('is-shake');
          }
          return;
        }
        this.errorMsg = '';
        this.inlineNotice = null;
        if (this.draft.step < 5) {
          this.draft.step = (this.draft.step + 1) as WizardStep;
          this.generatedPreview = null;
        }
        this.persistDraft();
        this.render();
        this.scrollTop();
        return;
      }
      if (action === 'prev-step') {
        this.syncStepInputsToDraft();
        this.errorMsg = '';
        this.inlineNotice = null;
        if (this.draft.step > 1) this.draft.step = (this.draft.step - 1) as WizardStep;
        this.persistDraft();
        this.render();
        this.scrollTop();
        return;
      }
      if (action === 'generate-ai') {
        void this.runGenerate(true);
        return;
      }
      if (action === 'generate-offline') {
        void this.runGenerate(false);
        return;
      }
      if (action === 'finalize-trip') {
        void this.finalizeTrip();
        return;
      }
    });

    // Drag & drop support for booking files
    document.addEventListener('dragover', (e) => {
      const zone = (e.target as HTMLElement | null)?.closest('#wizard-dropzone');
      if (!zone) return;
      e.preventDefault();
      zone.classList.add('is-dragover');
    });
    document.addEventListener('dragleave', (e) => {
      const zone = (e.target as HTMLElement | null)?.closest('#wizard-dropzone');
      if (!zone) return;
      zone.classList.remove('is-dragover');
    });
    document.addEventListener('drop', (e) => {
      const zone = (e.target as HTMLElement | null)?.closest('#wizard-dropzone');
      if (!zone) return;
      e.preventDefault();
      zone.classList.remove('is-dragover');
      if (e.dataTransfer?.files?.length) {
        this.syncStepInputsToDraft();
        void this.handleBookingFilesUpload(e.dataTransfer.files);
      }
    });

    // Enter key in destination input adds chip instead of submitting modal
    document.addEventListener('keydown', (e) => {
      const el = e.target as HTMLInputElement | null;
      if (el?.id === 'wiz-dest-input' && e.key === 'Enter') {
        e.preventDefault();
        this.syncStepInputsToDraft();
        this.addDestinationsFromInput();
      }
    });

    document.addEventListener('input', (e) => {
      const target = e.target as HTMLInputElement | HTMLTextAreaElement | null;
      if (!target || !this.modal?.contains(target)) return;
      if (target.id === 'wiz-must-dos') {
        const c = document.getElementById('wiz-must-count');
        if (c) c.textContent = `${target.value.length}/1200`;
      } else if (target.id === 'wiz-constraints') {
        const c = document.getElementById('wiz-con-count');
        if (c) c.textContent = `${target.value.length}/800`;
      } else if (target.id === 'wiz-source-text') {
        const c = this.modal.querySelector('.wizard-char-count');
        if (c) c.textContent = `${target.value.length}/${TEXT_ITINERARY_MAX_CHARS}`;
      }
      if (['wiz-trip-title', 'wiz-start-date', 'wiz-end-date', 'wiz-budget-cap', 'wiz-cash-buffer', 'wiz-source-text'].includes(target.id)) {
        this.syncStepInputsToDraft();
        this.updateLiveStatusOnly();
      }
    });

    document.addEventListener('change', (e) => {
      const target = e.target as HTMLInputElement | null;
      if (!target || !this.modal?.contains(target)) return;
      if (target.id === 'wizard-file-input' && target.files?.length) {
        this.syncStepInputsToDraft();
        void this.handleBookingFilesUpload(target.files);
        target.value = '';
        return;
      }
      if (target.id === 'wb-type') {
        // Re-label fields when user changes booking type
        const isStay = target.value === 'stay';
        const lbl = this.modal.querySelector('label[for="wb-label"]');
        const toLbl = this.modal.querySelector('label[for="wb-to"]');
        const dtLbl = this.modal.querySelector('label[for="wb-date"]');
        const edLbl = this.modal.querySelector('label[for="wb-end-date"]');
        if (lbl) lbl.textContent = isStay ? 'Property / Hotel Name *' : 'Name / Airline / Operator *';
        if (toLbl) toLbl.textContent = isStay ? 'City / Destination *' : 'To / City / Destination';
        if (dtLbl) dtLbl.textContent = isStay ? 'Check-in Date *' : 'Date *';
        if (edLbl) edLbl.textContent = isStay ? 'Check-out Date' : 'End Date (optional)';
        return;
      }
      if (target.id === 'wiz-cash-heavy') {
        this.syncStepInputsToDraft();
        this.render();
      }
    });

    document.addEventListener('submit', (e) => {
      const form = e.target as HTMLFormElement | null;
      if (!form || !this.modal?.contains(form)) return;

      if (form.hasAttribute('data-wiz-manual-form')) {
        e.preventDefault();
        this.syncStepInputsToDraft();
        const type = ((document.getElementById('wb-type') as HTMLSelectElement | null)?.value || 'flight') as BookingType;
        const label = (document.getElementById('wb-label') as HTMLInputElement | null)?.value.trim() || '';
        const from = (document.getElementById('wb-from') as HTMLInputElement | null)?.value.trim() || '';
        const to = (document.getElementById('wb-to') as HTMLInputElement | null)?.value.trim() || '';
        const date = (document.getElementById('wb-date') as HTMLInputElement | null)?.value || '';
        const endDate = (document.getElementById('wb-end-date') as HTMLInputElement | null)?.value || '';
        const startTime = (document.getElementById('wb-start-time') as HTMLInputElement | null)?.value || '';
        const endTime = (document.getElementById('wb-end-time') as HTMLInputElement | null)?.value || '';
        const pnr = (document.getElementById('wb-pnr') as HTMLInputElement | null)?.value.trim() || '';
        const costRaw = (document.getElementById('wb-cost') as HTMLInputElement | null)?.value ?? '';
        const prepaid = (document.getElementById('wb-prepaid') as HTMLInputElement | null)?.checked ?? true;

        const check = validateBookingDraft({ type, label, from, to, destination: to, date, endDate, startTime, endTime, cost: costRaw });
        if (!check.valid) {
          this.bookingFormErrors = check.fieldErrors;
          this.render();
          this.focusFirstInvalidField(check.fieldErrors);
          return;
        }

        const clean = sanitizeBookingItem({
          id: this.editingBookingId || makeSafeId('bk'),
          type,
          label: label || (from && to ? `${from} → ${to}` : to || buildBookingIconLabel(type)),
          from,
          to,
          destination: to || label,
          date,
          endDate: endDate || undefined,
          startTime: startTime || undefined,
          endTime: endTime || undefined,
          pnr,
          cost: Number(costRaw || 0),
          prepaid,
        });
        if (clean) {
          const wasEdit = Boolean(this.editingBookingId);
          if (this.editingBookingId) {
            const idx = this.draft.bookings.findIndex((b) => b.id === this.editingBookingId);
            if (idx >= 0) this.draft.bookings[idx] = clean;
            else this.draft.bookings.push(clean);
          } else {
            this.draft.bookings.push(clean);
          }
          const inferred = this.getInferred();
          this.draft.startDate = inferred.startDate;
          this.draft.endDate = inferred.endDate;
          if (!this.draft.title.trim()) this.draft.title = inferred.legs.map((l) => l.name).join(' & ');
          this.bookingFormErrors = {};
          this.editingBookingId = null;
          this.showManualBookingForm = false;
          this.persistDraft();
          this.render();
          this.opts.showToast(wasEdit ? 'Booking updated.' : 'Booking saved.');
        }
        return;
      }

      if (form.hasAttribute('data-wiz-traveler-form')) {
        e.preventDefault();
        this.syncStepInputsToDraft();
        const input = document.getElementById('wiz-invite-email') as HTMLInputElement | null;
        this.queuePendingInviteEmail(input?.value || '');
      }
    });
  }

  private queuePendingInviteEmail(raw: string): void {
    const email = normalizeInviteEmail(raw);
    if (!email) {
      this.inlineNotice = {
        target: 'traveler',
        message: 'Enter a valid Google email address (e.g., friend@gmail.com). Friends must confirm via Google — names alone cannot be verified.',
      };
      this.render();
      document.getElementById('wiz-invite-email')?.focus();
      return;
    }
    const user = this.opts.getCurrentUser();
    const myEmail = user?.email ? normalizeInviteEmail(user.email) : null;
    if (myEmail && email === myEmail) {
      this.inlineNotice = {
        target: 'traveler',
        message: 'You are already on this trip as the verified organizer.',
      };
      this.render();
      document.getElementById('wiz-invite-email')?.focus();
      return;
    }
    const pending = this.draft.pendingInviteEmails || [];
    if (pending.includes(email)) {
      this.inlineNotice = {
        target: 'traveler',
        message: `"${email}" is already in your pending invite list.`,
      };
      this.render();
      document.getElementById('wiz-invite-email')?.focus();
      return;
    }
    if (pending.length >= MAX_GROUP_MEMBERS - 1) {
      this.inlineNotice = {
        target: 'traveler',
        message: `Maximum ${MAX_GROUP_MEMBERS - 1} collaborator invites allowed (${MAX_GROUP_MEMBERS} total Google accounts including you).`,
      };
      this.render();
      return;
    }
    this.inlineNotice = null;
    this.draft.pendingInviteEmails = [...pending, email];
    if (user?.uid) {
      saveSuggestedEmail(this.opts.storage, user.uid, email);
    }
    this.persistDraft();
    this.render();
    document.getElementById('wiz-invite-email')?.focus();
  }
}
