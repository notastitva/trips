import {
  TRAVELER_COLORS,
  VIBE_OPTIONS,
  addDaysIso,
  createTraveler,
  formatDateRangeLabel,
  formatShortDate,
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
  inferVaultCategoryFromFilename,
  retagVaultDocuments,
  saveVaultDocument,
} from '../shared/docVault.ts';
import {
  loadWizardDraft,
  saveWizardDraft,
  type StorageAdapter,
} from '../shared/tripStore.ts';
import { closeManagedModal, openManagedModal } from '../shared/modalFocus.ts';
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
  getCurrentUser: () => { uid: string; displayName: string } | null;
  onTripCreated: (trip: TripDefinition, isAdapt: boolean) => void;
  showToast: (msg: string) => void;
  refreshVaultList: () => Promise<void>;
}

function createEmptyDraft(user: { uid: string; displayName: string } | null): TripWizardDraft {
  const start = addDaysIso(todayIsoDate(), 14);
  const end = addDaysIso(start, 4);
  return {
    step: 1,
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
      vibes: ['cafes'],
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
  private busyMsg = '';
  private errorMsg = '';
  private showManualBookingForm = false;

  constructor(opts: WizardControllerOptions) {
    this.opts = opts;
    this.modal = document.getElementById('trip-wizard-modal');
    this.bodyEl = document.getElementById('trip-wizard-body');
    this.draft = loadWizardDraft(opts.storage) || createEmptyDraft(opts.getCurrentUser());
    this.wireEvents();
  }

  public openNew(forceReset = false): void {
    this.adaptSource = null;
    this.generatedPreview = null;
    this.busyMsg = '';
    this.errorMsg = '';
    if (forceReset || !loadWizardDraft(this.opts.storage) || this.draft.adaptTripId) {
      this.draft = createEmptyDraft(this.opts.getCurrentUser());
    }
    this.persistDraft();
    this.render();
    openManagedModal(this.modal);
  }

  public openAdapt(existing: TripDefinition): void {
    this.adaptSource = existing;
    this.generatedPreview = null;
    this.busyMsg = '';
    this.errorMsg = '';
    this.draft = {
      step: 1,
      adaptTripId: existing.id,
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
    this.render();
    openManagedModal(this.modal);
  }

  public close(): void {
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
      this.draft.startDate,
      this.draft.endDate,
      this.draft.hasCashHeavyLeg
    );
  }

  private async handleBookingFilesUpload(files: FileList): Promise<void> {
    if (!files.length) return;
    this.errorMsg = '';
    this.busyMsg = `Reading ${files.length} booking file${files.length === 1 ? '' : 's'}…`;
    this.render();

    let addedCount = 0;
    const targetTripId = this.adaptSource ? this.adaptSource.id : 'draft_pending';

    for (const file of Array.from(files)) {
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
        if (!this.adaptSource) this.draft.uploadedDocIds.push(docId);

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
            this.errorMsg = errJson.error || 'Saved file offline — enter booking details manually below.';
          }
        } else {
          this.errorMsg = 'Saved offline — add booking dates manually below.';
        }
      } catch (err) {
        this.errorMsg = err instanceof Error ? err.message : 'Could not read that file.';
      }
    }

    // Auto-sync date range from parsed bookings
    if (addedCount > 0) {
      const inferred = this.getInferred();
      this.draft.startDate = inferred.startDate;
      this.draft.endDate = inferred.endDate;
      if (!this.draft.title.trim()) {
        this.draft.title = inferred.legs.map((l) => l.name).join(' & ');
      }
      this.opts.showToast(`Extracted ${addedCount} booking${addedCount === 1 ? '' : 's'}!`);
    }

    this.busyMsg = '';
    this.persistDraft();
    this.render();
  }

  private async handleParseBookingText(text: string): Promise<void> {
    if (!text.trim()) {
      this.errorMsg = 'Paste a flight/train/hotel confirmation snippet first.';
      this.render();
      return;
    }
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
          budgetCap: this.draft.budgetCap,
          cashBuffer: this.draft.cashBuffer,
          hasCashHeavyLeg: this.draft.hasCashHeavyLeg,
          travelers: this.draft.travelers,
        }
      );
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
            this.busyMsg = '';
            this.render();
            return;
          }
        }
        this.errorMsg = json.error
          ? `${json.error} Built an offline tracker below so you can start right away.`
          : 'AI unavailable — built a ready-to-edit offline tracker below.';
      } catch {
        this.errorMsg = 'Offline — built a ready-to-edit offline tracker below.';
      }
    }

    this.generatedPreview = buildOfflineTripDefinition(this.draft);
    this.busyMsg = '';
    this.render();
  }

  private async finalizeTrip(): Promise<void> {
    const trip =
      this.generatedPreview ||
      (this.adaptSource
        ? adaptTripToUpdatedBookings(this.adaptSource, this.draft.bookings, this.draft.preferences, {
            title: this.draft.title || this.adaptSource.title,
            startDate: this.draft.startDate,
            endDate: this.draft.endDate,
            budgetCap: this.draft.budgetCap,
            cashBuffer: this.draft.cashBuffer,
            hasCashHeavyLeg: this.draft.hasCashHeavyLeg,
            travelers: this.draft.travelers,
          })
        : buildOfflineTripDefinition(this.draft));

    if (!this.adaptSource && this.draft.uploadedDocIds.length) {
      await retagVaultDocuments(this.draft.uploadedDocIds, trip.id).catch(() => {});
    }

    const isAdapt = Boolean(this.adaptSource);
    saveWizardDraft(this.opts.storage, null);
    this.draft = createEmptyDraft(this.opts.getCurrentUser());
    this.generatedPreview = null;
    this.adaptSource = null;

    this.close();
    this.opts.onTripCreated(trip, isAdapt);
    void this.opts.refreshVaultList();
  }

  private renderStepper(): string {
    const labels = this.adaptSource
      ? ['Bookings', 'Budget & Group', 'Preferences', 'Apply']
      : ['Bookings', 'Budget & Group', 'Things to Do', 'Create'];
    return (
      '<ol class="wizard-stepper" aria-label="Trip setup steps">' +
      labels
        .map((label, idx) => {
          const stepNum = idx + 1;
          const active = this.draft.step === stepNum;
          const done = this.draft.step > stepNum;
          return (
            `<li class="wizard-step${active ? ' is-active' : ''}${done ? ' is-done' : ''}">` +
              `<span class="wizard-step-dot">${done ? '✓' : stepNum}</span>` +
              `<span class="wizard-step-label">${escapeHtml(label)}</span>` +
            '</li>'
          );
        })
        .join('') +
      '</ol>'
    );
  }

  private renderStep1(): string {
    const inferred = this.getInferred();
    const sortedBookings = this.draft.bookings
      .slice()
      .sort((a, b) => (a.date || '').localeCompare(b.date || '') || (a.startTime || '').localeCompare(b.startTime || ''));

    return (
      '<div class="wizard-section">' +
        '<div class="wizard-dropzone">' +
          '<div class="wizard-dropzone-copy">' +
            '<strong>Upload tickets, hotel vouchers or permits</strong>' +
            '<span>PDF, JPG, PNG, or WebP — saved privately on this phone &amp; parsed automatically</span>' +
          '</div>' +
          '<label class="btn btn-teal btn-sm" for="wizard-file-input">+ Upload Files</label>' +
          '<input id="wizard-file-input" type="file" accept="image/jpeg,image/png,image/webp,application/pdf" multiple class="sr-only" />' +
        '</div>' +

        '<div class="wizard-paste-row">' +
          '<textarea id="wizard-paste-text" class="text-input wizard-paste-box" rows="2" placeholder="Or paste booking confirmation text / email snippet…"></textarea>' +
          '<button type="button" class="btn btn-sm" data-wiz-action="parse-text">Extract</button>' +
        '</div>' +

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
                    `<button type="button" class="btn btn-sm" data-wiz-action="remove-booking" data-id="${escapeHtml(b.id)}" aria-label="Remove booking">×</button>` +
                  '</div>'
              )
              .join('') +
            '</div>'
          : '<p class="wizard-muted-note">No bookings added yet — upload a ticket, add one manually, or just enter your dates and destinations below.</p>') +

        '<div class="wizard-card mt-md">' +
          '<div class="wizard-grid-2">' +
            '<div class="form-field span-2">' +
              '<label for="wiz-trip-title">Trip Name</label>' +
              `<input id="wiz-trip-title" type="text" class="text-input" maxlength="100" placeholder="e.g., Jaipur & Udaipur Getaway" value="${escapeHtml(this.draft.title)}" />` +
            '</div>' +
            '<div class="form-field">' +
              '<label for="wiz-start-date">Start Date</label>' +
              `<input id="wiz-start-date" type="date" class="text-input" value="${escapeHtml(this.draft.startDate)}" />` +
            '</div>' +
            '<div class="form-field">' +
              '<label for="wiz-end-date">Return Date</label>' +
              `<input id="wiz-end-date" type="date" class="text-input" value="${escapeHtml(this.draft.endDate)}" />` +
            '</div>' +
            '<div class="form-field span-2">' +
              '<label for="wiz-manual-locs">Destinations (comma-separated, for multi-location trips)</label>' +
              `<input id="wiz-manual-locs" type="text" class="text-input" placeholder="e.g., Jaipur, Udaipur" value="${escapeHtml(this.draft.manualLocations.join(', '))}" />` +
            '</div>' +
          '</div>' +

          '<div class="wizard-inferred-bar">' +
            `<strong>Detected route:</strong> ${escapeHtml(inferred.legs.map((l) => `${l.name} (${l.endDay - l.startDay + 1}D)`).join(' → '))}` +
            `<span class="tabular"> · ${escapeHtml(formatDateRangeLabel(inferred.startDate, inferred.endDate, inferred.totalDays))}</span>` +
          '</div>' +

          (inferred.transferWarnings.length
            ? `<div class="wizard-warning-box">${inferred.transferWarnings.map((w) => `<p>${escapeHtml(w)}</p>`).join('')}</div>`
            : '') +
        '</div>' +
      '</div>'
    );
  }

  private renderManualBookingForm(): string {
    return (
      '<form class="wizard-manual-form" data-wiz-manual-form novalidate>' +
        '<div class="wizard-grid-2">' +
          '<div class="form-field">' +
            '<label for="wb-type">Type</label>' +
            '<select id="wb-type" class="form-select">' +
              '<option value="flight">Flight</option>' +
              '<option value="stay">Hotel / Stay</option>' +
              '<option value="train">Train</option>' +
              '<option value="bus">Bus</option>' +
              '<option value="ferry">Ferry / Boat</option>' +
              '<option value="cab">Cab / Transfer</option>' +
              '<option value="permit">Permit / Visa</option>' +
              '<option value="activity">Activity</option>' +
            '</select>' +
          '</div>' +
          '<div class="form-field">' +
            '<label for="wb-label">Name / Airline / Property</label>' +
            '<input id="wb-label" type="text" class="text-input" placeholder="e.g., IndiGo 6E 204 or Taj Lakeview" />' +
          '</div>' +
          '<div class="form-field">' +
            '<label for="wb-from">From (optional)</label>' +
            '<input id="wb-from" type="text" class="text-input" placeholder="e.g., DEL" />' +
          '</div>' +
          '<div class="form-field">' +
            '<label for="wb-to">To / City / Destination</label>' +
            '<input id="wb-to" type="text" class="text-input" placeholder="e.g., Jaipur" />' +
          '</div>' +
          '<div class="form-field">' +
            '<label for="wb-date">Date / Check-in</label>' +
            `<input id="wb-date" type="date" class="text-input" value="${escapeHtml(this.draft.startDate)}" />` +
          '</div>' +
          '<div class="form-field">' +
            '<label for="wb-end-date">End / Check-out (optional)</label>' +
            '<input id="wb-end-date" type="date" class="text-input" />' +
          '</div>' +
          '<div class="form-field">' +
            '<label for="wb-start-time">Start Time (optional)</label>' +
            '<input id="wb-start-time" type="time" class="text-input" />' +
          '</div>' +
          '<div class="form-field">' +
            '<label for="wb-end-time">End Time (optional)</label>' +
            '<input id="wb-end-time" type="time" class="text-input" />' +
          '</div>' +
          '<div class="form-field">' +
            '<label for="wb-pnr">PNR / Booking Ref</label>' +
            '<input id="wb-pnr" type="text" class="text-input" placeholder="e.g., ABC123" />' +
          '</div>' +
          '<div class="form-field">' +
            '<label for="wb-cost">Total Cost (₹)</label>' +
            '<input id="wb-cost" type="number" min="0" step="100" class="text-input tabular" placeholder="0" />' +
          '</div>' +
        '</div>' +
        '<div class="wizard-manual-actions">' +
          '<label class="wizard-inline-check"><input id="wb-prepaid" type="checkbox" checked /> Already paid online</label>' +
          '<button type="submit" class="btn btn-sm btn-teal">Add Booking</button>' +
        '</div>' +
      '</form>'
    );
  }

  private renderStep2(): string {
    const inferred = this.getInferred();
    const suggestedCap = Math.max(
      this.draft.budgetCap || 0,
      inferred.bookedTotal + inferred.totalDays * Math.max(1, this.draft.travelers.length) * 2500
    );

    return (
      '<div class="wizard-section">' +
        '<div class="wizard-card">' +
          '<h3 class="wizard-card-title">Budget (in ₹ INR)</h3>' +
          `<p class="wizard-muted-note m-0">Booked so far: <strong class="tabular">${escapeHtml(formatINR(inferred.bookedTotal))}</strong> across ${inferred.totalDays} days (${this.draft.travelers.length} ${this.draft.travelers.length === 1 ? 'person' : 'people'}).</p>` +
          '<div class="wizard-grid-2 mt-sm">' +
            '<div class="form-field">' +
              '<label for="wiz-budget-cap">Total Trip Budget Cap (₹)</label>' +
              `<input id="wiz-budget-cap" type="number" min="1000" step="1000" class="text-input tabular" value="${escapeHtml(String(this.draft.budgetCap))}" />` +
            '</div>' +
            '<div class="form-field">' +
              '<label for="wiz-cash-buffer">Extra Cash Buffer (₹)</label>' +
              `<input id="wiz-cash-buffer" type="number" min="0" step="500" class="text-input tabular" value="${escapeHtml(this.draft.cashBuffer)}" />` +
            '</div>' +
          '</div>' +
          '<div class="wizard-chip-row mt-sm">' +
            `<button type="button" class="btn btn-sm" data-wiz-action="set-budget" data-val="${suggestedCap}">Suggested: ${escapeHtml(formatINR(suggestedCap))}</button>` +
            `<button type="button" class="btn btn-sm" data-wiz-action="set-budget" data-val="${Math.round(suggestedCap * 1.25)}">Comfortable: ${escapeHtml(formatINR(Math.round(suggestedCap * 1.25)))}</button>` +
          '</div>' +
          '<label class="wizard-inline-check mt-md">' +
            `<input id="wiz-cash-heavy" type="checkbox"${this.draft.hasCashHeavyLeg ? ' checked' : ''} /> ` +
            'Includes islands, mountains, or low-ATM areas (remind me to carry cash)' +
          '</label>' +
        '</div>' +

        '<div class="wizard-card mt-md">' +
          '<h3 class="wizard-card-title">Who is going?</h3>' +
          '<p class="wizard-muted-note m-0">Add everyone on the trip for "Who Paid What" splits. Friends can join with a link later and claim their name.</p>' +
          '<div class="wizard-traveler-list mt-sm">' +
            this.draft.travelers
              .map(
                (t, idx) =>
                  '<div class="wizard-traveler-chip">' +
                    renderAvatar(t.name, t.color) +
                    `<span>${escapeHtml(t.name)}</span>` +
                    (this.draft.travelers.length > 1 && idx > 0
                      ? `<button type="button" class="chip-x" data-wiz-action="remove-traveler" data-id="${escapeHtml(t.id)}" aria-label="Remove ${escapeHtml(t.name)}">×</button>`
                      : '') +
                  '</div>'
              )
              .join('') +
          '</div>' +
          '<form class="wizard-add-traveler-row mt-sm" data-wiz-traveler-form novalidate>' +
            '<input id="wiz-traveler-name" type="text" class="text-input" maxlength="40" placeholder="Add traveler name (e.g., Priya, Rohan)…" />' +
            '<button type="submit" class="btn btn-sm btn-teal">+ Add</button>' +
          '</form>' +
        '</div>' +
      '</div>'
    );
  }

  private renderStep3(): string {
    const vibes = new Set(this.draft.preferences.vibes);
    const pace = this.draft.preferences.pace;
    return (
      '<div class="wizard-section">' +
        '<div class="wizard-card">' +
          '<h3 class="wizard-card-title">What vibe do you want?</h3>' +
          '<div class="wizard-chip-row mt-sm">' +
            VIBE_OPTIONS.map(
              (v) =>
                `<button type="button" class="filter-pill${vibes.has(v.id) ? ' is-active' : ''}" data-wiz-action="toggle-vibe" data-vibe="${v.id}">${escapeHtml(v.label)}</button>`
            ).join('') +
          '</div>' +
          '<div class="wizard-subhead mt-md"><span>Trip Pace</span></div>' +
          '<div class="wizard-chip-row">' +
            (['relaxed', 'balanced', 'packed'] as TripPace[])
              .map(
                (p) =>
                  `<button type="button" class="filter-pill${pace === p ? ' is-active' : ''}" data-wiz-action="set-pace" data-pace="${p}">${p.charAt(0).toUpperCase() + p.slice(1)}</button>`
              )
              .join('') +
          '</div>' +
        '</div>' +

        '<div class="wizard-card mt-md">' +
          '<div class="form-field">' +
            '<label for="wiz-must-dos">Specific places or things to do</label>' +
            `<textarea id="wiz-must-dos" class="text-input" rows="3" maxlength="1200" placeholder="e.g., Sunrise at Hawa Mahal, sunset boat ride on Lake Pichola, try local cafes…">${escapeHtml(this.draft.preferences.mustDos)}</textarea>` +
          '</div>' +
          '<div class="form-field mt-sm">' +
            '<label for="wiz-constraints">Rules, closures, or constraints</label>' +
            `<textarea id="wiz-constraints" class="text-input" rows="2" maxlength="800" placeholder="e.g., Vegetarian only, avoid Mondays for palace museum, strict 15 kg baggage limit…">${escapeHtml(this.draft.preferences.constraints)}</textarea>` +
          '</div>' +
        '</div>' +
      '</div>'
    );
  }

  private renderStep4(): string {
    const inferred = this.getInferred();
    const preview = this.generatedPreview;

    if (!preview) {
      return (
        '<div class="wizard-section">' +
          '<div class="wizard-card wizard-gen-card">' +
            `<h3>Ready to build "${escapeHtml(this.draft.title || inferred.legs.map((l) => l.name).join(' & '))}"</h3>` +
            '<p class="wizard-muted-note">' +
              `${inferred.totalDays} days · ${escapeHtml(inferred.legs.map((l) => l.name).join(' → '))} · ` +
              `${this.draft.travelers.length} ${this.draft.travelers.length === 1 ? 'traveler' : 'travelers'} · ` +
              `Budget ${escapeHtml(formatINR(this.draft.budgetCap))}` +
            '</p>' +
            '<div class="wizard-gen-actions">' +
              (this.adaptSource
                ? '<button type="button" class="btn btn-teal" data-wiz-action="generate-offline">Preview Adapted Plan</button>'
                : '<button type="button" class="btn btn-teal" data-wiz-action="generate-ai">Generate with AI</button>' +
                  '<button type="button" class="btn" data-wiz-action="generate-offline">Build Offline Template</button>') +
            '</div>' +
            '<p class="wizard-muted-note mt-sm m-0" style="font-size:12.5px;">' +
              'AI creates full place recommendations, timings, estimates &amp; rules. Offline Template works instantly without any API key or signal.' +
            '</p>' +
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
          `<h3 class="wizard-card-title">${escapeHtml(preview.title)}</h3>` +
          `<p class="wizard-muted-note m-0">${escapeHtml(preview.dateLabel)} · ${preview.legs.map((l) => escapeHtml(l.name)).join(' → ')} · ${totalChecklist} checklist items · ${preview.rules.length} rules</p>` +
          '<div class="wizard-preview-days mt-md">' +
            preview.days
              .slice(0, 6)
              .map(
                (d) =>
                  '<div class="wizard-preview-day">' +
                    `<strong>Day ${d.day} · ${escapeHtml(d.shortDate)} (${escapeHtml(d.region)})</strong>` +
                    `<span>${d.stops.length} stop${d.stops.length === 1 ? '' : 's'}${d.stops[0] ? ` — ${escapeHtml(d.stops[0].title)}` : ''}</span>` +
                  '</div>'
              )
              .join('') +
            (preview.days.length > 6 ? `<p class="wizard-muted-note m-0">…plus ${preview.days.length - 6} more day(s).</p>` : '') +
          '</div>' +
          '<div class="wizard-gen-actions mt-md">' +
            (!this.adaptSource ? '<button type="button" class="btn btn-sm" data-wiz-action="generate-ai">Regenerate with AI</button>' : '') +
          '</div>' +
        '</div>' +
      '</div>'
    );
  }

  private render(): void {
    if (!this.bodyEl) return;
    const titleEl = document.getElementById('trip-wizard-title');
    if (titleEl) titleEl.textContent = this.adaptSource ? 'Adapt Trip Bookings' : 'Plan a New Trip';

    let content = '';
    if (this.draft.step === 1) content = this.renderStep1();
    else if (this.draft.step === 2) content = this.renderStep2();
    else if (this.draft.step === 3) content = this.renderStep3();
    else content = this.renderStep4();

    const footer =
      '<div class="wizard-footer">' +
        (this.draft.step > 1
          ? '<button type="button" class="btn btn-sm" data-wiz-action="prev-step">Back</button>'
          : '<button type="button" class="btn btn-sm" data-wiz-action="close">Cancel</button>') +
        (this.draft.step < 4
          ? '<button type="button" class="btn btn-sm btn-teal" data-wiz-action="next-step">Next →</button>'
          : this.generatedPreview
            ? '<button type="button" class="btn btn-sm btn-teal" data-wiz-action="finalize-trip">' +
              (this.adaptSource ? 'Apply Updates' : 'Create Trip Tracker') +
              '</button>'
            : '') +
      '</div>';

    this.bodyEl.innerHTML =
      this.renderStepper() +
      (this.busyMsg ? `<div class="wizard-busy-bar" role="status">${escapeHtml(this.busyMsg)}</div>` : '') +
      (this.errorMsg ? `<div class="wizard-error-bar" role="alert">${escapeHtml(this.errorMsg)}</div>` : '') +
      content +
      footer;
  }

  private scrollTop(): void {
    const sheet = this.modal?.querySelector('.wizard-sheet') as HTMLElement | null;
    if (sheet) sheet.scrollTop = 0;
  }

  private syncStepInputsToDraft(): void {
    if (this.draft.step === 1) {
      const titleInput = document.getElementById('wiz-trip-title') as HTMLInputElement | null;
      const startInput = document.getElementById('wiz-start-date') as HTMLInputElement | null;
      const endInput = document.getElementById('wiz-end-date') as HTMLInputElement | null;
      const locsInput = document.getElementById('wiz-manual-locs') as HTMLInputElement | null;
      if (titleInput) this.draft.title = titleInput.value.trim();
      if (startInput && startInput.value) this.draft.startDate = startInput.value;
      if (endInput && endInput.value && endInput.value >= this.draft.startDate) this.draft.endDate = endInput.value;
      if (locsInput) {
        this.draft.manualLocations = locsInput.value
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 12);
      }
    } else if (this.draft.step === 2) {
      const capInput = document.getElementById('wiz-budget-cap') as HTMLInputElement | null;
      const bufInput = document.getElementById('wiz-cash-buffer') as HTMLInputElement | null;
      const cashCb = document.getElementById('wiz-cash-heavy') as HTMLInputElement | null;
      if (capInput) this.draft.budgetCap = Math.max(1000, Math.round(Number(capInput.value) || 50000));
      if (bufInput) this.draft.cashBuffer = String(Math.max(0, Math.round(Number(bufInput.value) || 0)));
      if (cashCb) this.draft.hasCashHeavyLeg = cashCb.checked;
    } else if (this.draft.step === 3) {
      const mustDos = document.getElementById('wiz-must-dos') as HTMLTextAreaElement | null;
      const constraints = document.getElementById('wiz-constraints') as HTMLTextAreaElement | null;
      if (mustDos) this.draft.preferences.mustDos = mustDos.value.trim();
      if (constraints) this.draft.preferences.constraints = constraints.value.trim();
    }
    this.persistDraft();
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
      if (action === 'toggle-manual-booking') {
        this.syncStepInputsToDraft();
        this.showManualBookingForm = !this.showManualBookingForm;
        this.render();
        return;
      }
      if (action === 'remove-booking') {
        this.syncStepInputsToDraft();
        const id = btn.getAttribute('data-id');
        this.draft.bookings = this.draft.bookings.filter((b) => b.id !== id);
        this.persistDraft();
        this.render();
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
      if (action === 'next-step') {
        this.syncStepInputsToDraft();
        this.errorMsg = '';
        if (this.draft.step < 4) {
          this.draft.step = (this.draft.step + 1) as 1 | 2 | 3 | 4;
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
        if (this.draft.step > 1) this.draft.step = (this.draft.step - 1) as 1 | 2 | 3 | 4;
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

    document.addEventListener('change', (e) => {
      const target = e.target as HTMLInputElement | null;
      if (!target || !this.modal?.contains(target)) return;
      if (target.id === 'wizard-file-input' && target.files?.length) {
        this.syncStepInputsToDraft();
        void this.handleBookingFilesUpload(target.files);
        target.value = '';
        return;
      }
      if (['wiz-start-date', 'wiz-end-date', 'wiz-manual-locs', 'wiz-trip-title', 'wiz-cash-heavy'].includes(target.id)) {
        this.syncStepInputsToDraft();
        if (target.id !== 'wiz-trip-title') this.render();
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
        const date = (document.getElementById('wb-date') as HTMLInputElement | null)?.value || this.draft.startDate;
        const endDate = (document.getElementById('wb-end-date') as HTMLInputElement | null)?.value || '';
        const startTime = (document.getElementById('wb-start-time') as HTMLInputElement | null)?.value || '';
        const endTime = (document.getElementById('wb-end-time') as HTMLInputElement | null)?.value || '';
        const pnr = (document.getElementById('wb-pnr') as HTMLInputElement | null)?.value.trim() || '';
        const cost = Number((document.getElementById('wb-cost') as HTMLInputElement | null)?.value || 0);
        const prepaid = (document.getElementById('wb-prepaid') as HTMLInputElement | null)?.checked ?? true;

        const clean = sanitizeBookingItem({
          id: makeSafeId('bk'),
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
          cost,
          prepaid,
        });
        if (clean) {
          this.draft.bookings.push(clean);
          const inferred = this.getInferred();
          this.draft.startDate = inferred.startDate;
          this.draft.endDate = inferred.endDate;
          if (!this.draft.title.trim()) this.draft.title = inferred.legs.map((l) => l.name).join(' & ');
          this.showManualBookingForm = false;
          this.persistDraft();
          this.render();
          this.opts.showToast('Booking added.');
        }
        return;
      }

      if (form.hasAttribute('data-wiz-traveler-form')) {
        e.preventDefault();
        this.syncStepInputsToDraft();
        const input = document.getElementById('wiz-traveler-name') as HTMLInputElement | null;
        const name = input?.value.trim() || '';
        if (!name) return;
        const nextIdx = this.draft.travelers.length;
        this.draft.travelers.push({
          id: makeSafeId('tr'),
          name: name.slice(0, 40),
          color: TRAVELER_COLORS[nextIdx % TRAVELER_COLORS.length],
          isGuest: true,
        });
        this.persistDraft();
        this.render();
      }
    });
  }
}
