import { closeManagedModal, openManagedModal } from '../shared/modalFocus.ts';
import {
  WEEKDAY_SHORT,
  checkStopAgainstOpenHours,
  extractOpenHoursFromHighlights,
  formatTimeRange12h,
  fromMinutesTo12h,
  parseGoogleMapsUrl,
  parseTimeRange,
  toMinutes12h,
  upsertOpenHoursInHighlights,
  type Meridiem,
} from '../shared/stopSchedule.ts';
import { makeSafeId, type StopSlot, type TripDefinition, type TripStop } from '../shared/tripModel.ts';
import { escapeHtml } from './domUtils.ts';

export interface StopEditorSavePayload {
  mode: 'create' | 'edit_custom' | 'edit_plan';
  stop: TripStop;
  origDay: number;
  targetDay: number;
}

export interface StopEditorViewOptions {
  getTrip: () => TripDefinition | null;
  getIdToken: () => Promise<string>;
  isCollaboratorNonOwner: () => boolean;
  saveStop: (payload: StopEditorSavePayload) => void;
  deleteCustomStop: (stopId: string) => void;
  showToast: (msg: string) => void;
}

interface TimeDraft {
  hour12: number;
  minute: number;
  meridiem: Meridiem;
}

interface PlaceSuggestion {
  placeId: string;
  title: string;
  subtitle: string;
}

const MINUTE_OPTIONS = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55];
const PLACES_CACHE_PREFIX = 'tpg_places_v1_';

function makeSessionToken(): string {
  const bytes = new Uint8Array(12);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return `sess_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function nearestMinuteStep(m: number): number {
  const rounded = Math.round(m / 5) * 5;
  return rounded >= 60 ? 55 : Math.max(0, rounded);
}

function buildTimeSelects(prefix: string, val: TimeDraft, disabled = false): string {
  const disAttr = disabled ? ' disabled' : '';
  const hourOpts = Array.from({ length: 12 }, (_, i) => i + 1)
    .map((h) => `<option value="${h}"${val.hour12 === h ? ' selected' : ''}>${h}</option>`)
    .join('');
  const snappedMin = nearestMinuteStep(val.minute);
  const minOpts = MINUTE_OPTIONS.map(
    (m) => `<option value="${m}"${snappedMin === m ? ' selected' : ''}>${String(m).padStart(2, '0')}</option>`
  ).join('');
  const merOpts = (['AM', 'PM'] as Meridiem[])
    .map((mer) => `<option value="${mer}"${val.meridiem === mer ? ' selected' : ''}>${mer}</option>`)
    .join('');
  return (
    `<div class="time-12h-picker${disabled ? ' is-disabled' : ''}">` +
      `<select id="${prefix}-hr" class="form-select time-12h-hr" aria-label="Hour"${disAttr}>${hourOpts}</select>` +
      `<span class="time-12h-colon" aria-hidden="true">:</span>` +
      `<select id="${prefix}-min" class="form-select time-12h-min" aria-label="Minute"${disAttr}>${minOpts}</select>` +
      `<select id="${prefix}-mer" class="form-select time-12h-mer" aria-label="AM or PM"${disAttr}>${merOpts}</select>` +
    '</div>'
  );
}

export class StopEditorViewController {
  private opts: StopEditorViewOptions;
  private modal: HTMLElement | null;
  private mode: 'create' | 'edit_custom' | 'edit_plan' = 'create';
  private origStop: TripStop | null = null;
  private origDay = 1;
  private targetDay = 1;

  private title = '';
  private slot: StopSlot = 'Afternoon';
  private isFlexibleTime = false;
  private startTime: TimeDraft = { hour12: 3, minute: 0, meridiem: 'PM' };
  private hasEndTime = true;
  private endTime: TimeDraft = { hour12: 5, minute: 0, meridiem: 'PM' };
  private est = 0;
  private estNote = '';
  private desc = '';
  private mapQuery = '';
  private hasOpenHours = false;
  private openTime: TimeDraft = { hour12: 9, minute: 0, meridiem: 'AM' };
  private closeTime: TimeDraft = { hour12: 6, minute: 0, meridiem: 'PM' };
  private closedDays = new Set<number>();
  private titleErr = '';

  // Online-only Google Places API (New) availability + ephemeral search state
  private placesConfigured: boolean | null = null;
  private placesCheckPromise: Promise<boolean> | null = null;
  private searchQuery = '';
  private searchSuggestions: PlaceSuggestion[] = [];
  private searchStatus = '';
  private searchTimer: ReturnType<typeof setTimeout> | null = null;
  private searchAbort: AbortController | null = null;
  private sessionToken = makeSessionToken();

  constructor(opts: StopEditorViewOptions) {
    this.opts = opts;
    this.modal = document.getElementById('stop-editor-modal');
    this.wireEvents();
  }

  public openNew(dayNum: number): void {
    const trip = this.opts.getTrip();
    if (!trip) return;
    this.mode = 'create';
    this.origStop = null;
    this.origDay = dayNum;
    this.targetDay = dayNum;
    this.title = '';
    this.slot = 'Afternoon';
    this.isFlexibleTime = false;
    this.startTime = { hour12: 2, minute: 0, meridiem: 'PM' };
    this.hasEndTime = true;
    this.endTime = { hour12: 4, minute: 0, meridiem: 'PM' };
    this.est = 0;
    this.estNote = '';
    this.desc = '';
    this.mapQuery = '';
    this.hasOpenHours = false;
    this.openTime = { hour12: 9, minute: 0, meridiem: 'AM' };
    this.closeTime = { hour12: 6, minute: 0, meridiem: 'PM' };
    this.closedDays.clear();
    this.titleErr = '';
    this.resetSearchState();
    this.render();
    openManagedModal(this.modal);
    void this.ensurePlacesStatus();
  }

  public openEdit(stop: TripStop, dayNum: number): void {
    const trip = this.opts.getTrip();
    if (!trip) return;
    this.mode = stop.isCustom ? 'edit_custom' : 'edit_plan';
    this.origStop = stop;
    this.origDay = dayNum;
    this.targetDay = dayNum;
    this.title = stop.title || '';
    this.slot = (stop.slot || 'Afternoon') as StopSlot;

    const parsedRange = parseTimeRange(stop.time || '');
    if (parsedRange) {
      this.isFlexibleTime = false;
      this.startTime = fromMinutesTo12h(parsedRange.startMin);
      if (parsedRange.endMin !== null) {
        this.hasEndTime = true;
        this.endTime = fromMinutesTo12h(parsedRange.endMin);
      } else {
        this.hasEndTime = false;
        this.endTime = fromMinutesTo12h((parsedRange.startMin + 120) % 1440);
      }
    } else {
      this.isFlexibleTime = true;
      this.startTime = { hour12: 2, minute: 0, meridiem: 'PM' };
      this.hasEndTime = false;
      this.endTime = { hour12: 4, minute: 0, meridiem: 'PM' };
    }

    this.est = Math.max(0, Math.round(Number(stop.est) || 0));
    this.estNote = stop.estNote || '';
    this.desc = stop.desc || '';
    this.mapQuery = stop.maps?.[0]?.query || stop.mapQuery || '';

    const hours = extractOpenHoursFromHighlights(stop.highlights);
    if (hours) {
      this.hasOpenHours = true;
      this.openTime = fromMinutesTo12h(hours.openMin);
      this.closeTime = fromMinutesTo12h(hours.closeMin);
      this.closedDays = new Set(hours.closedDays);
    } else {
      this.hasOpenHours = false;
      this.openTime = { hour12: 9, minute: 0, meridiem: 'AM' };
      this.closeTime = { hour12: 6, minute: 0, meridiem: 'PM' };
      this.closedDays.clear();
    }

    this.titleErr = '';
    this.resetSearchState();
    this.render();
    openManagedModal(this.modal);
    void this.ensurePlacesStatus();
  }

  public close(): void {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchAbort?.abort();
    closeManagedModal(this.modal);
  }

  private resetSearchState(): void {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchAbort?.abort();
    this.searchQuery = '';
    this.searchSuggestions = [];
    this.searchStatus = '';
    this.sessionToken = makeSessionToken();
  }

  private async ensurePlacesStatus(): Promise<boolean> {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
    if (this.placesConfigured !== null) return this.placesConfigured;
    if (this.placesCheckPromise) return this.placesCheckPromise;
    this.placesCheckPromise = (async () => {
      try {
        const resp = await fetch('/api/places', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'status' }),
        });
        if (!resp.ok) {
          this.placesConfigured = false;
          return false;
        }
        const data = (await resp.json()) as { configured?: boolean };
        this.placesConfigured = Boolean(data.configured);
      } catch {
        this.placesConfigured = false;
      }
      if (this.modal?.classList.contains('is-open')) this.renderSearchSection();
      return this.placesConfigured;
    })();
    return this.placesCheckPromise;
  }

  private getCurrentTimeString(): string {
    if (this.isFlexibleTime) return 'Flexible';
    const startMin = toMinutes12h(this.startTime.hour12, this.startTime.minute, this.startTime.meridiem);
    const endMin = this.hasEndTime
      ? toMinutes12h(this.endTime.hour12, this.endTime.minute, this.endTime.meridiem)
      : null;
    return formatTimeRange12h(startMin, endMin);
  }

  private getCurrentOpenHoursSpec() {
    if (!this.hasOpenHours) return null;
    return {
      openMin: toMinutes12h(this.openTime.hour12, this.openTime.minute, this.openTime.meridiem),
      closeMin: toMinutes12h(this.closeTime.hour12, this.closeTime.minute, this.closeTime.meridiem),
      closedDays: Array.from(this.closedDays).sort((a, b) => a - b),
      raw: '',
    };
  }

  private renderWarningBanner(): void {
    const el = document.getElementById('stop-ed-hours-warning');
    if (!el) return;
    const trip = this.opts.getTrip();
    const dayDate = trip?.days.find((d) => d.day === this.targetDay)?.date;
    const warning = this.isFlexibleTime
      ? null
      : checkStopAgainstOpenHours(this.getCurrentTimeString(), this.getCurrentOpenHoursSpec(), dayDate);
    if (warning) {
      el.textContent = `⚠ ${warning.message}`;
      el.classList.remove('is-hidden');
    } else {
      el.textContent = '';
      el.classList.add('is-hidden');
    }
  }

  private renderSearchSection(): void {
    const wrap = document.getElementById('stop-ed-places-wrap');
    if (!wrap) return;
    const isOnline = typeof navigator === 'undefined' || navigator.onLine !== false;
    if (!isOnline || !this.placesConfigured) {
      wrap.innerHTML = '';
      wrap.classList.add('is-hidden');
      return;
    }
    wrap.classList.remove('is-hidden');
    const listHtml = this.searchSuggestions.length
      ? '<div class="place-suggest-list" role="listbox">' +
        this.searchSuggestions
          .map(
            (s) =>
              `<button type="button" class="place-suggest-item" data-stop-ed-action="pick-place" data-place-id="${escapeHtml(s.placeId)}">` +
                `<span class="place-suggest-main">${escapeHtml(s.title)}</span>` +
                (s.subtitle ? `<span class="place-suggest-sub">${escapeHtml(s.subtitle)}</span>` : '') +
              '</button>'
          )
          .join('') +
        '</div>'
      : '';
    wrap.innerHTML =
      '<div class="form-field span-2 stop-places-box">' +
        '<label for="stop-ed-place-search">Search Google Maps (online only)</label>' +
        `<input id="stop-ed-place-search" type="search" class="text-input" autocomplete="off" maxlength="120" placeholder="Type a place name to autofill location &amp; hours…" value="${escapeHtml(this.searchQuery)}" />` +
        (this.searchStatus ? `<p class="exp-stop-hint">${escapeHtml(this.searchStatus)}</p>` : '') +
        listHtml +
      '</div>';
  }

  private render(): void {
    const trip = this.opts.getTrip();
    const body = document.getElementById('stop-editor-body');
    const titleEl = document.getElementById('stop-editor-title');
    const subEl = document.getElementById('stop-editor-subtitle');
    if (!trip || !body) return;

    const isProposal = this.mode === 'edit_plan' && this.opts.isCollaboratorNonOwner();
    if (titleEl) {
      titleEl.textContent =
        this.mode === 'create' ? 'Add Stop' : isProposal ? 'Propose Stop Edit' : 'Edit Stop';
    }
    if (subEl) {
      subEl.textContent = isProposal
        ? 'Your edit will be sent to the trip owner for review in Group → Conflicts.'
        : 'Update AM/PM timing, estimated cost, location, and opening hours.';
    }

    const dayOpts = trip.days
      .map(
        (d) =>
          `<option value="${d.day}"${this.targetDay === d.day ? ' selected' : ''}>Day ${d.day} · ${escapeHtml(d.shortDate)} (${escapeHtml(d.region)})</option>`
      )
      .join('');
    const slotOpts = (['Morning', 'Afternoon', 'Evening', 'Night'] as StopSlot[])
      .map((s) => `<option value="${s}"${this.slot === s ? ' selected' : ''}>${s}</option>`)
      .join('');

    const closedChips = WEEKDAY_SHORT.map(
      (lbl, idx) =>
        `<button type="button" class="filter-chip${this.closedDays.has(idx) ? ' is-active' : ''}" data-stop-ed-action="toggle-closed-day" data-weekday="${idx}" aria-pressed="${this.closedDays.has(idx) ? 'true' : 'false'}">${lbl}</button>`
    ).join('');

    const isCustomEdit = this.mode === 'edit_custom';
    const saveLabel = this.mode === 'create' ? 'Save Stop' : isProposal ? 'Propose Change' : 'Save Changes';

    body.innerHTML =
      '<div class="wizard-grid-2">' +
        '<div id="stop-ed-places-wrap" class="span-2 is-hidden"></div>' +
        '<div class="form-field span-2">' +
          '<label for="stop-ed-title">Place or activity name <span class="req-star" aria-hidden="true">*</span></label>' +
          `<input id="stop-ed-title" type="text" class="text-input${this.titleErr ? ' is-invalid' : ''}" maxlength="140" placeholder="e.g., Hawa Mahal or Tapri Central" value="${escapeHtml(this.title)}" aria-invalid="${this.titleErr ? 'true' : 'false'}" />` +
          (this.titleErr ? `<p class="wizard-field-error" role="alert">${escapeHtml(this.titleErr)}</p>` : '') +
        '</div>' +
        '<div class="form-field">' +
          '<label for="stop-ed-day">Day</label>' +
          `<select id="stop-ed-day" class="form-select">${dayOpts}</select>` +
        '</div>' +
        '<div class="form-field">' +
          '<label for="stop-ed-slot">Time of Day</label>' +
          `<select id="stop-ed-slot" class="form-select">${slotOpts}</select>` +
        '</div>' +
      '</div>' +

      '<div class="exp-section-box mt-md">' +
        '<div class="wizard-subhead">' +
          '<span>Timing (12-hr AM/PM)</span>' +
          `<label class="ui-check"><input id="stop-ed-flexible" type="checkbox"${this.isFlexibleTime ? ' checked' : ''} /><span>Flexible</span></label>` +
        '</div>' +
        '<div class="wizard-grid-2 mt-xs">' +
          '<div class="form-field">' +
            '<label for="stop-ed-start-hr">Start Time</label>' +
            buildTimeSelects('stop-ed-start', this.startTime, this.isFlexibleTime) +
          '</div>' +
          '<div class="form-field">' +
            `<label for="stop-ed-end-hr" class="stop-end-label"><span>End Time</span><label class="ui-check ui-check-inline"><input id="stop-ed-has-end" type="checkbox"${this.hasEndTime && !this.isFlexibleTime ? ' checked' : ''}${this.isFlexibleTime ? ' disabled' : ''} /><span>Set</span></label></label>` +
            buildTimeSelects('stop-ed-end', this.endTime, this.isFlexibleTime || !this.hasEndTime) +
          '</div>' +
        '</div>' +
      '</div>' +

      '<div class="wizard-grid-2 mt-md">' +
        '<div class="form-field">' +
          '<label for="stop-ed-est">Estimated Cost (₹)</label>' +
          `<input id="stop-ed-est" type="number" min="0" step="10" class="text-input tabular" placeholder="0" value="${this.est > 0 ? this.est : ''}" />` +
        '</div>' +
        '<div class="form-field">' +
          '<label for="stop-ed-est-note">Estimate Note</label>' +
          `<input id="stop-ed-est-note" type="text" class="text-input" maxlength="160" placeholder="e.g., Entry + guide" value="${escapeHtml(this.estNote)}" />` +
        '</div>' +
        '<div class="form-field span-2">' +
          '<label for="stop-ed-map">Google Maps Search Query or Link</label>' +
          `<input id="stop-ed-map" type="text" class="text-input" maxlength="200" placeholder="Place name or paste a Google Maps URL" value="${escapeHtml(this.mapQuery)}" />` +
        '</div>' +
        '<div class="form-field span-2">' +
          '<label for="stop-ed-desc">Notes / Description (optional)</label>' +
          `<input id="stop-ed-desc" type="text" class="text-input" maxlength="360" placeholder="Brief reminder or what not to miss" value="${escapeHtml(this.desc)}" />` +
        '</div>' +
      '</div>' +

      '<div class="exp-section-box mt-md">' +
        '<div class="wizard-subhead">' +
          '<span>Opening Hours (optional)</span>' +
          `<label class="ui-check"><input id="stop-ed-has-hours" type="checkbox"${this.hasOpenHours ? ' checked' : ''} /><span>Warn if outside</span></label>` +
        '</div>' +
        (this.hasOpenHours
          ? '<div class="wizard-grid-2 mt-xs">' +
              '<div class="form-field">' +
                '<label for="stop-ed-open-hr">Opens</label>' +
                buildTimeSelects('stop-ed-open', this.openTime, false) +
              '</div>' +
              '<div class="form-field">' +
                '<label for="stop-ed-close-hr">Closes</label>' +
                buildTimeSelects('stop-ed-close', this.closeTime, false) +
              '</div>' +
            '</div>' +
            '<div class="form-field mt-sm">' +
              '<label>Usually closed on</label>' +
              `<div class="closed-days-row">${closedChips}</div>` +
            '</div>'
          : '<p class="exp-stop-hint mt-xs">Enable to get a warning if your chosen time falls outside venue hours.</p>') +
      '</div>' +

      '<div class="hours-warning-banner mt-sm is-hidden" id="stop-ed-hours-warning" role="alert"></div>' +

      '<div class="wizard-footer expense-editor-footer mt-md">' +
        (isCustomEdit
          ? '<button type="button" class="btn btn-sm btn-danger-outline" data-stop-ed-action="delete">Delete</button>'
          : '<span></span>') +
        '<div class="expense-editor-footer-right">' +
          '<button type="button" class="btn btn-sm btn-ghost" data-stop-ed-action="close">Cancel</button>' +
          `<button type="button" class="btn btn-sm btn-primary" data-stop-ed-action="save">${escapeHtml(saveLabel)}</button>` +
        '</div>' +
      '</div>';

    this.renderSearchSection();
    this.renderWarningBanner();
  }

  private readTimeSelects(prefix: string, fallback: TimeDraft): TimeDraft {
    const hr = document.getElementById(`${prefix}-hr`) as HTMLSelectElement | null;
    const min = document.getElementById(`${prefix}-min`) as HTMLSelectElement | null;
    const mer = document.getElementById(`${prefix}-mer`) as HTMLSelectElement | null;
    return {
      hour12: hr ? Math.max(1, Math.min(12, Number(hr.value) || fallback.hour12)) : fallback.hour12,
      minute: min ? Math.max(0, Math.min(59, Number(min.value) || 0)) : fallback.minute,
      meridiem: mer && (mer.value === 'AM' || mer.value === 'PM') ? mer.value : fallback.meridiem,
    };
  }

  private syncFields(): void {
    const titleEl = document.getElementById('stop-ed-title') as HTMLInputElement | null;
    const dayEl = document.getElementById('stop-ed-day') as HTMLSelectElement | null;
    const slotEl = document.getElementById('stop-ed-slot') as HTMLSelectElement | null;
    const estEl = document.getElementById('stop-ed-est') as HTMLInputElement | null;
    const estNoteEl = document.getElementById('stop-ed-est-note') as HTMLInputElement | null;
    const mapEl = document.getElementById('stop-ed-map') as HTMLInputElement | null;
    const descEl = document.getElementById('stop-ed-desc') as HTMLInputElement | null;

    if (titleEl) this.title = titleEl.value.trim();
    if (dayEl) this.targetDay = Number(dayEl.value) || this.targetDay;
    if (slotEl) this.slot = slotEl.value as StopSlot;
    if (estEl) this.est = Math.max(0, Math.round(Number(estEl.value) || 0));
    if (estNoteEl) this.estNote = estNoteEl.value.trim();
    if (mapEl) this.mapQuery = mapEl.value.trim();
    if (descEl) this.desc = descEl.value.trim();

    this.startTime = this.readTimeSelects('stop-ed-start', this.startTime);
    this.endTime = this.readTimeSelects('stop-ed-end', this.endTime);
    if (this.hasOpenHours) {
      this.openTime = this.readTimeSelects('stop-ed-open', this.openTime);
      this.closeTime = this.readTimeSelects('stop-ed-close', this.closeTime);
    }
  }

  private applyGoogleMapsUrlIfPresent(raw: string, source: 'title' | 'map'): boolean {
    const parsed = parseGoogleMapsUrl(raw);
    if (!parsed) return false;
    if (parsed.isShortLink) {
      this.opts.showToast('Short Maps links cannot be expanded in the browser — paste the full URL or type the place name.');
      return false;
    }
    if (parsed.title && (source === 'title' || !this.title)) {
      this.title = parsed.title;
      const titleEl = document.getElementById('stop-ed-title') as HTMLInputElement | null;
      if (titleEl) titleEl.value = this.title;
    }
    if (parsed.mapQuery) {
      this.mapQuery = parsed.mapQuery;
      const mapEl = document.getElementById('stop-ed-map') as HTMLInputElement | null;
      if (mapEl) mapEl.value = this.mapQuery;
    }
    this.opts.showToast('Autofilled location from Google Maps link.');
    return true;
  }

  private scheduleAutocomplete(raw: string): void {
    this.searchQuery = raw;
    if (this.searchTimer) clearTimeout(this.searchTimer);
    const trimmed = raw.trim();
    if (trimmed.length < 3) {
      this.searchSuggestions = [];
      this.searchStatus = '';
      this.renderSearchSection();
      return;
    }
    const cacheKey = `${PLACES_CACHE_PREFIX}ac_${trimmed.toLowerCase()}`;
    try {
      const cached = sessionStorage.getItem(cacheKey);
      if (cached) {
        this.searchSuggestions = JSON.parse(cached) as PlaceSuggestion[];
        this.searchStatus = this.searchSuggestions.length ? '' : 'No matches found.';
        this.renderSearchSection();
        return;
      }
    } catch {
      /* ignore storage errors */
    }
    this.searchStatus = 'Searching…';
    this.renderSearchSection();
    this.searchTimer = setTimeout(() => {
      void this.runAutocomplete(trimmed, cacheKey);
    }, 420);
  }

  private async runAutocomplete(query: string, cacheKey: string): Promise<void> {
    this.searchAbort?.abort();
    const ctrl = new AbortController();
    this.searchAbort = ctrl;
    const trip = this.opts.getTrip();
    const regionHint = trip?.days.find((d) => d.day === this.targetDay)?.region || '';
    try {
      const token = await this.opts.getIdToken();
      if (!token) {
        this.searchStatus = 'Sign in with Google to search places.';
        this.renderSearchSection();
        return;
      }
      const resp = await fetch('/api/places', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          action: 'autocomplete',
          query,
          regionHint,
          sessionToken: this.sessionToken,
        }),
        signal: ctrl.signal,
      });
      const data = (await resp.json()) as {
        configured?: boolean;
        suggestions?: PlaceSuggestion[];
        error?: string;
      };
      if (data.configured === false) {
        this.placesConfigured = false;
        this.renderSearchSection();
        return;
      }
      if (!resp.ok) {
        this.searchSuggestions = [];
        this.searchStatus = data.error || 'Place search unavailable right now.';
        this.renderSearchSection();
        return;
      }
      this.searchSuggestions = data.suggestions || [];
      this.searchStatus = this.searchSuggestions.length ? '' : 'No matches found.';
      try {
        sessionStorage.setItem(cacheKey, JSON.stringify(this.searchSuggestions));
      } catch {
        /* ignore quota errors */
      }
      this.renderSearchSection();
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return;
      this.searchStatus = 'Search unavailable — enter details manually.';
      this.renderSearchSection();
    }
  }

  private async fetchPlaceDetails(placeId: string): Promise<void> {
    this.searchStatus = 'Loading place & opening hours…';
    this.searchSuggestions = [];
    this.renderSearchSection();
    try {
      const token = await this.opts.getIdToken();
      const resp = await fetch('/api/places', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          action: 'details',
          placeId,
          sessionToken: this.sessionToken,
        }),
      });
      const data = (await resp.json()) as {
        place?: {
          title?: string;
          mapQuery?: string;
          openingHours?: { openMin: number; closeMin: number; closedDays: number[] } | null;
        };
        error?: string;
      };
      this.sessionToken = makeSessionToken(); // Rotate session after completed lookup
      if (!resp.ok || !data.place) {
        this.searchStatus = data.error || 'Could not load place details.';
        this.renderSearchSection();
        return;
      }
      this.syncFields();
      if (data.place.title) this.title = data.place.title;
      if (data.place.mapQuery) this.mapQuery = data.place.mapQuery;
      if (data.place.openingHours) {
        this.hasOpenHours = true;
        this.openTime = fromMinutesTo12h(data.place.openingHours.openMin);
        this.closeTime = fromMinutesTo12h(data.place.openingHours.closeMin);
        this.closedDays = new Set(data.place.openingHours.closedDays || []);
      }
      this.searchQuery = '';
      this.searchStatus = data.place.openingHours
        ? 'Location & opening hours filled.'
        : 'Location filled (no opening hours listed).';
      this.render();
    } catch {
      this.searchStatus = 'Could not load place details.';
      this.renderSearchSection();
    }
  }

  private wireEvents(): void {
    document.addEventListener('click', (e) => {
      const target = e.target as HTMLElement | null;
      const btn = target?.closest('[data-stop-ed-action]') as HTMLElement | null;
      if (!btn || !this.modal?.contains(btn)) return;
      const action = btn.getAttribute('data-stop-ed-action');

      if (action === 'close') {
        this.close();
        return;
      }
      if (action === 'delete' && this.origStop && this.mode === 'edit_custom') {
        const id = this.origStop.id;
        this.close();
        this.opts.deleteCustomStop(id);
        return;
      }
      if (action === 'toggle-closed-day') {
        this.syncFields();
        const wd = Number(btn.getAttribute('data-weekday'));
        if (this.closedDays.has(wd)) this.closedDays.delete(wd);
        else this.closedDays.add(wd);
        this.render();
        return;
      }
      if (action === 'pick-place') {
        const pid = btn.getAttribute('data-place-id') || '';
        if (pid) void this.fetchPlaceDetails(pid);
        return;
      }
      if (action === 'save') {
        const trip = this.opts.getTrip();
        if (!trip) return;
        this.syncFields();
        if (!this.title) {
          this.titleErr = 'Enter a place or activity name.';
          this.render();
          document.getElementById('stop-ed-title')?.focus();
          return;
        }
        this.titleErr = '';
        const dayObj = trip.days.find((d) => d.day === this.targetDay);
        const cleanQuery = this.mapQuery || this.title;
        const hoursSpec = this.getCurrentOpenHoursSpec();
        const baseHighlights = this.origStop?.highlights || [];
        const highlights = upsertOpenHoursInHighlights(baseHighlights, hoursSpec);
        const stop: TripStop = {
          ...(this.origStop || {
            id: makeSafeId('cs'),
            tags: ['cafes'],
            isCustom: true,
          }),
          day: this.targetDay,
          legId: dayObj?.legId || this.origStop?.legId,
          slot: this.slot,
          time: this.getCurrentTimeString(),
          title: this.title,
          desc: this.desc,
          highlights,
          maps: [{ label: 'Open in Maps', query: cleanQuery }],
          mapQuery: cleanQuery,
          est: this.est,
          estNote: this.estNote || undefined,
        };
        this.close();
        this.opts.saveStop({
          mode: this.mode,
          stop,
          origDay: this.origDay,
          targetDay: this.targetDay,
        });
      }
    });

    document.addEventListener('change', (e) => {
      const target = e.target as HTMLInputElement | HTMLSelectElement | null;
      if (!target || !this.modal?.contains(target)) return;
      if (target.id === 'stop-ed-flexible') {
        this.syncFields();
        this.isFlexibleTime = (target as HTMLInputElement).checked;
        this.render();
        return;
      }
      if (target.id === 'stop-ed-has-end') {
        this.syncFields();
        this.hasEndTime = (target as HTMLInputElement).checked;
        this.render();
        return;
      }
      if (target.id === 'stop-ed-has-hours') {
        this.syncFields();
        this.hasOpenHours = (target as HTMLInputElement).checked;
        this.render();
        return;
      }
      if (target.id === 'stop-ed-day' || target.id.startsWith('stop-ed-start-') || target.id.startsWith('stop-ed-end-') || target.id.startsWith('stop-ed-open-') || target.id.startsWith('stop-ed-close-')) {
        this.syncFields();
        this.renderWarningBanner();
      }
    });

    document.addEventListener('input', (e) => {
      const target = e.target as HTMLInputElement | null;
      if (!target || !this.modal?.contains(target)) return;
      if (target.id === 'stop-ed-place-search') {
        this.scheduleAutocomplete(target.value);
        return;
      }
      if (target.id === 'stop-ed-title' && /^https?:\/\//i.test(target.value.trim())) {
        this.applyGoogleMapsUrlIfPresent(target.value.trim(), 'title');
        return;
      }
      if (target.id === 'stop-ed-map' && /^https?:\/\//i.test(target.value.trim())) {
        this.applyGoogleMapsUrlIfPresent(target.value.trim(), 'map');
      }
    });
  }
}
