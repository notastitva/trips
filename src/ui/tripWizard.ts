import {
  TRAVELER_COLORS,
  VIBE_OPTIONS,
  addDaysIso,
  createTraveler,
  diffDaysIso,
  formatDateRangeLabel,
  formatShortDate,
  isValidIsoDate,
  makeSafeId,
  sanitizeBookingItem,
  sanitizeTripDefinition,
  todayIsoDate,
  type BookingType,
  type TripDefinition,
  type TripPace,
  type TripWizardDraft,
} from '../shared/tripModel.ts';
import {
  adaptTripToUpdatedBookings,
  buildOfflineTripDefinition,
  computeAdaptDiff,
  inferDateRangeAndLegs,
  type AdaptTripDiff,
} from '../shared/tripPlannerEngine.ts';
import {
  deleteVaultDocument,
  formatFileSize,
  inferVaultCategoryFromFilename,
  retagVaultDocuments,
  saveVaultDocument,
  validateVaultInput,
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
  validateBookingDraft,
  validateQuickCreate,
  validateStep1Auth,
  validateStep3BudgetGroup,
  validateTextInput,
  type WizardAuthUser,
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
  buildBookingIconSvg,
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
  getIdToken?: () => Promise<string>;
  onTripCreated: (trip: TripDefinition, isAdapt: boolean, pendingInviteEmails: string[]) => void;
  showToast: (msg: string) => void;
  refreshVaultList: () => Promise<void>;
}

type EntryMode = 'quick' | 'bookings' | 'text';
type OptionalDrawer = '' | 'budget' | 'friends' | 'style' | 'bookings';
type AdaptTab = 'bookings' | 'dates' | 'budget' | 'style';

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

const MISSING_FIELD_META: Record<string, { label: string; drawer?: OptionalDrawer; focusId?: string }> = {
  title: { label: 'Trip name', focusId: 'wiz-trip-title' },
  locations: { label: 'Destination', focusId: 'wiz-dest-input' },
  startDate: { label: 'Start date', focusId: 'wiz-start-date' },
  endDate: { label: 'Return date', focusId: 'wiz-end-date' },
  budgetCap: { label: 'Budget', drawer: 'budget', focusId: 'wiz-budget-cap' },
  travelers: { label: 'Friends', drawer: 'friends', focusId: 'wiz-invite-email' },
  vibes: { label: 'Vibe', drawer: 'style' },
};

const PACE_OPTIONS: Array<{ id: TripPace; label: string; desc: string; bars: number }> = [
  { id: 'relaxed', label: 'Relaxed', desc: '2–3 stops/day, slow mornings', bars: 2 },
  { id: 'balanced', label: 'Balanced', desc: '3–4 stops/day, steady flow', bars: 3 },
  { id: 'packed', label: 'Packed', desc: '4–6 stops/day, see it all', bars: 5 },
];

const QUICK_DURATION_DAYS = [3, 5, 7, 10] as const;

const BOOKING_TYPE_OPTIONS: BookingType[] = [
  'flight',
  'stay',
  'train',
  'bus',
  'ferry',
  'cab',
  'permit',
  'activity',
];

const GOOGLE_G_SVG =
  '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">' +
  '<path fill="currentColor" d="M21.8 10.2h-9.6v3.9h5.5c-.2 1.3-1.5 3.9-5.5 3.9-3.3 0-6-2.7-6-6.1s2.7-6.1 6-6.1c1.9 0 3.2.8 3.9 1.5l2.7-2.6C17.1 3.1 14.9 2.2 12.2 2.2 6.8 2.2 2.4 6.6 2.4 12s4.4 9.8 9.8 9.8c5.6 0 9.4-4 9.4-9.6 0-.7-.1-1.3-.2-2z"/>' +
  '</svg>';

function buildVibeIconSvg(id: string): string {
  const c =
    'width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
  switch (id) {
    case 'cafes':
      return `<svg ${c}><path d="M17 8h1a4 4 0 1 1 0 8h-1"></path><path d="M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4Z"></path><line x1="6" y1="2" x2="6" y2="4"></line><line x1="10" y1="2" x2="10" y2="4"></line></svg>`;
    case 'sunset':
      return `<svg ${c}><path d="M12 10V2"></path><path d="m4.93 10.93 1.41 1.41"></path><path d="M2 18h2"></path><path d="M20 18h2"></path><path d="m19.07 10.93-1.41 1.41"></path><path d="M22 22H2"></path><path d="M16 18a4 4 0 0 0-8 0"></path></svg>`;
    case 'heritage':
      return `<svg ${c}><path d="M3 21h18"></path><path d="M5 21V7l7-4 7 4v14"></path><path d="M9 21v-6h6v6"></path></svg>`;
    case 'nature':
      return `<svg ${c}><path d="m8 3 4 8 5-5 5 15H2L8 3z"></path></svg>`;
    case 'adventure':
      return `<svg ${c}><circle cx="12" cy="12" r="9"></circle><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"></polygon></svg>`;
    case 'scuba':
      return `<svg ${c}><path d="M2 12c2-2 4-2 6 0s4 2 6 0 4-2 6 0"></path><path d="M2 17c2-2 4-2 6 0s4 2 6 0 4-2 6 0"></path><path d="M12 3v5"></path></svg>`;
    case 'nightlife':
      return `<svg ${c}><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"></path></svg>`;
    case 'shopping':
      return `<svg ${c}><path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z"></path><line x1="3" y1="6" x2="21" y2="6"></line><path d="M16 10a4 4 0 0 1-8 0"></path></svg>`;
    case 'wellness':
      return `<svg ${c}><path d="M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.48 19 2c1 2 2 4.18 2 8 0 5.5-4.78 10-10 10Z"></path><path d="M2 21c0-3 1.85-5.36 5.08-6C9.5 14.52 12 13 13 12"></path></svg>`;
    case 'family':
      return `<svg ${c}><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M23 21v-2a4 4 0 0 0-3-3.87"></path><path d="M16 3.13a4 4 0 0 1 0 7.75"></path></svg>`;
    default:
      return '';
  }
}

function createEmptyDraft(user: WizardAuthUser | null, inputMode: 'bookings' | 'text' = 'bookings'): TripWizardDraft {
  const start = addDaysIso(todayIsoDate(), 14);
  const end = addDaysIso(start, 4);
  return {
    step: 2,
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

function formatDeltaINR(delta: number): string {
  const abs = formatINR(Math.abs(delta));
  return delta > 0 ? `+${abs}` : `−${abs}`;
}

export class TripWizardController {
  private opts: WizardControllerOptions;
  private modal: HTMLElement | null;
  private bodyEl: HTMLElement | null;
  private footerEl: HTMLElement | null;
  private draft: TripWizardDraft;
  private adaptSource: TripDefinition | null = null;
  private entryMode: EntryMode = 'quick';
  private activeDrawer: OptionalDrawer = '';
  private adaptTab: AdaptTab = 'bookings';
  private showDiffPanel = false;
  private showSnippetPaste = false;
  private manualBookingType: BookingType = 'flight';
  private showBookingMore = false;
  private busyMsg = '';
  private errorMsg = '';
  private showManualBookingForm = false;
  private editingBookingId: string | null = null;
  private bookingFormErrors: Record<string, string> = {};
  private inlineNotice: { target: string; message: string } | null = null;
  private uploadedDocsMeta: Array<{ id: string; name: string; sizeBytes: number }> = [];
  private showAttemptedErrors = false;
  private resumedDraftBanner = false;
  private aiConfigured: boolean | null = null;
  private healthChecked = false;
  private authError: AuthErrorInfo | null = null;
  private authResolveTimedOut = false;
  private authResolveTimer: ReturnType<typeof setTimeout> | null = null;
  private isFinalizing = false;

  constructor(opts: WizardControllerOptions) {
    this.opts = opts;
    this.modal = document.getElementById('trip-wizard-modal');
    this.bodyEl = document.getElementById('trip-wizard-body');
    this.footerEl = document.getElementById('trip-wizard-footer');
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
      this.errorMsg = '';
      this.persistDraft();
    }
    this.render();
  }

  public openNew(forceReset = false, initialMode?: 'bookings' | 'text'): void {
    this.adaptSource = null;
    this.busyMsg = '';
    this.errorMsg = '';
    this.authError = null;
    this.inlineNotice = null;
    this.bookingFormErrors = {};
    this.editingBookingId = null;
    this.showManualBookingForm = false;
    this.showBookingMore = false;
    this.showSnippetPaste = false;
    this.showDiffPanel = false;
    this.activeDrawer = '';
    this.showAttemptedErrors = false;
    this.resumedDraftBanner = false;

    const user = this.opts.getCurrentUser();
    const saved = loadWizardDraft(this.opts.storage);
    const sameUser = !saved?.ownerUid || !user?.uid || saved.ownerUid === user.uid;

    if (forceReset || !saved || saved.adaptTripId || !sameUser) {
      this.draft = createEmptyDraft(user, initialMode === 'text' ? 'text' : 'bookings');
      this.uploadedDocsMeta = [];
      this.entryMode = initialMode === 'text' ? 'text' : initialMode === 'bookings' ? 'bookings' : 'quick';
    } else {
      this.draft = saved;
      this.syncUserToDraft(user);
      if (initialMode === 'text') {
        this.draft.inputMode = 'text';
        this.entryMode = 'text';
      } else if (initialMode === 'bookings') {
        this.draft.inputMode = 'bookings';
        this.entryMode = saved.bookings.length ? 'bookings' : 'quick';
      } else if (saved.inputMode === 'text' && saved.sourceText?.trim()) {
        this.entryMode = 'text';
      } else if (saved.bookings.length) {
        this.entryMode = 'bookings';
      } else {
        this.entryMode = 'quick';
      }
      this.resumedDraftBanner = Boolean(
        saved.title || saved.bookings.length || saved.manualLocations.length || saved.sourceText?.trim()
      );
    }

    this.draft.step = validateStep1Auth(user).valid ? 2 : 1;
    this.persistDraft();
    this.startAuthResolveTimer();
    this.render();
    openManagedModal(this.modal);
    void this.checkAiHealth();
  }

  public openAdapt(existing: TripDefinition): void {
    this.adaptSource = existing;
    this.adaptTab = 'bookings';
    this.showDiffPanel = false;
    this.showSnippetPaste = false;
    this.busyMsg = '';
    this.errorMsg = '';
    this.authError = null;
    this.inlineNotice = null;
    this.bookingFormErrors = {};
    this.editingBookingId = null;
    this.showManualBookingForm = false;
    this.showBookingMore = false;
    this.activeDrawer = '';
    this.showAttemptedErrors = false;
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

  private buildAdaptPreview(): TripDefinition | null {
    if (!this.adaptSource) return null;
    return adaptTripToUpdatedBookings(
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
    this.busyMsg = `Reading ${fileArr.length} file${fileArr.length === 1 ? '' : 's'}…`;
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
          const aiHeaders = await this.getAiHeaders();
          if (aiHeaders) {
            const res = await fetch('./api/ai', {
              method: 'POST',
              headers: aiHeaders,
              body: JSON.stringify({ mode: 'booking_parse', document: compressed }),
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
            errors.push(errJson.error || `Saved ${file.name} offline — enter booking details below.`);
          }
          } else {
            errors.push(`Saved ${file.name} offline — sign in with Google to auto-read tickets.`);
          }
        } else {
          errors.push(`Saved ${file.name} offline — add dates below.`);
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
      this.opts.showToast(`Extracted ${addedCount} booking${addedCount === 1 ? '' : 's'}.`);
    }
    if (errors.length) this.errorMsg = errors[0];

    this.busyMsg = '';
    this.persistDraft();
    this.render();
  }

  private async getAiHeaders(): Promise<Record<string, string> | null> {
    if (!this.opts.getIdToken) return null;
    try {
      const token = await this.opts.getIdToken();
      if (!token) return null;
      return {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      };
    } catch {
      return null;
    }
  }

  private async handleParseBookingText(text: string): Promise<void> {
    if (!text.trim()) {
      this.inlineNotice = { target: 'paste-booking', message: 'Paste a flight, train, or hotel confirmation first.' };
      this.render();
      return;
    }
    this.inlineNotice = null;
    this.errorMsg = '';
    this.busyMsg = 'Extracting booking details…';
    this.render();

    try {
      const aiHeaders = await this.getAiHeaders();
      if (!aiHeaders) {
        this.errorMsg = 'Sign in with Google to auto-read snippets — try "+ Add Manually".';
        return;
      }
      const res = await fetch('./api/ai', {
        method: 'POST',
        headers: aiHeaders,
        body: JSON.stringify({ mode: 'booking_parse', text }),
      });
      const json = (await res.json().catch(() => ({}))) as { bookings?: unknown[]; error?: string };
      if (!res.ok) {
        this.errorMsg = json.error || 'Could not parse snippet — try "+ Add Manually".';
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
          this.showSnippetPaste = false;
          this.opts.showToast(`Added ${count} booking${count === 1 ? '' : 's'}.`);
        } else {
          this.errorMsg = 'No bookings detected — try adding them manually.';
        }
      }
    } catch {
      this.errorMsg = 'Offline or unavailable — add bookings manually.';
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

    if (parsed.title) this.draft.title = parsed.title;
    if (isValidIsoDate(parsed.startDate)) this.draft.startDate = parsed.startDate;
    else this.draft.startDate = '';
    if (isValidIsoDate(parsed.endDate)) this.draft.endDate = parsed.endDate;
    else this.draft.endDate = '';

    if (parsed.locations.length) this.draft.manualLocations = [...parsed.locations];
    if (parsed.bookings.length) this.draft.bookings = [...parsed.bookings];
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
          message: `Found names (${preview}) — invite them by Google email so they can join.`,
        };
      } else if (parsed.travelerCountHint > 1 || parsed.travelers.length > 1) {
        this.inlineNotice = {
          target: 'traveler',
          message: `Mentioned ${parsed.travelerCountHint || parsed.travelers.length} travelers — invite friends by Google email.`,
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
    this.syncInputsToDraft();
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
      ? 'Reading your notes with AI…'
      : 'Extracting trip details offline…';
    this.render();

    let parsed: ParsedTextTripResult | null = null;
    if (navigator.onLine !== false && this.aiConfigured !== false) {
      try {
        const aiHeaders = await this.getAiHeaders();
        if (aiHeaders) {
          const res = await fetch('./api/ai', {
            method: 'POST',
            headers: aiHeaders,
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
            this.errorMsg = `${errJson.error || 'AI parser unavailable'} — used offline parser.`;
          }
        }
      } catch {
        this.errorMsg = 'Offline — used built-in text parser.';
      }
    }

    if (!parsed) {
      parsed = parseTextOnlyTripOffline(rawText, todayIsoDate());
    }

    this.applyParsedTextResult(parsed);
    this.busyMsg = '';
    this.showAttemptedErrors = true;
    this.persistDraft();
    this.render();

    const stopCount = parsed.importedDays.reduce((sum, d) => sum + d.stops.length, 0);
    if (parsed.missingFields.length) {
      this.opts.showToast('Extracted details — tap any flagged pill to finish.');
    } else if (stopCount > 0) {
      this.opts.showToast(`Found ${parsed.importedDays.length} days & ${stopCount} stops.`);
    } else {
      this.opts.showToast('Details extracted — ready to create your trip.');
    }
  }

  private async handleCreateTrip(useAi: boolean): Promise<void> {
    if (this.isFinalizing || this.busyMsg) return;
    this.syncInputsToDraft();

    // Auto-extract pasted text if user taps Create directly without pressing Extract
    if (
      this.entryMode === 'text' &&
      !this.draft.textParseSummary &&
      !(this.draft.importedDays && this.draft.importedDays.length) &&
      this.draft.sourceText &&
      validateTextInput(this.draft.sourceText).valid
    ) {
      const parsed = parseTextOnlyTripOffline(this.draft.sourceText, todayIsoDate());
      this.applyParsedTextResult(parsed);
    }

    // Ensure safe default budget cap if user cleared it completely
    const inferred = this.getInferred();
    if (!Number.isFinite(this.draft.budgetCap) || this.draft.budgetCap <= 0) {
      this.draft.budgetCap = Math.max(50000, inferred.bookedTotal);
    }

    const user = this.opts.getCurrentUser();
    const check = validateQuickCreate(this.draft, user, inferred);
    if (!check.valid) {
      this.showAttemptedErrors = true;
      this.errorMsg = check.blockers[0] || 'Check the highlighted fields to continue.';
      if (check.fieldErrors['wiz-budget-cap'] || check.fieldErrors['wiz-cash-buffer']) {
        this.activeDrawer = 'budget';
      } else if (check.fieldErrors['wiz-invite-email']) {
        this.activeDrawer = 'friends';
      }
      this.render();
      this.focusFirstInvalidField(check.fieldErrors);
      return;
    }

    this.errorMsg = '';
    this.isFinalizing = true;
    this.busyMsg = useAi ? 'Creating your trip with AI…' : 'Setting up your trip…';
    this.render();

    try {
      let trip: TripDefinition | null = null;
      if (useAi && navigator.onLine !== false) {
        try {
          const aiHeaders = await this.getAiHeaders();
          if (aiHeaders) {
            const res = await fetch('./api/ai', {
              method: 'POST',
              headers: aiHeaders,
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
            const json = (await res.json().catch(() => ({}))) as { trip?: unknown };
            if (res.ok && json.trip) {
              trip = sanitizeTripDefinition(json.trip);
            }
          }
          if (!trip) {
            this.opts.showToast('AI unavailable — created a ready-to-edit offline trip.');
          }
        } catch {
          this.opts.showToast('Offline — created a ready-to-edit offline trip.');
        }
      }

      if (!trip) {
        trip = buildOfflineTripDefinition(this.draft);
      }

      if (this.draft.uploadedDocIds.length) {
        await retagVaultDocuments(this.draft.uploadedDocIds, trip.id).catch(() => {});
      }

      const pendingInviteEmails = (this.draft.pendingInviteEmails || [])
        .map((e) => normalizeInviteEmail(e))
        .filter((e): e is string => Boolean(e));

      saveWizardDraft(this.opts.storage, null);
      this.draft = createEmptyDraft(this.opts.getCurrentUser());
      this.uploadedDocsMeta = [];
      this.showAttemptedErrors = false;
      this.resumedDraftBanner = false;
      this.activeDrawer = '';
      this.busyMsg = '';
      this.isFinalizing = false;
      this.close();
      this.opts.onTripCreated(trip, false, pendingInviteEmails);
      void this.opts.refreshVaultList();
    } finally {
      this.busyMsg = '';
      this.isFinalizing = false;
    }
  }

  private async handleSaveAdapt(): Promise<void> {
    if (!this.adaptSource || this.isFinalizing || this.busyMsg) return;
    this.syncInputsToDraft();
    const inferred = this.getInferred();
    const user = this.opts.getCurrentUser();
    const check = validateQuickCreate(this.draft, user, inferred);
    const budgetCheck = validateStep3BudgetGroup(this.draft, inferred);
    const combinedErrors = { ...check.fieldErrors, ...budgetCheck.fieldErrors };
    if (!check.valid || !budgetCheck.valid) {
      this.showAttemptedErrors = true;
      this.errorMsg = check.blockers[0] || budgetCheck.blockers[0] || 'Fix highlighted fields before saving.';
      if (budgetCheck.fieldErrors['wiz-budget-cap'] || budgetCheck.fieldErrors['wiz-cash-buffer']) {
        this.adaptTab = 'budget';
      } else if (check.fieldErrors['wiz-trip-title'] || check.fieldErrors['wiz-start-date'] || check.fieldErrors['wiz-end-date']) {
        this.adaptTab = 'dates';
      } else if (check.fieldErrors['bookings']) {
        this.adaptTab = 'bookings';
      }
      this.render();
      this.focusFirstInvalidField(combinedErrors);
      return;
    }

    const preview = this.buildAdaptPreview();
    if (!preview) return;

    this.errorMsg = '';
    this.isFinalizing = true;
    this.busyMsg = 'Saving trip updates…';
    this.render();

    try {
      const pendingInviteEmails = (this.draft.pendingInviteEmails || [])
        .map((e) => normalizeInviteEmail(e))
        .filter((e): e is string => Boolean(e));
      this.adaptSource = null;
      this.showDiffPanel = false;
      this.busyMsg = '';
      this.isFinalizing = false;
      this.close();
      this.opts.onTripCreated(preview, true, pendingInviteEmails);
      void this.opts.refreshVaultList();
    } finally {
      this.busyMsg = '';
      this.isFinalizing = false;
    }
  }

  private renderAuthGate(): string {
    const user = this.opts.getCurrentUser();
    const resolved = this.opts.isAuthResolved() || this.authResolveTimedOut;

    if (!resolved && !user) {
      return (
        '<div class="wizard-canvas">' +
          '<div class="wizard-auth-card">' +
            '<progress class="m3-spinner wizard-auth-m3-spinner" aria-label="Checking sign-in"></progress>' +
            '<h3>Checking Google sign-in…</h3>' +
            '<p class="wizard-muted-note m-0">Verifying your session before opening the planner.</p>' +
          '</div>' +
        '</div>'
      );
    }

    const isBusy = Boolean(this.busyMsg);
    const canRedirect = Boolean(this.authError?.canRetryWithRedirect && this.opts.requestGoogleSignInRedirect);
    return (
      '<div class="wizard-canvas">' +
        '<div class="wizard-auth-card">' +
          `<div class="wizard-auth-mark" aria-hidden="true">${GOOGLE_G_SVG}</div>` +
          `<h3>Sign in to ${this.adaptSource ? 'edit this trip' : 'start planning'}</h3>` +
          '<p class="wizard-muted-note">' +
            'Use your Google account so trips sync across devices, work offline, and stay private to invited friends.' +
          '</p>' +
          (this.errorMsg ? `<div class="wizard-error-bar w-full" role="alert">${escapeHtml(this.errorMsg)}</div>` : '') +
          `<button type="button" class="btn btn-primary wizard-google-btn" data-wiz-action="google-sign-in"${isBusy ? ' disabled' : ''}>` +
            (isBusy ? '<progress class="m3-spinner" aria-hidden="true"></progress><span>Opening Google…</span>' : `${GOOGLE_G_SVG}<span>Continue with Google</span>`) +
          '</button>' +
          (canRedirect && !isBusy
            ? '<button type="button" class="btn btn-sm btn-ghost" data-wiz-action="google-sign-in-redirect">Use Redirect Sign-In Instead</button>'
            : '') +
          '<div class="wizard-auth-chips">' +
            '<span>Works offline</span>' +
            '<span>Private invites</span>' +
            '<span>Fair ₹ splits</span>' +
          '</div>' +
        '</div>' +
      '</div>'
    );
  }

  private renderDurationChips(): string {
    if (!isValidIsoDate(this.draft.startDate)) return '';
    const activeDays =
      isValidIsoDate(this.draft.endDate) && this.draft.endDate >= this.draft.startDate
        ? diffDaysIso(this.draft.startDate, this.draft.endDate) + 1
        : 0;
    return (
      '<div class="wizard-duration-row">' +
        '<span class="wizard-duration-label">Length</span>' +
        '<div class="wizard-duration-chips">' +
          QUICK_DURATION_DAYS.map(
            (d) =>
              `<button type="button" class="filter-chip${activeDays === d ? ' is-active' : ''}" data-wiz-action="set-duration" data-days="${d}" aria-pressed="${activeDays === d}">${d}D</button>`
          ).join('') +
        '</div>' +
      '</div>'
    );
  }

  private renderQuickStartCard(): string {
    const inferred = this.getInferred();
    const fe = this.showAttemptedErrors ? validateQuickCreate(this.draft, this.opts.getCurrentUser(), inferred).fieldErrors : {};
    const hasLegNames = inferred.legs.length && inferred.legs[0].name !== 'Main Destination';

    return (
      '<div class="wizard-hero-card">' +
        '<div class="form-field">' +
          '<label for="wiz-trip-title" class="wizard-big-label">Where are you heading?</label>' +
          `<input id="wiz-trip-title" type="text" class="text-input wizard-big-input${fe['wiz-trip-title'] ? ' is-invalid' : ''}" maxlength="100" placeholder="e.g., Goa weekend, Jaipur & Udaipur…" value="${escapeHtml(this.draft.title)}" aria-invalid="${fe['wiz-trip-title'] ? 'true' : 'false'}" />` +
          (fe['wiz-trip-title'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(fe['wiz-trip-title'])}</p>` : '') +
        '</div>' +

        '<div class="wizard-grid-2 mt-md">' +
          '<div class="form-field">' +
            '<label for="wiz-start-date">Start Date</label>' +
            `<input id="wiz-start-date" type="date" class="text-input${fe['wiz-start-date'] ? ' is-invalid' : ''}" value="${escapeHtml(this.draft.startDate)}" aria-invalid="${fe['wiz-start-date'] ? 'true' : 'false'}" />` +
            (fe['wiz-start-date'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(fe['wiz-start-date'])}</p>` : '') +
          '</div>' +
          '<div class="form-field">' +
            '<label for="wiz-end-date">Return Date</label>' +
            `<input id="wiz-end-date" type="date" class="text-input${fe['wiz-end-date'] ? ' is-invalid' : ''}" value="${escapeHtml(this.draft.endDate)}" aria-invalid="${fe['wiz-end-date'] ? 'true' : 'false'}" />` +
            (fe['wiz-end-date'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(fe['wiz-end-date'])}</p>` : '') +
          '</div>' +
        '</div>' +

        this.renderDurationChips() +

        '<div class="form-field mt-md">' +
          '<label for="wiz-dest-input">Cities / stops <span class="opt-tag">(optional, multi-city route)</span></label>' +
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
            `<input id="wiz-dest-input" type="text" class="text-input${fe['wiz-dest-input'] ? ' is-invalid' : ''}" placeholder="Add a city (e.g., Jaipur, Udaipur)…" />` +
            '<button type="button" class="btn btn-sm" data-wiz-action="add-dest">Add</button>' +
          '</div>' +
          (fe['wiz-dest-input'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(fe['wiz-dest-input'])}</p>` : '') +
        '</div>' +

        (hasLegNames && inferred.legs.length > 1
          ? '<div class="wizard-route-pill mt-sm">' +
              `<strong>Route:</strong> ${escapeHtml(inferred.legs.map((l) => `${l.name} (${l.endDay - l.startDay + 1}D)`).join(' → '))}` +
            '</div>'
          : '') +
      '</div>'
    );
  }

  private renderDatesAndRouteCard(): string {
    const inferred = this.getInferred();
    const fe = this.showAttemptedErrors ? validateQuickCreate(this.draft, this.opts.getCurrentUser(), inferred).fieldErrors : {};
    const hasLegNames = inferred.legs.length && inferred.legs[0].name !== 'Main Destination';

    return (
      '<div class="wizard-hero-card">' +
        '<div class="form-field">' +
          '<label for="wiz-trip-title">Trip Name</label>' +
          `<input id="wiz-trip-title" type="text" class="text-input${fe['wiz-trip-title'] ? ' is-invalid' : ''}" maxlength="100" placeholder="e.g., Jaipur & Udaipur Getaway" value="${escapeHtml(this.draft.title)}" />` +
          (fe['wiz-trip-title'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(fe['wiz-trip-title'])}</p>` : '') +
        '</div>' +
        '<div class="wizard-grid-2 mt-sm">' +
          '<div class="form-field">' +
            '<label for="wiz-start-date">Start Date</label>' +
            `<input id="wiz-start-date" type="date" class="text-input${fe['wiz-start-date'] ? ' is-invalid' : ''}" value="${escapeHtml(this.draft.startDate)}" />` +
            (fe['wiz-start-date'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(fe['wiz-start-date'])}</p>` : '') +
          '</div>' +
          '<div class="form-field">' +
            '<label for="wiz-end-date">Return Date</label>' +
            `<input id="wiz-end-date" type="date" class="text-input${fe['wiz-end-date'] ? ' is-invalid' : ''}" value="${escapeHtml(this.draft.endDate)}" />` +
            (fe['wiz-end-date'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(fe['wiz-end-date'])}</p>` : '') +
          '</div>' +
        '</div>' +
        this.renderDurationChips() +
        '<div class="form-field mt-md">' +
          '<label for="wiz-dest-input">Destinations / Legs</label>' +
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
            '<input id="wiz-dest-input" type="text" class="text-input" placeholder="Add city (e.g., Jaipur, Udaipur)…" />' +
            '<button type="button" class="btn btn-sm" data-wiz-action="add-dest">Add</button>' +
          '</div>' +
        '</div>' +
        (hasLegNames
          ? '<div class="wizard-route-pill mt-sm">' +
              `<strong>Detected route:</strong> ${escapeHtml(inferred.legs.map((l) => `${l.name} (${l.endDay - l.startDay + 1}D)`).join(' → '))}` +
              (isValidIsoDate(inferred.startDate) && isValidIsoDate(inferred.endDate)
                ? ` · ${escapeHtml(formatDateRangeLabel(inferred.startDate, inferred.endDate, inferred.totalDays))}`
                : '') +
            '</div>'
          : '') +
        (inferred.transferWarnings.length
          ? `<div class="wizard-warning-box mt-sm">${inferred.transferWarnings.map((w) => `<p>${escapeHtml(w)}</p>`).join('')}</div>`
          : '') +
      '</div>'
    );
  }

  private renderBookingsCard(compact = false): string {
    const inferred = this.getInferred();
    const sortedBookings = this.draft.bookings
      .slice()
      .sort((a, b) => (a.date || '').localeCompare(b.date || '') || (a.startTime || '').localeCompare(b.startTime || ''));

    return (
      `<div class="${compact ? 'wizard-drawer-inner' : 'wizard-hero-card'}">` +
        '<div class="wizard-dropzone" id="wizard-dropzone">' +
          '<div class="wizard-dropzone-copy">' +
            '<strong>Drop tickets, stays, or permits</strong>' +
            '<span>PDF, JPG, PNG, WebP (max 5 MB) · stored privately on this device</span>' +
          '</div>' +
          '<label class="btn btn-primary btn-sm" for="wizard-file-input">+ Upload</label>' +
          '<input id="wizard-file-input" type="file" accept="image/jpeg,image/png,image/webp,application/pdf" multiple class="sr-only" />' +
        '</div>' +

        (this.uploadedDocsMeta.length
          ? '<div class="wizard-doc-chips mt-sm">' +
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

        '<div class="wizard-bookings-toolbar mt-md">' +
          `<span class="wizard-sub-label">Bookings <span class="tabular">(${sortedBookings.length})</span></span>` +
          '<div class="wizard-bookings-toolbar-btns">' +
            `<button type="button" class="btn btn-sm btn-ghost" data-wiz-action="toggle-snippet-paste">${this.showSnippetPaste ? 'Hide paste' : 'Paste text'}</button>` +
            `<button type="button" class="btn btn-sm" data-wiz-action="toggle-manual-booking">${this.showManualBookingForm ? 'Close form' : '+ Add booking'}</button>` +
          '</div>' +
        '</div>' +

        (this.showSnippetPaste
          ? '<div class="wizard-paste-row mt-xs">' +
              '<textarea id="wizard-paste-text" class="text-input wizard-paste-box" rows="2" placeholder="Paste a flight, train, or hotel confirmation email…"></textarea>' +
              '<button type="button" class="btn btn-sm btn-primary" data-wiz-action="parse-text">Extract</button>' +
            '</div>' +
            (this.inlineNotice?.target === 'paste-booking'
              ? `<p class="wizard-field-error" role="alert">${escapeHtml(this.inlineNotice.message)}</p>`
              : '')
          : '') +

        (this.showManualBookingForm ? `<div class="mt-sm">${this.renderManualBookingForm()}</div>` : '') +

        (sortedBookings.length
          ? '<div class="wizard-booking-list mt-sm">' +
              sortedBookings
                .map((b) => {
                  const nights =
                    b.type === 'stay' && isValidIsoDate(b.date) && isValidIsoDate(b.endDate) && b.endDate! > b.date
                      ? diffDaysIso(b.date, b.endDate!)
                      : 0;
                  const meta = [
                    b.date ? formatShortDate(b.date) + (b.endDate && b.endDate !== b.date ? ` – ${formatShortDate(b.endDate)}` : '') : 'Date TBD',
                    nights > 0 ? `${nights} night${nights === 1 ? '' : 's'}` : '',
                    b.startTime ? (b.endTime ? `${b.startTime}–${b.endTime}` : b.startTime) : '',
                    b.pnr ? `PNR ${b.pnr}` : '',
                  ]
                    .filter(Boolean)
                    .join(' · ');
                  return (
                    '<div class="wizard-booking-card">' +
                      '<div class="wizard-booking-main">' +
                        `<span class="wizard-booking-icon" aria-hidden="true">${buildBookingIconSvg(b.type)}</span>` +
                        '<div class="wizard-booking-copy">' +
                          `<strong>${escapeHtml(b.from && b.to ? `${b.from} → ${b.to}` : b.label)}</strong>` +
                          `<span>${escapeHtml(meta)}</span>` +
                          (b.cost > 0 || b.prepaid
                            ? '<div class="wizard-booking-tags">' +
                                (b.cost > 0 ? `<span class="wizard-mini-pill tabular">${escapeHtml(formatINR(b.cost))}</span>` : '') +
                                (b.prepaid ? '<span class="wizard-mini-pill is-paid">Paid</span>' : '') +
                              '</div>'
                            : '') +
                        '</div>' +
                      '</div>' +
                      '<div class="wizard-booking-actions">' +
                        `<button type="button" class="btn btn-sm btn-ghost" data-wiz-action="edit-booking" data-id="${escapeHtml(b.id)}" aria-label="Edit booking">Edit</button>` +
                        `<button type="button" class="btn btn-icon btn-ghost" data-wiz-action="remove-booking" data-id="${escapeHtml(b.id)}" aria-label="Remove booking">×</button>` +
                      '</div>' +
                    '</div>'
                  );
                })
                .join('') +
            '</div>'
          : '<p class="wizard-muted-note mt-sm m-0">No bookings added yet — upload a ticket, paste a snippet, or add one manually.</p>') +

        (inferred.transferWarnings.length
          ? `<div class="wizard-warning-box mt-sm">${inferred.transferWarnings.map((w) => `<p>${escapeHtml(w)}</p>`).join('')}</div>`
          : '') +
      '</div>'
    );
  }

  private renderManualBookingForm(): string {
    const editing = this.editingBookingId
      ? this.draft.bookings.find((b) => b.id === this.editingBookingId) || null
      : null;
    const bType = editing?.type || this.manualBookingType || 'flight';
    const isStay = bType === 'stay';
    const e = this.bookingFormErrors;

    return (
      '<form class="wizard-manual-form" data-wiz-manual-form novalidate>' +
        `<div class="wizard-subhead mb-xs"><span>${editing ? 'Edit booking' : 'Add booking'}</span></div>` +
        `<input type="hidden" id="wb-type" value="${escapeHtml(bType)}" />` +
        '<div class="wizard-type-chips mb-sm" role="radiogroup" aria-label="Booking type">' +
          BOOKING_TYPE_OPTIONS.map(
            (t) =>
              `<button type="button" class="wizard-type-chip${bType === t ? ' is-active' : ''}" data-wiz-action="set-booking-type" data-type="${t}" role="radio" aria-checked="${bType === t}">` +
                buildBookingIconSvg(t) +
                `<span>${escapeHtml(buildBookingIconLabel(t).split(' / ')[0])}</span>` +
              '</button>'
          ).join('') +
        '</div>' +
        '<div class="wizard-grid-2">' +
          '<div class="form-field">' +
            `<label for="wb-label">${isStay ? 'Hotel / property *' : 'Name / airline *'}</label>` +
            `<input id="wb-label" type="text" class="text-input${e['wb-label'] ? ' is-invalid' : ''}" placeholder="${isStay ? 'e.g., Taj Lakeview' : 'e.g., IndiGo 6E 204'}" value="${escapeHtml(editing?.label || '')}" />` +
            (e['wb-label'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(e['wb-label'])}</p>` : '') +
          '</div>' +
          '<div class="form-field">' +
            `<label for="wb-to">${isStay ? 'City *' : 'To / city'}</label>` +
            `<input id="wb-to" type="text" class="text-input${e['wb-to'] ? ' is-invalid' : ''}" placeholder="e.g., Jaipur" value="${escapeHtml(editing?.to || editing?.destination || '')}" />` +
            (e['wb-to'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(e['wb-to'])}</p>` : '') +
          '</div>' +
          '<div class="form-field">' +
            `<label for="wb-date">${isStay ? 'Check-in *' : 'Date *'}</label>` +
            `<input id="wb-date" type="date" class="text-input${e['wb-date'] ? ' is-invalid' : ''}" value="${escapeHtml(editing?.date || this.draft.startDate || addDaysIso(todayIsoDate(), 14))}" />` +
            (e['wb-date'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(e['wb-date'])}</p>` : '') +
          '</div>' +
          '<div class="form-field">' +
            `<label for="wb-end-date">${isStay ? 'Check-out' : 'End date (optional)'}</label>` +
            `<input id="wb-end-date" type="date" class="text-input${e['wb-end-date'] ? ' is-invalid' : ''}" value="${escapeHtml(editing?.endDate || '')}" />` +
            (e['wb-end-date'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(e['wb-end-date'])}</p>` : '') +
          '</div>' +
        '</div>' +
        '<details class="wizard-more-details mt-sm"' + (this.showBookingMore || editing?.pnr || editing?.from || editing?.startTime || editing?.cost ? ' open' : '') + '>' +
          '<summary class="wizard-more-summary">More details (from, times, PNR, cost)</summary>' +
          '<div class="wizard-grid-2 mt-xs">' +
            '<div class="form-field">' +
              `<label for="wb-from">${isStay ? 'Area / landmark' : 'From'}</label>` +
              `<input id="wb-from" type="text" class="text-input" placeholder="${isStay ? 'e.g., Lake Pichola' : 'e.g., DEL'}" value="${escapeHtml(editing?.from || '')}" />` +
            '</div>' +
            '<div class="form-field">' +
              '<label for="wb-pnr">PNR / ref</label>' +
              `<input id="wb-pnr" type="text" class="text-input" placeholder="e.g., ABC123" value="${escapeHtml(editing?.pnr || '')}" />` +
            '</div>' +
            '<div class="form-field">' +
              '<label for="wb-start-time">Start time</label>' +
              `<input id="wb-start-time" type="time" class="text-input${e['wb-start-time'] ? ' is-invalid' : ''}" value="${escapeHtml(editing?.startTime || '')}" />` +
              (e['wb-start-time'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(e['wb-start-time'])}</p>` : '') +
            '</div>' +
            '<div class="form-field">' +
              '<label for="wb-end-time">End time</label>' +
              `<input id="wb-end-time" type="time" class="text-input${e['wb-end-time'] ? ' is-invalid' : ''}" value="${escapeHtml(editing?.endTime || '')}" />` +
              (e['wb-end-time'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(e['wb-end-time'])}</p>` : '') +
            '</div>' +
            '<div class="form-field">' +
              '<label for="wb-cost">Total cost (₹)</label>' +
              `<input id="wb-cost" type="number" min="0" step="100" class="text-input tabular${e['wb-cost'] ? ' is-invalid' : ''}" placeholder="0" value="${editing?.cost || ''}" />` +
              (e['wb-cost'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(e['wb-cost'])}</p>` : '') +
            '</div>' +
            '<div class="form-field wizard-check-align">' +
              `<label class="ui-check"><input id="wb-prepaid" type="checkbox"${editing ? (editing.prepaid ? ' checked' : '') : ' checked'} /><span>Already paid online</span></label>` +
            '</div>' +
          '</div>' +
        '</details>' +
        '<div class="wizard-manual-actions">' +
          '<button type="button" class="btn btn-sm btn-ghost" data-wiz-action="cancel-manual-booking">Cancel</button>' +
          `<button type="submit" class="btn btn-sm btn-primary">${editing ? 'Save booking' : 'Add booking'}</button>` +
        '</div>' +
      '</form>'
    );
  }

  private renderTextNotesCard(): string {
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
      '<div class="wizard-hero-card">' +
        '<div class="wizard-subhead">' +
          '<label for="wiz-source-text" class="wizard-big-label m-0">Paste notes or an itinerary</label>' +
          `<span class="wizard-char-count tabular">${rawText.length}/${TEXT_ITINERARY_MAX_CHARS}</span>` +
        '</div>' +
        '<p class="wizard-muted-note m-0 mt-xs">WhatsApp chats, email drafts, or a quick sentence — we pull out dates, stops, and budget automatically.</p>' +
        '<div class="wizard-sample-chips mt-sm">' +
          '<button type="button" class="filter-chip" data-wiz-action="fill-sample-prompt">Try prompt</button>' +
          '<button type="button" class="filter-chip" data-wiz-action="fill-sample-itinerary">Try day-by-day</button>' +
        '</div>' +
        `<textarea id="wiz-source-text" class="text-input wizard-text-box mt-sm${textErr ? ' is-invalid' : ''}" rows="5" maxlength="${TEXT_ITINERARY_MAX_CHARS}" placeholder="e.g., 5 days in Goa for 4 friends from 2027-02-12 to 2027-02-16. Budget ₹48k. Beaches, cafes & sunset spots…" aria-invalid="${textErr ? 'true' : 'false'}">${escapeHtml(rawText)}</textarea>` +
        (textErr ? `<p class="wizard-field-error" role="alert">${escapeHtml(textErr)}</p>` : '') +
        '<div class="wizard-text-actions mt-sm">' +
          '<span class="wizard-muted-note muted-note-sm">' +
            (this.aiConfigured === false
              ? 'Offline parser ready'
              : navigator.onLine === false
                ? 'Offline parser active'
                : 'AI + offline fallback ready') +
          '</span>' +
          '<button type="button" class="btn btn-sm" data-wiz-action="parse-trip-text">Extract details</button>' +
        '</div>' +
        (this.draft.textParseSummary
          ? '<div class="wizard-parse-summary mt-sm">' +
              `<div class="wizard-parse-summary-head"><strong>${escapeHtml(this.draft.textParseSummary)}</strong><span class="wizard-source-badge">${this.draft.textParseSource === 'ai' ? 'AI' : 'Offline'}</span></div>` +
              (importedStops > 0
                ? `<p class="m-0 mt-xs wizard-parse-kept-note">Kept <strong>${(this.draft.importedDays || []).length} day(s)</strong> and <strong>${importedStops} stop(s)</strong>.</p>`
                : '') +
              (missing.length
                ? '<div class="wizard-missing-chips mt-xs">' +
                    '<span class="wizard-quick-fill-label">Quick fill:</span>' +
                    missing
                      .map((m) => {
                        const meta = MISSING_FIELD_META[m] || { label: m };
                        return `<button type="button" class="filter-chip" data-wiz-action="fix-missing" data-field="${escapeHtml(m)}">+ ${escapeHtml(meta.label)}</button>`;
                      })
                      .join('') +
                  '</div>'
                : '<p class="wizard-ok-note m-0 mt-xs">All key details found — hit Create Trip below.</p>') +
            '</div>'
          : '') +
      '</div>'
    );
  }

  private renderBudgetPanel(inDrawer = false): string {
    const inferred = this.getInferred();
    const minNeeded = Math.max(1000, inferred.bookedTotal);
    const suggestedCap = Math.max(
      minNeeded,
      inferred.bookedTotal + inferred.totalDays * Math.max(1, this.draft.travelers.length) * 2500
    );
    const comfortableCap = Math.round(suggestedCap * 1.25);
    const cap = Number(this.draft.budgetCap) || 0;
    const bookedPct = cap > 0 ? Math.min(100, Math.round((inferred.bookedTotal / cap) * 100)) : 0;
    const remaining = Math.max(0, cap - inferred.bookedTotal);
    const perPerson = Math.round(cap / Math.max(1, this.draft.travelers.length));
    const underBooked = inferred.bookedTotal > 0 && cap > 0 && cap < inferred.bookedTotal;
    const fe = this.showAttemptedErrors ? validateStep3BudgetGroup(this.draft, inferred).fieldErrors : {};

    return (
      `<div class="${inDrawer ? 'wizard-drawer-inner' : 'wizard-hero-card'}">` +
        '<div class="wizard-budget-hero tabular">' +
          `<span class="wizard-budget-hero-num">${escapeHtml(formatINR(cap))}</span>` +
          `<span class="wizard-budget-hero-sub">${escapeHtml(formatINR(perPerson))} / person · ${inferred.totalDays}D</span>` +
        '</div>' +
        '<div class="wizard-budget-meter mt-xs" aria-hidden="true">' +
          `<div class="wizard-budget-booked${underBooked ? ' is-over' : ''}" style="width:${bookedPct}%"></div>` +
        '</div>' +
        '<div class="wizard-budget-meta tabular">' +
          `<span>Booked: <strong>${escapeHtml(formatINR(inferred.bookedTotal))}</strong></span>` +
          `<span>Left for trip: <strong>${escapeHtml(formatINR(remaining))}</strong></span>` +
        '</div>' +
        '<div class="wizard-grid-2 mt-sm">' +
          '<div class="form-field">' +
            '<label for="wiz-budget-cap">Trip budget cap (₹)</label>' +
            `<input id="wiz-budget-cap" type="number" min="1000" step="500" class="text-input tabular${fe['wiz-budget-cap'] || underBooked ? ' is-invalid' : ''}" value="${escapeHtml(String(this.draft.budgetCap))}" />` +
            (fe['wiz-budget-cap'] || underBooked
              ? `<p class="wizard-field-error" role="alert">${escapeHtml(fe['wiz-budget-cap'] || `Below booked total (${formatINR(inferred.bookedTotal)}).`)}</p>`
              : '') +
          '</div>' +
          '<div class="form-field">' +
            '<label for="wiz-cash-buffer">Extra cash buffer (₹)</label>' +
            `<input id="wiz-cash-buffer" type="number" min="0" step="500" class="text-input tabular${fe['wiz-cash-buffer'] ? ' is-invalid' : ''}" value="${escapeHtml(this.draft.cashBuffer)}" />` +
            (fe['wiz-cash-buffer'] ? `<p class="wizard-field-error" role="alert">${escapeHtml(fe['wiz-cash-buffer'])}</p>` : '') +
          '</div>' +
        '</div>' +
        '<div class="wizard-budget-presets mt-sm">' +
          (inferred.bookedTotal > 0
            ? `<button type="button" class="filter-chip${cap === minNeeded ? ' is-active' : ''}" data-wiz-action="set-budget" data-val="${minNeeded}">Min ${escapeHtml(formatINR(minNeeded))}</button>`
            : '') +
          `<button type="button" class="filter-chip${cap === suggestedCap ? ' is-active' : ''}" data-wiz-action="set-budget" data-val="${suggestedCap}">Suggested ${escapeHtml(formatINR(suggestedCap))}</button>` +
          `<button type="button" class="filter-chip${cap === comfortableCap ? ' is-active' : ''}" data-wiz-action="set-budget" data-val="${comfortableCap}">Comfortable ${escapeHtml(formatINR(comfortableCap))}</button>` +
        '</div>' +
        '<label class="ui-check mt-md">' +
          `<input id="wiz-cash-heavy" type="checkbox"${this.draft.hasCashHeavyLeg ? ' checked' : ''} />` +
          '<span>Low-ATM destination (remind me to carry cash)</span>' +
        '</label>' +
      '</div>'
    );
  }

  private renderFriendsPanel(inDrawer = false): string {
    const user = this.opts.getCurrentUser();
    const pending = this.draft.pendingInviteEmails || [];
    const myEmail = user?.email ? normalizeInviteEmail(user.email) : '';
    const suggestions = user
      ? loadSuggestedEmails(this.opts.storage, user.uid)
          .filter((em) => em !== myEmail && !pending.includes(em))
          .slice(0, 6)
      : [];

    return (
      `<div class="${inDrawer ? 'wizard-drawer-inner' : 'wizard-hero-card'}">` +
        '<div class="wizard-subhead">' +
          '<span class="wizard-sub-label">Who is going?</span>' +
          `<span class="wizard-char-count tabular">${this.draft.travelers.length} confirmed${pending.length ? ` · ${pending.length} pending` : ''} / ${MAX_GROUP_MEMBERS}</span>` +
        '</div>' +
        '<div class="wizard-traveler-list mt-sm">' +
          this.draft.travelers
            .map(
              (t, idx) =>
                '<div class="wizard-traveler-chip">' +
                  renderAvatar(t.name, t.color) +
                  `<span>${escapeHtml(t.name)}${user && (t.uid === user.uid || idx === 0) ? ' <span class="me-pill">You</span>' : t.uid ? ' <span class="me-pill">Verified</span>' : ' <span class="guest-pill">Legacy</span>'}</span>` +
                  (this.draft.travelers.length > 1 && idx > 0
                    ? `<button type="button" class="chip-x" data-wiz-action="remove-traveler" data-id="${escapeHtml(t.id)}" aria-label="Remove ${escapeHtml(t.name)}">×</button>`
                    : '') +
                '</div>'
            )
            .join('') +
          pending
            .map(
              (em) =>
                '<div class="wizard-traveler-chip">' +
                  renderAvatar(em, '#64748b') +
                  `<span>${escapeHtml(em)} <span class="invite-status-pill is-pending">Pending</span></span>` +
                  `<button type="button" class="chip-x" data-wiz-action="remove-pending-email" data-email="${escapeHtml(em)}" aria-label="Remove ${escapeHtml(em)}">×</button>` +
                '</div>'
            )
            .join('') +
        '</div>' +
        '<form class="wizard-add-traveler-row mt-sm" data-wiz-traveler-form novalidate>' +
          '<input id="wiz-invite-email" type="email" list="wiz-suggested-emails" class="text-input" maxlength="320" autocomplete="email" placeholder="Invite by Google email (friend@gmail.com)…" />' +
          '<datalist id="wiz-suggested-emails">' +
            suggestions.map((em) => `<option value="${escapeHtml(em)}"></option>`).join('') +
          '</datalist>' +
          '<button type="submit" class="btn btn-sm btn-primary">Invite</button>' +
        '</form>' +
        (suggestions.length
          ? '<div class="wizard-chip-row mt-xs">' +
              suggestions
                .map((em) => `<button type="button" class="filter-chip" data-wiz-action="add-suggested-email" data-email="${escapeHtml(em)}">+ ${escapeHtml(em)}</button>`)
                .join('') +
            '</div>'
          : '') +
        (this.inlineNotice?.target === 'traveler'
          ? `<p class="wizard-field-error" role="alert">${escapeHtml(this.inlineNotice.message)}</p>`
          : '') +
      '</div>'
    );
  }

  private renderStylePanel(inDrawer = false): string {
    const inferred = this.getInferred();
    const vibes = new Set(this.draft.preferences.vibes);
    const pace = this.draft.preferences.pace;
    const perLegNotes = this.draft.preferences.perLegNotes || {};

    return (
      `<div class="${inDrawer ? 'wizard-drawer-inner' : 'wizard-hero-card'}">` +
        '<div class="wizard-subhead">' +
          '<span class="wizard-sub-label">Vibes</span>' +
          `<span class="wizard-char-count tabular">${vibes.size ? `${vibes.size} picked` : 'Optional'}</span>` +
        '</div>' +
        '<div class="wizard-vibe-grid mt-xs">' +
          VIBE_OPTIONS.map(
            (v) =>
              `<button type="button" class="filter-chip wizard-vibe-chip${vibes.has(v.id) ? ' is-active' : ''}" data-wiz-action="toggle-vibe" data-vibe="${v.id}" aria-pressed="${vibes.has(v.id)}">` +
                buildVibeIconSvg(v.id) +
                `<span>${escapeHtml(v.label)}</span>` +
              '</button>'
          ).join('') +
        '</div>' +

        '<div class="wizard-subhead mt-md"><span class="wizard-sub-label">Pace</span></div>' +
        '<div class="wizard-pace-grid mt-xs">' +
          PACE_OPTIONS.map(
            (p) =>
              `<button type="button" class="wizard-pace-card${pace === p.id ? ' is-active' : ''}" data-wiz-action="set-pace" data-pace="${p.id}" aria-pressed="${pace === p.id}">` +
                '<span class="wizard-pace-bars" aria-hidden="true">' +
                  Array.from({ length: 5 }, (_, i) => `<span class="wizard-pace-bar${i < p.bars ? ' is-on' : ''}"></span>`).join('') +
                '</span>' +
                `<strong>${escapeHtml(p.label)}</strong>` +
                `<span>${escapeHtml(p.desc)}</span>` +
              '</button>'
          ).join('') +
        '</div>' +

        '<details class="wizard-more-details mt-md"' + (this.draft.preferences.mustDos || this.draft.preferences.constraints ? ' open' : '') + '>' +
          '<summary class="wizard-more-summary">Must-dos, rules &amp; city notes (optional)</summary>' +
          '<div class="form-field mt-xs">' +
            `<div class="wizard-subhead"><label for="wiz-must-dos" class="m-0">Specific places</label><span class="wizard-char-count tabular" id="wiz-must-count">${this.draft.preferences.mustDos.length}/1200</span></div>` +
            `<textarea id="wiz-must-dos" class="text-input" rows="2" maxlength="1200" placeholder="e.g., Sunset at Hawa Mahal, Lake Pichola boat ride…">${escapeHtml(this.draft.preferences.mustDos)}</textarea>` +
          '</div>' +
          '<div class="form-field mt-sm">' +
            `<div class="wizard-subhead"><label for="wiz-constraints" class="m-0">Rules or constraints</label><span class="wizard-char-count tabular" id="wiz-con-count">${this.draft.preferences.constraints.length}/800</span></div>` +
            `<textarea id="wiz-constraints" class="text-input" rows="2" maxlength="800" placeholder="e.g., Vegetarian only, avoid Mondays…">${escapeHtml(this.draft.preferences.constraints)}</textarea>` +
          '</div>' +
          (inferred.legs.length > 1
            ? '<div class="wizard-leg-notes-list mt-sm">' +
                inferred.legs
                  .map(
                    (l) =>
                      '<div class="form-field">' +
                        `<label for="wiz-leg-note-${escapeHtml(l.id)}">${escapeHtml(l.name)} (Days ${l.startDay}–${l.endDay})</label>` +
                        `<input id="wiz-leg-note-${escapeHtml(l.id)}" data-wiz-leg-note="${escapeHtml(l.name)}" type="text" class="text-input" maxlength="240" placeholder="Notes for ${escapeHtml(l.name)}…" value="${escapeHtml(perLegNotes[l.name] || '')}" />` +
                      '</div>'
                  )
                  .join('') +
              '</div>'
            : '') +
        '</details>' +
      '</div>'
    );
  }

  private renderOptionalPills(): string {
    const inferred = this.getInferred();
    const pendingCount = this.draft.pendingInviteEmails?.length || 0;
    const vibeCount = this.draft.preferences.vibes.length;
    const paceLabel = PACE_OPTIONS.find((p) => p.id === this.draft.preferences.pace)?.label || 'Balanced';
    const styleBadge = vibeCount > 0 ? `${vibeCount} vibe${vibeCount === 1 ? '' : 's'} · ${paceLabel}` : paceLabel;
    const budgetBadge = formatINR(this.draft.budgetCap || Math.max(50000, inferred.bookedTotal));

    const pills: Array<{ id: OptionalDrawer; label: string; meta: string }> = [
      { id: 'budget', label: 'Budget', meta: budgetBadge },
      { id: 'friends', label: 'Friends', meta: pendingCount > 0 ? `+${pendingCount}` : 'Solo' },
      { id: 'style', label: 'Style', meta: styleBadge },
    ];
    if (this.entryMode !== 'bookings') {
      pills.push({
        id: 'bookings',
        label: 'Bookings',
        meta: this.draft.bookings.length ? `${this.draft.bookings.length}` : 'None',
      });
    }

    return (
      '<div class="wizard-optional-section">' +
        '<span class="wizard-optional-label">Customize (optional)</span>' +
        '<div class="wizard-optional-pills">' +
          pills
            .map((p) => {
              const open = this.activeDrawer === p.id;
              return (
                `<button type="button" class="wizard-optional-pill${open ? ' is-active' : ''}" data-wiz-action="toggle-drawer" data-drawer="${p.id}" aria-expanded="${open}">` +
                  `<span>${escapeHtml(p.label)}</span>` +
                  (p.meta ? `<span class="wizard-optional-meta tabular">${escapeHtml(p.meta)}</span>` : '') +
                '</button>'
              );
            })
            .join('') +
        '</div>' +
        (this.activeDrawer
          ? '<div class="wizard-drawer-panel mt-sm">' +
              (this.activeDrawer === 'budget'
                ? this.renderBudgetPanel(true)
                : this.activeDrawer === 'friends'
                  ? this.renderFriendsPanel(true)
                  : this.activeDrawer === 'style'
                    ? this.renderStylePanel(true)
                    : this.renderBookingsCard(true)) +
            '</div>'
          : '') +
      '</div>'
    );
  }

  private renderAdaptTabs(diff: AdaptTripDiff | null): string {
    const tabs: Array<{ id: AdaptTab; label: string; changed: boolean }> = [
      {
        id: 'bookings',
        label: `Bookings (${this.draft.bookings.length})`,
        changed: Boolean(diff && (diff.addedBookings.length || diff.removedBookings.length || diff.updatedBookings.length)),
      },
      {
        id: 'dates',
        label: 'Dates & Route',
        changed: Boolean(diff && (diff.titleChanged || diff.dateRangeChanged || diff.addedLegNames.length || diff.removedLegNames.length)),
      },
      {
        id: 'budget',
        label: 'Budget',
        changed: Boolean(diff && (diff.budgetDelta !== 0 || diff.cashBufferChanged)),
      },
      {
        id: 'style',
        label: 'Style',
        changed: Boolean(diff && diff.prefsChanged),
      },
    ];

    return (
      '<div class="segmented-bar wizard-adapt-tabs" role="tablist" aria-label="Edit trip sections">' +
        tabs
          .map(
            (t) =>
              `<button type="button" role="tab" aria-selected="${this.adaptTab === t.id}" class="segmented-btn${this.adaptTab === t.id ? ' is-active' : ''}" data-wiz-action="set-adapt-tab" data-tab="${t.id}">` +
                escapeHtml(t.label) +
                (t.changed ? '<span class="wizard-tab-dot" aria-label="Modified"></span>' : '') +
              '</button>'
          )
          .join('') +
      '</div>'
    );
  }

  private renderDiffSummaryPills(diff: AdaptTripDiff): string {
    const pills: string[] = [];
    if (diff.addedBookings.length) pills.push(`<span class="wizard-diff-pill is-added">+${diff.addedBookings.length} booking${diff.addedBookings.length === 1 ? '' : 's'}</span>`);
    if (diff.updatedBookings.length) pills.push(`<span class="wizard-diff-pill is-kept">${diff.updatedBookings.length} updated</span>`);
    if (diff.removedBookings.length) pills.push(`<span class="wizard-diff-pill is-removed">−${diff.removedBookings.length} booking${diff.removedBookings.length === 1 ? '' : 's'}</span>`);
    if (diff.dayDelta !== 0) pills.push(`<span class="wizard-diff-pill is-kept">${diff.dayDelta > 0 ? `+${diff.dayDelta}` : diff.dayDelta} day${Math.abs(diff.dayDelta) === 1 ? '' : 's'}</span>`);
    if (diff.budgetDelta !== 0) pills.push(`<span class="wizard-diff-pill is-kept">Budget ${escapeHtml(formatDeltaINR(diff.budgetDelta))}</span>`);
    if (diff.preservedStopsCount > 0) pills.push(`<span class="wizard-diff-pill is-added">${diff.preservedStopsCount} stop${diff.preservedStopsCount === 1 ? '' : 's'} kept</span>`);
    if (diff.droppedStopsCount > 0) pills.push(`<span class="wizard-diff-pill is-warn">${diff.droppedStopsCount} stop${diff.droppedStopsCount === 1 ? '' : 's'} on removed dates</span>`);
    if (diff.titleChanged) pills.push('<span class="wizard-diff-pill is-kept">Renamed</span>');
    if (diff.prefsChanged) pills.push('<span class="wizard-diff-pill is-kept">Style updated</span>');
    return pills.join('');
  }

  private renderCreateSummaryText(): string {
    const inferred = this.getInferred();
    const title = this.draft.title.trim() || (inferred.legs[0]?.name !== 'Main Destination' ? inferred.legs.map((l) => l.name).join(' → ') : '');
    const datePart =
      isValidIsoDate(inferred.startDate) && isValidIsoDate(inferred.endDate) && inferred.endDate >= inferred.startDate
        ? `${inferred.totalDays}D · ${formatShortDate(inferred.startDate)}–${formatShortDate(inferred.endDate)}`
        : '';
    return [title, datePart].filter(Boolean).join(' · ') || 'Add a destination and dates';
  }

  private renderFooter(diff: AdaptTripDiff | null): string {
    const user = this.opts.getCurrentUser();
    const inferred = this.getInferred();
    const isBusy = Boolean(this.busyMsg || this.isFinalizing);

    if (this.adaptSource && diff) {
      const canSave = diff.hasChanges && !isBusy;
      return (
        '<footer class="wizard-bottom-bar">' +
          (this.showDiffPanel && diff.hasChanges
            ? '<div class="wizard-diff-panel">' +
                '<div class="wizard-diff-head">' +
                  '<strong>Summary of changes</strong>' +
                  '<button type="button" class="btn btn-sm btn-ghost" data-wiz-action="toggle-diff-panel">Hide</button>' +
                '</div>' +
                `<div class="wizard-diff-pills">${this.renderDiffSummaryPills(diff)}</div>` +
                (diff.droppedStopsCount > 0
                  ? `<p class="wizard-diff-warn m-0 mt-xs">${diff.droppedStopsCount} custom stop${diff.droppedStopsCount === 1 ? '' : 's'} sit on dates that will be removed.</p>`
                  : '') +
              '</div>'
            : '') +
          '<div class="wizard-bottom-inner">' +
            '<div class="wizard-bottom-summary">' +
              (diff.hasChanges
                ? `<div class="wizard-bottom-diff-line">${this.renderDiffSummaryPills(diff)}</div>` +
                  `<button type="button" class="inline-disclosure-btn" data-wiz-action="toggle-diff-panel">${this.showDiffPanel ? 'Hide details' : 'View changes'}</button>`
                : '<span class="wizard-muted-note wizard-no-changes-note">No changes yet</span>') +
            '</div>' +
            '<div class="wizard-bottom-actions">' +
              `<button type="button" class="btn btn-primary" data-wiz-action="save-adapt"${canSave ? '' : ' disabled'}>` +
                (isBusy ? '<progress class="m3-spinner" aria-hidden="true"></progress><span>Saving…</span>' : 'Save changes') +
              '</button>' +
            '</div>' +
          '</div>' +
        '</footer>'
      );
    }

    const aiAvailable = this.aiConfigured !== false && navigator.onLine !== false;
    const check = validateQuickCreate(this.draft, user, inferred);
    const summaryText = this.renderCreateSummaryText();

    return (
      '<footer class="wizard-bottom-bar">' +
        '<div class="wizard-bottom-inner">' +
          '<div class="wizard-bottom-summary">' +
            `<span class="wizard-bottom-live-text" id="wizard-bottom-live-text">${escapeHtml(summaryText)}</span>` +
            (!check.valid && this.showAttemptedErrors
              ? `<span class="wizard-bottom-blocker">${escapeHtml(check.blockers[0] || '')}</span>`
              : '') +
          '</div>' +
          '<div class="wizard-bottom-actions">' +
            (aiAvailable && this.entryMode !== 'text'
              ? `<button type="button" class="btn btn-sm" data-wiz-action="create-trip-ai"${isBusy ? ' disabled' : ''}>AI build</button>`
              : '') +
            `<button type="button" class="btn btn-primary" id="wizard-create-btn" data-wiz-action="create-trip"${isBusy ? ' disabled' : ''}>` +
              (isBusy ? '<progress class="m3-spinner" aria-hidden="true"></progress><span>Creating…</span>' : 'Create trip') +
            '</button>' +
          '</div>' +
        '</div>' +
      '</footer>'
    );
  }

  private renderTopbarChrome(): void {
    const titleEl = document.getElementById('trip-wizard-title');
    const subEl = document.getElementById('trip-wizard-subtitle');
    const actionsEl = document.getElementById('trip-wizard-topbar-actions');
    const progressEl = document.getElementById('trip-wizard-progress');

    const isSignedIn = validateStep1Auth(this.opts.getCurrentUser()).valid;
    if (titleEl) titleEl.textContent = this.adaptSource ? 'Edit Trip' : 'New Trip';
    if (subEl) {
      if (!isSignedIn) {
        subEl.textContent = 'Sign in with Google to keep trips private and offline-ready.';
      } else if (this.adaptSource) {
        subEl.textContent = `${this.adaptSource.title} · existing stops stay safe`;
      } else {
        subEl.textContent = 'Just the basics to start — customize anytime.';
      }
    }
    if (actionsEl) {
      const showReset =
        isSignedIn &&
        !this.adaptSource &&
        (this.resumedDraftBanner || this.draft.title || this.draft.bookings.length || this.draft.sourceText?.trim());
      actionsEl.innerHTML = showReset
        ? '<button type="button" class="btn btn-sm btn-ghost" data-wiz-action="start-fresh">Reset</button>'
        : '';
    }
    if (progressEl) {
      progressEl.classList.toggle('is-hidden', !this.busyMsg && !this.isFinalizing);
    }
  }

  private render(): void {
    if (!this.bodyEl) return;
    const prevScroll = this.bodyEl.scrollTop;
    this.renderTopbarChrome();

    const user = this.opts.getCurrentUser();
    if (!validateStep1Auth(user).valid) {
      this.bodyEl.innerHTML = this.renderAuthGate();
      if (this.footerEl) this.footerEl.innerHTML = '';
      return;
    }

    const busyBanner = this.busyMsg
      ? `<div class="wizard-busy-bar" role="status" aria-live="polite"><progress class="m3-spinner" aria-hidden="true"></progress><span>${escapeHtml(this.busyMsg)}</span></div>`
      : '';
    const errBanner = this.errorMsg
      ? `<div class="wizard-error-bar" role="alert">${escapeHtml(this.errorMsg)}</div>`
      : '';

    if (this.adaptSource) {
      const preview = this.buildAdaptPreview();
      const diff = preview ? computeAdaptDiff(this.adaptSource, preview) : null;
      const tabBody =
        this.adaptTab === 'bookings'
          ? this.renderBookingsCard(false)
          : this.adaptTab === 'dates'
            ? this.renderDatesAndRouteCard()
            : this.adaptTab === 'budget'
              ? this.renderBudgetPanel(false)
              : this.renderStylePanel(false);

      this.bodyEl.innerHTML =
        '<div class="wizard-canvas">' +
          busyBanner +
          errBanner +
          this.renderAdaptTabs(diff) +
          tabBody +
        '</div>';
      if (this.footerEl) this.footerEl.innerHTML = this.renderFooter(diff);
      this.bodyEl.scrollTop = prevScroll;
      return;
    }

    const modeTabs =
      '<div class="segmented-bar wizard-mode-bar" role="tablist" aria-label="How would you like to start?">' +
        `<button type="button" role="tab" aria-selected="${this.entryMode === 'quick'}" class="segmented-btn${this.entryMode === 'quick' ? ' is-active' : ''}" data-wiz-action="set-entry-mode" data-mode="quick">Quick start</button>` +
        `<button type="button" role="tab" aria-selected="${this.entryMode === 'bookings'}" class="segmented-btn${this.entryMode === 'bookings' ? ' is-active' : ''}" data-wiz-action="set-entry-mode" data-mode="bookings">Tickets / PDFs</button>` +
        `<button type="button" role="tab" aria-selected="${this.entryMode === 'text'}" class="segmented-btn${this.entryMode === 'text' ? ' is-active' : ''}" data-wiz-action="set-entry-mode" data-mode="text">Paste notes</button>` +
      '</div>';

    const coreCard =
      this.entryMode === 'bookings'
        ? this.renderBookingsCard(false)
        : this.entryMode === 'text'
          ? this.renderTextNotesCard()
          : this.renderQuickStartCard();

    const resumePill = this.resumedDraftBanner
      ? '<div class="wizard-resume-bar">' +
          '<span>Resumed your saved draft.</span>' +
          '<button type="button" class="inline-disclosure-btn" data-wiz-action="start-fresh">Start fresh</button>' +
        '</div>'
      : '';

    this.bodyEl.innerHTML =
      '<div class="wizard-canvas">' +
        resumePill +
        busyBanner +
        errBanner +
        modeTabs +
        coreCard +
        this.renderOptionalPills() +
      '</div>';
    if (this.footerEl) this.footerEl.innerHTML = this.renderFooter(null);
    this.bodyEl.scrollTop = prevScroll;
  }

  private updateLiveStatusOnly(): void {
    const liveEl = document.getElementById('wizard-bottom-live-text');
    if (liveEl && !this.adaptSource) {
      liveEl.textContent = this.renderCreateSummaryText();
    }
    if (this.adaptSource) {
      const saveBtn = this.modal?.querySelector<HTMLButtonElement>('[data-wiz-action="save-adapt"]');
      const preview = this.buildAdaptPreview();
      if (saveBtn && preview) {
        const diff = computeAdaptDiff(this.adaptSource, preview);
        saveBtn.disabled = !diff.hasChanges || this.isBusy();
      }
    }
    this.renderTopbarChrome();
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

  private syncInputsToDraft(): void {
    const sourceTa = document.getElementById('wiz-source-text') as HTMLTextAreaElement | null;
    const titleInput = document.getElementById('wiz-trip-title') as HTMLInputElement | null;
    const startInput = document.getElementById('wiz-start-date') as HTMLInputElement | null;
    const endInput = document.getElementById('wiz-end-date') as HTMLInputElement | null;
    const capInput = document.getElementById('wiz-budget-cap') as HTMLInputElement | null;
    const bufInput = document.getElementById('wiz-cash-buffer') as HTMLInputElement | null;
    const cashCb = document.getElementById('wiz-cash-heavy') as HTMLInputElement | null;
    const mustDos = document.getElementById('wiz-must-dos') as HTMLTextAreaElement | null;
    const constraints = document.getElementById('wiz-constraints') as HTMLTextAreaElement | null;

    if (sourceTa) this.draft.sourceText = sourceTa.value;
    if (titleInput) this.draft.title = titleInput.value.trim();
    if (startInput) this.draft.startDate = startInput.value;
    if (endInput) this.draft.endDate = endInput.value;
    if (capInput) this.draft.budgetCap = capInput.value === '' ? 0 : Math.round(Number(capInput.value));
    if (bufInput) this.draft.cashBuffer = bufInput.value === '' ? '0' : String(Math.round(Number(bufInput.value)));
    if (cashCb) this.draft.hasCashHeavyLeg = cashCb.checked;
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
    if (!this.draft.title.trim() && this.draft.manualLocations.length) {
      this.draft.title = this.draft.manualLocations.join(' & ');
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
        this.draft = createEmptyDraft(this.opts.getCurrentUser(), this.entryMode === 'text' ? 'text' : 'bookings');
        this.resumedDraftBanner = false;
        this.activeDrawer = '';
        this.showAttemptedErrors = false;
        this.errorMsg = '';
        this.inlineNotice = null;
        this.persistDraft();
        this.render();
        return;
      }
      if (action === 'google-sign-in') {
        if (this.busyMsg) return;
        this.errorMsg = '';
        this.authError = null;
        this.busyMsg = 'Opening Google Sign-In…';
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
            this.errorMsg = 'Could not open Google Sign-In. Check your connection and try again.';
            this.render();
          });
        return;
      }
      if (action === 'google-sign-in-redirect') {
        if (this.busyMsg || !this.opts.requestGoogleSignInRedirect) return;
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
      if (action === 'set-entry-mode') {
        this.syncInputsToDraft();
        const mode = btn.getAttribute('data-mode');
        this.entryMode = mode === 'bookings' ? 'bookings' : mode === 'text' ? 'text' : 'quick';
        this.draft.inputMode = this.entryMode === 'text' ? 'text' : 'bookings';
        if (this.entryMode === 'bookings' && this.activeDrawer === 'bookings') {
          this.activeDrawer = '';
        }
        this.inlineNotice = null;
        this.errorMsg = '';
        this.persistDraft();
        this.render();
        return;
      }
      if (action === 'set-adapt-tab') {
        this.syncInputsToDraft();
        const tab = btn.getAttribute('data-tab') as AdaptTab;
        if (['bookings', 'dates', 'budget', 'style'].includes(tab)) {
          this.adaptTab = tab;
          this.errorMsg = '';
          this.render();
        }
        return;
      }
      if (action === 'toggle-drawer') {
        this.syncInputsToDraft();
        const drawer = (btn.getAttribute('data-drawer') || '') as OptionalDrawer;
        this.activeDrawer = this.activeDrawer === drawer ? '' : drawer;
        this.render();
        return;
      }
      if (action === 'toggle-diff-panel') {
        this.showDiffPanel = !this.showDiffPanel;
        this.render();
        return;
      }
      if (action === 'toggle-snippet-paste') {
        this.syncInputsToDraft();
        this.showSnippetPaste = !this.showSnippetPaste;
        this.render();
        return;
      }
      if (action === 'set-duration') {
        this.syncInputsToDraft();
        const days = Math.max(1, Number(btn.getAttribute('data-days')) || 5);
        const start = isValidIsoDate(this.draft.startDate) ? this.draft.startDate : addDaysIso(todayIsoDate(), 14);
        this.draft.startDate = start;
        this.draft.endDate = addDaysIso(start, days - 1);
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
      if (action === 'fix-missing') {
        const field = btn.getAttribute('data-field') || '';
        const meta = MISSING_FIELD_META[field];
        if (!meta) return;
        if (meta.drawer) {
          this.activeDrawer = meta.drawer;
          this.render();
        } else {
          this.entryMode = 'quick';
          this.render();
        }
        if (meta.focusId) {
          setTimeout(() => document.getElementById(meta.focusId!)?.focus(), 30);
        }
        return;
      }
      if (action === 'set-booking-type') {
        const t = btn.getAttribute('data-type') as BookingType;
        if (BOOKING_TYPE_OPTIONS.includes(t)) {
          this.manualBookingType = t;
          const hidden = document.getElementById('wb-type') as HTMLInputElement | null;
          if (hidden) hidden.value = t;
          const isStay = t === 'stay';
          const lbl = this.modal.querySelector('label[for="wb-label"]');
          const toLbl = this.modal.querySelector('label[for="wb-to"]');
          const dtLbl = this.modal.querySelector('label[for="wb-date"]');
          const edLbl = this.modal.querySelector('label[for="wb-end-date"]');
          const frLbl = this.modal.querySelector('label[for="wb-from"]');
          if (lbl) lbl.textContent = isStay ? 'Hotel / property *' : 'Name / airline *';
          if (toLbl) toLbl.textContent = isStay ? 'City *' : 'To / city';
          if (dtLbl) dtLbl.textContent = isStay ? 'Check-in *' : 'Date *';
          if (edLbl) edLbl.textContent = isStay ? 'Check-out' : 'End date (optional)';
          if (frLbl) frLbl.textContent = isStay ? 'Area / landmark' : 'From';
          this.modal.querySelectorAll('.wizard-type-chip').forEach((chip) => {
            const active = chip.getAttribute('data-type') === t;
            chip.classList.toggle('is-active', active);
            chip.setAttribute('aria-checked', String(active));
          });
        }
        return;
      }
      if (action === 'toggle-manual-booking') {
        this.syncInputsToDraft();
        this.editingBookingId = null;
        this.bookingFormErrors = {};
        this.showBookingMore = false;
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
        this.syncInputsToDraft();
        const id = btn.getAttribute('data-id') || null;
        this.editingBookingId = id;
        const found = this.draft.bookings.find((b) => b.id === id);
        this.manualBookingType = found?.type || 'flight';
        this.bookingFormErrors = {};
        this.showManualBookingForm = true;
        this.render();
        return;
      }
      if (action === 'remove-booking') {
        this.syncInputsToDraft();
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
        this.syncInputsToDraft();
        this.addDestinationsFromInput();
        return;
      }
      if (action === 'remove-dest') {
        this.syncInputsToDraft();
        const idx = Number(btn.getAttribute('data-idx'));
        if (Number.isInteger(idx) && idx >= 0) {
          this.draft.manualLocations.splice(idx, 1);
          this.persistDraft();
          this.render();
        }
        return;
      }
      if (action === 'parse-text') {
        this.syncInputsToDraft();
        const ta = document.getElementById('wizard-paste-text') as HTMLTextAreaElement | null;
        void this.handleParseBookingText(ta?.value || '');
        return;
      }
      if (action === 'set-budget') {
        this.syncInputsToDraft();
        this.draft.budgetCap = Math.max(1000, Number(btn.getAttribute('data-val')) || 50000);
        this.persistDraft();
        this.render();
        return;
      }
      if (action === 'remove-traveler') {
        this.syncInputsToDraft();
        const id = btn.getAttribute('data-id');
        this.draft.travelers = this.draft.travelers.filter((t) => t.id !== id);
        this.persistDraft();
        this.render();
        return;
      }
      if (action === 'remove-pending-email') {
        this.syncInputsToDraft();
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
        this.syncInputsToDraft();
        this.queuePendingInviteEmail(btn.getAttribute('data-email') || '');
        return;
      }
      if (action === 'toggle-vibe') {
        this.syncInputsToDraft();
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
        this.syncInputsToDraft();
        const pace = btn.getAttribute('data-pace') as TripPace;
        if (['relaxed', 'balanced', 'packed'].includes(pace)) this.draft.preferences.pace = pace;
        this.persistDraft();
        this.render();
        return;
      }
      if (action === 'create-trip') {
        void this.handleCreateTrip(false);
        return;
      }
      if (action === 'create-trip-ai') {
        void this.handleCreateTrip(true);
        return;
      }
      if (action === 'save-adapt') {
        void this.handleSaveAdapt();
        return;
      }
    });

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
        this.syncInputsToDraft();
        void this.handleBookingFilesUpload(e.dataTransfer.files);
      }
    });

    document.addEventListener('keydown', (e) => {
      const el = e.target as HTMLInputElement | null;
      if (el?.id === 'wiz-dest-input' && e.key === 'Enter') {
        e.preventDefault();
        this.syncInputsToDraft();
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
      if (
        ['wiz-trip-title', 'wiz-start-date', 'wiz-end-date', 'wiz-budget-cap', 'wiz-cash-buffer', 'wiz-source-text'].includes(
          target.id
        )
      ) {
        this.syncInputsToDraft();
        this.updateLiveStatusOnly();
      }
    });

    document.addEventListener('change', (e) => {
      const target = e.target as HTMLInputElement | null;
      if (!target || !this.modal?.contains(target)) return;
      if (target.id === 'wizard-file-input' && target.files?.length) {
        this.syncInputsToDraft();
        void this.handleBookingFilesUpload(target.files);
        target.value = '';
        return;
      }
      if (target.id === 'wiz-cash-heavy') {
        this.syncInputsToDraft();
        this.render();
      }
    });

    document.addEventListener('submit', (e) => {
      const form = e.target as HTMLFormElement | null;
      if (!form || !this.modal?.contains(form)) return;

      if (form.hasAttribute('data-wiz-manual-form')) {
        e.preventDefault();
        this.syncInputsToDraft();
        const type = ((document.getElementById('wb-type') as HTMLInputElement | null)?.value || this.manualBookingType || 'flight') as BookingType;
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
          if (check.fieldErrors['wb-start-time'] || check.fieldErrors['wb-end-time'] || check.fieldErrors['wb-cost']) {
            this.showBookingMore = true;
          }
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
          this.showBookingMore = false;
          this.persistDraft();
          this.render();
          this.opts.showToast(wasEdit ? 'Booking updated.' : 'Booking added.');
        }
        return;
      }

      if (form.hasAttribute('data-wiz-traveler-form')) {
        e.preventDefault();
        this.syncInputsToDraft();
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
        message: 'Enter a valid Google email address (e.g., friend@gmail.com).',
      };
      this.render();
      document.getElementById('wiz-invite-email')?.focus();
      return;
    }
    const user = this.opts.getCurrentUser();
    const myEmail = user?.email ? normalizeInviteEmail(user.email) : null;
    if (myEmail && email === myEmail) {
      this.inlineNotice = { target: 'traveler', message: 'You are already the trip organizer.' };
      this.render();
      document.getElementById('wiz-invite-email')?.focus();
      return;
    }
    const pending = this.draft.pendingInviteEmails || [];
    if (pending.includes(email)) {
      this.inlineNotice = { target: 'traveler', message: `"${email}" is already invited.` };
      this.render();
      document.getElementById('wiz-invite-email')?.focus();
      return;
    }
    if (pending.length >= MAX_GROUP_MEMBERS - 1) {
      this.inlineNotice = { target: 'traveler', message: `Max ${MAX_GROUP_MEMBERS - 1} collaborator invites allowed.` };
      this.render();
      return;
    }
    this.inlineNotice = null;
    this.draft.pendingInviteEmails = [...pending, email];
    if (user?.uid) saveSuggestedEmail(this.opts.storage, user.uid, email);
    this.persistDraft();
    this.render();
    document.getElementById('wiz-invite-email')?.focus();
  }
}
