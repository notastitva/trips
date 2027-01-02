import { closeManagedModal, openManagedModal } from '../shared/modalFocus.ts';
import {
  computeDurationLabel,
  formatTime12h,
  formatTimeRange12h,
  inferSlotFromMinutes,
  parseGoogleMapsUrl,
  parseTimeRange,
} from '../shared/stopSchedule.ts';
import { makeSafeId, type StopSlot, type TripDefinition, type TripStop } from '../shared/tripModel.ts';
import { compressImageForAi, escapeHtml } from './domUtils.ts';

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
  deleteStop: (stopId: string, day: number) => void;
  showToast: (msg: string) => void;
}

interface PlaceSuggestion {
  placeId: string;
  title: string;
  subtitle: string;
  mapQuery: string;
}

const PLACES_CACHE_PREFIX = 'tpg_mappls_v1_';

function minutesToHHMM(totalMin: number): string {
  const norm = ((Math.round(totalMin) % 1440) + 1440) % 1440;
  const h = Math.floor(norm / 60);
  const m = norm % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function hhmmToMinutes(val: string, fallback: number): number {
  const match = String(val || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return fallback;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (!Number.isFinite(h) || !Number.isFinite(m) || h < 0 || h > 23 || m < 0 || m > 59) {
    return fallback;
  }
  return h * 60 + m;
}

export class StopEditorViewController {
  private opts: StopEditorViewOptions;
  private modal: HTMLElement | null;
  private mode: 'create' | 'edit_custom' | 'edit_plan' = 'create';
  private origStop: TripStop | null = null;
  private origDay = 1;
  private targetDay = 1;

  private title = '';
  private fallbackSlot: StopSlot = 'Afternoon';
  private isFlexibleTime = false;
  private startMin = 14 * 60; // 2:00 PM
  private endMin = 16 * 60; // 4:00 PM
  private endsNextDay = false;
  private est = 0;
  private desc = '';
  private mapQuery = '';
  private moreDetailsOpen = false;
  private titleErr = '';

  // Booking-style capture strip state (Add mode only)
  private showPasteText = false;
  private pasteText = '';
  private captureBusy = false;
  private captureMsg = '';
  private captureError = '';
  private uploadedPhotoName = '';

  // Online-only Mappls Autosuggest availability + ephemeral search state
  private placesConfigured: boolean | null = null;
  private placesCheckPromise: Promise<boolean> | null = null;
  private searchSuggestions: PlaceSuggestion[] = [];
  private searchStatus = '';
  private searchTimer: ReturnType<typeof setTimeout> | null = null;
  private searchAbort: AbortController | null = null;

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
    this.fallbackSlot = 'Afternoon';
    this.isFlexibleTime = false;
    this.startMin = 14 * 60;
    this.endMin = 16 * 60;
    this.endsNextDay = false;
    this.est = 0;
    this.desc = '';
    this.mapQuery = '';
    this.moreDetailsOpen = false;
    this.titleErr = '';
    this.resetCaptureState();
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
    this.fallbackSlot = (stop.slot || 'Afternoon') as StopSlot;

    const parsedRange = parseTimeRange(stop.time || '');
    if (parsedRange) {
      this.isFlexibleTime = false;
      this.startMin = parsedRange.startMin;
      if (parsedRange.endMin !== null) {
        this.endMin = parsedRange.endMin;
        this.endsNextDay = Boolean(parsedRange.endsNextDay);
      } else {
        this.endMin = (parsedRange.startMin + 120) % 1440;
        this.endsNextDay = Boolean(parsedRange.endsNextDay) || parsedRange.startMin + 120 >= 1440;
      }
    } else {
      this.isFlexibleTime = true;
      this.startMin = 14 * 60;
      this.endMin = 16 * 60;
      this.endsNextDay = false;
    }

    this.est = Math.max(0, Math.round(Number(stop.est) || 0));
    const baseDesc = (stop.desc || '').trim();
    const legacyEstNote = (stop.estNote || '').trim();
    if (legacyEstNote && !baseDesc) {
      this.desc = legacyEstNote;
    } else if (legacyEstNote && !baseDesc.includes(legacyEstNote)) {
      this.desc = `${baseDesc} — ${legacyEstNote}`;
    } else {
      this.desc = baseDesc;
    }
    this.mapQuery = stop.maps?.[0]?.query || stop.mapQuery || '';
    this.moreDetailsOpen = Boolean(this.mapQuery && this.mapQuery !== this.title);
    this.titleErr = '';
    this.resetCaptureState();
    this.resetSearchState();
    this.render();
    openManagedModal(this.modal);
    void this.ensurePlacesStatus();
  }

  public close(): void {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchAbort?.abort();
    this.resetCaptureState();
    closeManagedModal(this.modal);
  }

  private resetCaptureState(): void {
    this.showPasteText = false;
    this.pasteText = '';
    this.captureBusy = false;
    this.captureMsg = '';
    this.captureError = '';
    this.uploadedPhotoName = '';
    this.setProgress(false);
  }

  private setProgress(active: boolean): void {
    const el = document.getElementById('stop-editor-progress');
    if (el) el.classList.toggle('is-hidden', !active);
  }

  private applyExtractedStop(
    parsed: {
      title?: string;
      slot?: string;
      startTime?: string;
      endTime?: string;
      est?: number;
      desc?: string;
      mapQuery?: string;
      suggestedDay?: number;
    },
    sourceLabel: string
  ): void {
    const trip = this.opts.getTrip();
    if (!trip) return;
    if (parsed.title) this.title = parsed.title.slice(0, 140);
    if (parsed.mapQuery) {
      this.mapQuery = parsed.mapQuery.slice(0, 200);
      if (this.mapQuery !== this.title) this.moreDetailsOpen = true;
    }
    if (parsed.slot && ['Morning', 'Afternoon', 'Evening', 'Night'].includes(parsed.slot)) {
      this.fallbackSlot = parsed.slot as StopSlot;
    }
    if (parsed.startTime && /^\d{2}:\d{2}$/.test(parsed.startTime)) {
      this.isFlexibleTime = false;
      this.startMin = hhmmToMinutes(parsed.startTime, this.startMin);
      if (parsed.endTime && /^\d{2}:\d{2}$/.test(parsed.endTime)) {
        this.endMin = hhmmToMinutes(parsed.endTime, (this.startMin + 120) % 1440);
      } else {
        this.endMin = (this.startMin + 120) % 1440;
      }
      this.endsNextDay = this.endMin < this.startMin;
    }
    if (typeof parsed.est === 'number' && parsed.est > 0) {
      this.est = Math.round(parsed.est);
    }
    if (parsed.desc) this.desc = parsed.desc.slice(0, 360);
    if (typeof parsed.suggestedDay === 'number' && parsed.suggestedDay >= 1 && parsed.suggestedDay <= trip.totalDays) {
      this.targetDay = Math.round(parsed.suggestedDay);
    }
    this.titleErr = '';
    this.captureError = '';
    this.captureMsg = `Filled from ${sourceLabel} — review details below.`;
    this.opts.showToast(`Filled from ${sourceLabel}.`);
  }

  private async handlePhotoFile(file: File): Promise<void> {
    const trip = this.opts.getTrip();
    if (!trip || this.captureBusy) return;
    if (!/^image\/(jpeg|png|webp)$/i.test(file.type)) {
      this.captureError = 'Please upload a JPG, PNG, or WebP photo or screenshot.';
      this.render();
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      this.captureError = 'Image must be under 5 MB.';
      this.render();
      return;
    }
    this.syncFields();
    this.uploadedPhotoName = file.name;
    this.captureError = '';
    if (navigator.onLine === false) {
      this.captureMsg = 'Offline — enter the stop details below.';
      this.render();
      return;
    }
    this.captureBusy = true;
    this.captureMsg = 'Reading place details…';
    this.setProgress(true);
    this.render();
    try {
      const token = await this.opts.getIdToken();
      if (!token) {
        this.captureError = 'Sign in with Google to extract stops from screenshots.';
        return;
      }
      const image = await compressImageForAi(file);
      const regionHint = trip.days.find((d) => d.day === this.targetDay)?.region || '';
      const res = await fetch('./api/ai', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          mode: 'stop_parse',
          text: this.pasteText.trim(),
          image,
          tripSummary: trip.title,
          totalDays: trip.totalDays,
          activeDay: this.targetDay,
          regionHint,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        stop?: {
          title?: string;
          slot?: string;
          startTime?: string;
          endTime?: string;
          est?: number;
          desc?: string;
          mapQuery?: string;
          suggestedDay?: number;
        } | null;
        error?: string;
        summary?: string;
      };
      if (res.ok && json.stop?.title) {
        this.applyExtractedStop(json.stop, 'screenshot');
      } else {
        this.captureError = json.error || json.summary || 'Could not read place — enter details below.';
      }
    } catch {
      this.captureError = 'Could not reach AI right now — enter details below.';
    } finally {
      this.captureBusy = false;
      this.setProgress(false);
      this.render();
    }
  }

  private async handlePasteExtract(): Promise<void> {
    const trip = this.opts.getTrip();
    if (!trip || this.captureBusy) return;
    const pasteEl = document.getElementById('stop-ed-paste-text') as HTMLTextAreaElement | null;
    if (pasteEl) this.pasteText = pasteEl.value;
    const raw = this.pasteText.trim();
    if (!raw) {
      this.captureError = 'Paste a Google Maps link, WhatsApp message, or place note first.';
      this.render();
      return;
    }
    this.syncFields();
    this.captureError = '';

    // Instant offline Google Maps URL parsing
    const urlMatch = raw.match(/https?:\/\/\S+/i);
    if (urlMatch) {
      const parsedMap = parseGoogleMapsUrl(urlMatch[0]);
      if (parsedMap?.title) {
        this.applyExtractedStop(
          {
            title: parsedMap.title,
            mapQuery: parsedMap.mapQuery || parsedMap.title,
          },
          'Maps link'
        );
        this.render();
        return;
      }
    }

    if (navigator.onLine === false) {
      this.title = raw.slice(0, 140);
      this.captureMsg = 'Filled offline — adjust timings and estimate below.';
      this.render();
      return;
    }

    this.captureBusy = true;
    this.captureMsg = 'Extracting place details…';
    this.setProgress(true);
    this.render();
    try {
      const token = await this.opts.getIdToken();
      if (!token) {
        this.title = raw.slice(0, 140);
        this.captureMsg = 'Sign in with Google for smart extraction — filled title below.';
        return;
      }
      const regionHint = trip.days.find((d) => d.day === this.targetDay)?.region || '';
      const res = await fetch('./api/ai', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          mode: 'stop_parse',
          text: raw,
          tripSummary: trip.title,
          totalDays: trip.totalDays,
          activeDay: this.targetDay,
          regionHint,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        stop?: {
          title?: string;
          slot?: string;
          startTime?: string;
          endTime?: string;
          est?: number;
          desc?: string;
          mapQuery?: string;
          suggestedDay?: number;
        } | null;
        error?: string;
      };
      if (res.ok && json.stop?.title) {
        this.applyExtractedStop(json.stop, 'pasted text');
      } else {
        this.title = raw.slice(0, 140);
        this.captureError = json.error || 'Could not auto-extract details — filled title below.';
      }
    } catch {
      this.title = raw.slice(0, 140);
      this.captureError = 'Could not reach AI right now — filled title below.';
    } finally {
      this.captureBusy = false;
      this.setProgress(false);
      this.render();
    }
  }

  private resetSearchState(): void {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchAbort?.abort();
    this.searchSuggestions = [];
    this.searchStatus = '';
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
    return formatTimeRange12h(this.startMin, this.endMin, this.endsNextDay);
  }

  private renderTimingPreview(): void {
    const el = document.getElementById('stop-ed-timing-preview');
    if (!el) return;
    if (this.isFlexibleTime) {
      el.textContent = `Flexible timing · shown at bottom of Day ${this.targetDay}`;
      el.classList.remove('is-overnight');
      return;
    }
    const dur = computeDurationLabel(this.startMin, this.endMin, this.endsNextDay);
    const startLabel = formatTime12h(this.startMin);
    const endLabel = formatTime12h(this.endMin);
    const trip = this.opts.getTrip();
    const hasNextDay = Boolean(trip?.days.some((d) => d.day === this.targetDay + 1));

    if (this.endsNextDay) {
      const nextLabel = hasNextDay ? `Day ${this.targetDay + 1}` : 'next day';
      el.textContent = `Day ${this.targetDay} · ${startLabel} → ${nextLabel} · ${endLabel}${dur ? ` (${dur})` : ''}`;
      el.classList.add('is-overnight');
      return;
    }

    el.classList.remove('is-overnight');
    el.textContent = `Day ${this.targetDay} · ${startLabel} – ${endLabel}${dur ? ` (${dur})` : ''}`;
  }

  private renderSearchSection(): void {
    const badge = document.getElementById('stop-ed-places-badge');
    const wrap = document.getElementById('stop-ed-suggest-wrap');
    const titleInput = document.getElementById('stop-ed-title') as HTMLInputElement | null;
    const isOnline = typeof navigator === 'undefined' || navigator.onLine !== false;
    const active = isOnline && Boolean(this.placesConfigured);

    if (badge) {
      badge.classList.toggle('is-hidden', !active);
    }
    if (titleInput) {
      titleInput.setAttribute('aria-expanded', active && this.searchSuggestions.length > 0 ? 'true' : 'false');
    }
    if (!wrap) return;

    if (!active) {
      wrap.innerHTML = '';
      wrap.classList.add('is-hidden');
      return;
    }

    const listHtml = this.searchSuggestions.length
      ? '<div id="stop-ed-suggest-list" class="place-suggest-list" role="listbox" aria-label="Place suggestions">' +
        this.searchSuggestions
          .map(
            (s, idx) =>
              `<button type="button" role="option" class="place-suggest-item" data-stop-ed-action="pick-place" data-place-idx="${idx}">` +
                `<span class="place-suggest-main">${escapeHtml(s.title)}</span>` +
                (s.subtitle ? `<span class="place-suggest-sub">${escapeHtml(s.subtitle)}</span>` : '') +
              '</button>'
          )
          .join('') +
        '</div>'
      : '';

    const statusHtml = this.searchStatus
      ? `<p class="exp-stop-hint stop-suggest-status">${escapeHtml(this.searchStatus)}</p>`
      : '';

    if (!listHtml && !statusHtml) {
      wrap.innerHTML = '';
      wrap.classList.add('is-hidden');
      return;
    }

    wrap.innerHTML = statusHtml + listHtml;
    wrap.classList.remove('is-hidden');
  }

  private render(): void {
    const trip = this.opts.getTrip();
    const body = document.getElementById('stop-editor-body');
    const footerEl = document.getElementById('stop-editor-footer');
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
        ? 'Sent to the trip owner for review in Group → Conflicts.'
        : this.mode === 'create'
          ? 'Drop a screenshot, paste a Maps link, or enter details manually.'
          : 'Adjust place, timing, or estimate.';
    }

    const dayOpts = trip.days
      .map(
        (d) =>
          `<option value="${d.day}"${this.targetDay === d.day ? ' selected' : ''}>Day ${d.day} · ${escapeHtml(d.shortDate)} (${escapeHtml(d.region)})</option>`
      )
      .join('');

    const canDelete = this.mode === 'edit_custom' || this.mode === 'edit_plan';
    const deleteLabel = isProposal ? 'Propose Removal' : 'Delete';
    const saveLabel = this.mode === 'create' ? 'Save Stop' : isProposal ? 'Propose Change' : 'Save Changes';
    const startVal = minutesToHHMM(this.startMin);
    const endVal = minutesToHHMM(this.endMin);

    const captureHtml = this.mode === 'create'
      ? '<div class="wizard-hero-card editor-capture-card">' +
          '<div class="wizard-dropzone" id="stop-ed-dropzone">' +
            '<div class="wizard-dropzone-copy">' +
              '<strong>Drop screenshot or ticket</strong>' +
              '<span>JPG, PNG, WebP (max 5 MB) · fills place, time &amp; estimate below</span>' +
            '</div>' +
            `<label class="btn btn-primary btn-sm${this.captureBusy ? ' is-disabled' : ''}" for="stop-ed-photo-input">${this.captureBusy ? 'Reading…' : '+ Upload'}</label>` +
            `<input id="stop-ed-photo-input" type="file" accept="image/jpeg,image/png,image/webp" class="sr-only"${this.captureBusy ? ' disabled' : ''} />` +
          '</div>' +
          (this.uploadedPhotoName
            ? '<div class="wizard-doc-chips mt-xs">' +
                `<span class="wizard-doc-chip"><span>${escapeHtml(this.uploadedPhotoName)}</span></span>` +
              '</div>'
            : '') +
          '<div class="wizard-bookings-toolbar mt-sm">' +
            '<span class="wizard-sub-label">Or enter details</span>' +
            '<div class="wizard-bookings-toolbar-btns">' +
              `<button type="button" class="btn btn-sm btn-ghost" data-stop-ed-action="toggle-paste">${this.showPasteText ? 'Hide paste' : 'Paste text'}</button>` +
            '</div>' +
          '</div>' +
          (this.showPasteText
            ? '<div class="wizard-paste-row mt-xs">' +
                `<textarea id="stop-ed-paste-text" class="text-input wizard-paste-box" rows="2" maxlength="2000" placeholder="Paste a Google Maps link, WhatsApp message, or place note…">${escapeHtml(this.pasteText)}</textarea>` +
                `<button type="button" class="btn btn-sm btn-primary" data-stop-ed-action="extract-paste"${this.captureBusy ? ' disabled' : ''}>Extract</button>` +
              '</div>'
            : '') +
          (this.captureError
            ? `<p class="wizard-field-error mt-xs" role="alert">${escapeHtml(this.captureError)}</p>`
            : this.captureMsg
              ? `<p class="ai-status-msg mt-xs" role="status" aria-live="polite">${escapeHtml(this.captureMsg)}</p>`
              : '') +
        '</div>'
      : '';

    body.innerHTML =
      '<div class="wizard-canvas">' +
        captureHtml +
        '<div class="wizard-hero-card stop-editor-stack">' +
          '<div class="form-field stop-title-field">' +
            '<label for="stop-ed-title" class="stop-title-label">' +
              '<span>Place or activity <span class="req-star" aria-hidden="true">*</span></span>' +
              '<span id="stop-ed-places-badge" class="places-live-hint is-hidden">Mappls autocomplete</span>' +
            '</label>' +
            `<input id="stop-ed-title" type="text" class="text-input${this.titleErr ? ' is-invalid' : ''}" autocomplete="off" role="combobox" aria-autocomplete="list" aria-controls="stop-ed-suggest-list" aria-expanded="false" maxlength="140" placeholder="e.g., Hawa Mahal or Tapri Central" value="${escapeHtml(this.title)}" aria-invalid="${this.titleErr ? 'true' : 'false'}" />` +
            '<div id="stop-ed-suggest-wrap" class="stop-suggest-wrap is-hidden"></div>' +
            (this.titleErr ? `<p class="wizard-field-error" role="alert">${escapeHtml(this.titleErr)}</p>` : '') +
          '</div>' +

          '<div class="form-field">' +
            '<label for="stop-ed-day">Day</label>' +
            `<select id="stop-ed-day" class="form-select">${dayOpts}</select>` +
          '</div>' +

          '<div class="form-field">' +
            '<label for="stop-ed-est">Estimated Cost (₹)</label>' +
            `<input id="stop-ed-est" type="number" min="0" step="10" class="text-input tabular" placeholder="0" value="${this.est > 0 ? this.est : ''}" />` +
          '</div>' +

          '<div class="form-field">' +
            '<label for="stop-ed-desc">Note (optional)</label>' +
            `<input id="stop-ed-desc" type="text" class="text-input" maxlength="360" placeholder="e.g., Entry ticket, reminder, or what not to miss" value="${escapeHtml(this.desc)}" />` +
          '</div>' +
        '</div>' +

        '<div class="exp-section-box stop-timing-box">' +
          '<div class="wizard-subhead">' +
            '<span>Time</span>' +
            `<label class="ui-check ui-check-inline"><input id="stop-ed-flexible" type="checkbox"${this.isFlexibleTime ? ' checked' : ''} /><span>Flexible</span></label>` +
          '</div>' +
          '<div class="stop-native-time-grid mt-xs">' +
            '<div class="form-field">' +
              '<label for="stop-ed-start-time">Start</label>' +
              `<input id="stop-ed-start-time" type="time" class="text-input stop-time-input tabular" value="${startVal}"${this.isFlexibleTime ? ' disabled' : ''} />` +
            '</div>' +
            '<div class="form-field">' +
              '<label for="stop-ed-end-time">End</label>' +
              `<input id="stop-ed-end-time" type="time" class="text-input stop-time-input tabular" value="${endVal}"${this.isFlexibleTime ? ' disabled' : ''} />` +
            '</div>' +
          '</div>' +
          `<label class="ui-check stop-next-day-check mt-sm${this.isFlexibleTime ? ' is-disabled' : ''}">` +
            `<input id="stop-ed-next-day" type="checkbox"${this.endsNextDay && !this.isFlexibleTime ? ' checked' : ''}${this.isFlexibleTime ? ' disabled' : ''} />` +
            '<span>Continues past 12 AM (next day)</span>' +
          '</label>' +
          '<p class="stop-timing-preview mt-xs" id="stop-ed-timing-preview"></p>' +
        '</div>' +

        `<details class="stop-more-details" id="stop-ed-more-details"${this.moreDetailsOpen ? ' open' : ''}>` +
          '<summary class="stop-more-summary">More details <span class="stop-more-hint">Maps link</span></summary>' +
          '<div class="stop-more-body">' +
            '<div class="form-field">' +
              '<label for="stop-ed-map">Google Maps Search Query or Link</label>' +
              `<input id="stop-ed-map" type="text" class="text-input" maxlength="200" placeholder="Place name or paste a Google Maps URL" value="${escapeHtml(this.mapQuery)}" />` +
            '</div>' +
          '</div>' +
        '</details>' +
      '</div>';

    if (footerEl) {
      footerEl.innerHTML =
        '<footer class="wizard-bottom-bar">' +
          '<div class="wizard-bottom-inner editor-footer-inner">' +
            (canDelete
              ? `<button type="button" class="btn btn-sm btn-danger-outline" data-stop-ed-action="delete">${escapeHtml(deleteLabel)}</button>`
              : '<span></span>') +
            '<div class="wizard-bottom-actions">' +
              '<button type="button" class="btn btn-ghost" data-stop-ed-action="close">Cancel</button>' +
              `<button type="button" class="btn btn-primary" data-stop-ed-action="save"${this.captureBusy ? ' disabled' : ''}>${escapeHtml(saveLabel)}</button>` +
            '</div>' +
          '</div>' +
        '</footer>';
    }

    this.renderSearchSection();
    this.renderTimingPreview();
  }

  private syncFields(): void {
    const titleEl = document.getElementById('stop-ed-title') as HTMLInputElement | null;
    const dayEl = document.getElementById('stop-ed-day') as HTMLSelectElement | null;
    const startEl = document.getElementById('stop-ed-start-time') as HTMLInputElement | null;
    const endEl = document.getElementById('stop-ed-end-time') as HTMLInputElement | null;
    const estEl = document.getElementById('stop-ed-est') as HTMLInputElement | null;
    const mapEl = document.getElementById('stop-ed-map') as HTMLInputElement | null;
    const descEl = document.getElementById('stop-ed-desc') as HTMLInputElement | null;
    const moreEl = document.getElementById('stop-ed-more-details') as HTMLDetailsElement | null;

    if (titleEl) this.title = titleEl.value.trim();
    if (dayEl) this.targetDay = Number(dayEl.value) || this.targetDay;
    if (startEl && startEl.value) this.startMin = hhmmToMinutes(startEl.value, this.startMin);
    if (endEl && endEl.value) this.endMin = hhmmToMinutes(endEl.value, this.endMin);
    if (estEl) this.est = Math.max(0, Math.round(Number(estEl.value) || 0));
    if (mapEl) this.mapQuery = mapEl.value.trim();
    if (descEl) this.desc = descEl.value.trim();
    if (moreEl) this.moreDetailsOpen = moreEl.open;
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
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchAbort?.abort();
    const isOnline = typeof navigator === 'undefined' || navigator.onLine !== false;
    if (!isOnline || !this.placesConfigured) return;

    const trimmed = raw.trim();
    if (trimmed.length < 3 || /^https?:\/\//i.test(trimmed)) {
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
    }, 350);
  }

  private async runAutocomplete(query: string, cacheKey: string): Promise<void> {
    this.searchAbort?.abort();
    const ctrl = new AbortController();
    this.searchAbort = ctrl;
    const trip = this.opts.getTrip();
    const regionHint = trip?.days.find((d) => d.day === this.targetDay)?.region || '';
    try {
      const token = await this.opts.getIdToken();
      if (ctrl.signal.aborted) return;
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

  private applyPickedSuggestion(suggestion: PlaceSuggestion): void {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchAbort?.abort();
    this.syncFields();
    this.title = suggestion.title;
    this.mapQuery = suggestion.mapQuery || suggestion.title;
    this.searchSuggestions = [];
    this.searchStatus = 'Location filled — set timings below if needed.';

    if (this.titleErr) {
      this.titleErr = '';
      this.render();
      return;
    }

    const titleEl = document.getElementById('stop-ed-title') as HTMLInputElement | null;
    const mapEl = document.getElementById('stop-ed-map') as HTMLInputElement | null;
    if (titleEl) titleEl.value = this.title;
    if (mapEl) mapEl.value = this.mapQuery;
    this.renderSearchSection();
  }

  private wireEvents(): void {
    document.addEventListener('click', (e) => {
      const target = e.target as HTMLElement | null;
      if (this.modal?.classList.contains('is-open') && this.searchSuggestions.length && !target?.closest('.stop-title-field')) {
        this.searchSuggestions = [];
        this.searchStatus = '';
        this.renderSearchSection();
      }
      const btn = target?.closest('[data-stop-ed-action]') as HTMLElement | null;
      if (!btn || !this.modal?.contains(btn)) return;
      const action = btn.getAttribute('data-stop-ed-action');

      if (action === 'close') {
        this.close();
        return;
      }
      if (action === 'toggle-paste') {
        const pasteEl = document.getElementById('stop-ed-paste-text') as HTMLTextAreaElement | null;
        if (pasteEl) this.pasteText = pasteEl.value;
        this.syncFields();
        this.showPasteText = !this.showPasteText;
        this.captureError = '';
        this.render();
        if (this.showPasteText) document.getElementById('stop-ed-paste-text')?.focus();
        return;
      }
      if (action === 'extract-paste') {
        void this.handlePasteExtract();
        return;
      }
      if (action === 'delete' && this.origStop && (this.mode === 'edit_custom' || this.mode === 'edit_plan')) {
        const id = this.origStop.id;
        const day = this.origDay;
        this.close();
        this.opts.deleteStop(id, day);
        return;
      }
      if (action === 'pick-place') {
        const idx = Number(btn.getAttribute('data-place-idx'));
        const picked = Number.isInteger(idx) ? this.searchSuggestions[idx] : undefined;
        if (picked) this.applyPickedSuggestion(picked);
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
        const derivedSlot = inferSlotFromMinutes(this.isFlexibleTime ? null : this.startMin, this.fallbackSlot);
        const stop: TripStop = {
          ...(this.origStop || {
            id: makeSafeId('cs'),
            tags: ['cafes'],
            isCustom: true,
          }),
          day: this.targetDay,
          legId: dayObj?.legId || this.origStop?.legId,
          slot: derivedSlot,
          time: this.getCurrentTimeString(),
          title: this.title,
          desc: this.desc,
          highlights: this.origStop?.highlights || [],
          maps: [{ label: 'Open in Maps', query: cleanQuery }],
          mapQuery: cleanQuery,
          est: this.est,
          estNote: undefined,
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
      if (target.id === 'stop-ed-photo-input') {
        const inputEl = target as HTMLInputElement;
        const file = inputEl.files?.[0];
        if (file) void this.handlePhotoFile(file);
        inputEl.value = '';
        return;
      }
      if (target.id === 'stop-ed-flexible') {
        this.syncFields();
        this.isFlexibleTime = (target as HTMLInputElement).checked;
        if (this.isFlexibleTime) this.endsNextDay = false;
        this.render();
        return;
      }
      if (target.id === 'stop-ed-next-day') {
        this.syncFields();
        this.endsNextDay = (target as HTMLInputElement).checked;
        this.renderTimingPreview();
        return;
      }
      if (target.id === 'stop-ed-day' || target.id === 'stop-ed-start-time' || target.id === 'stop-ed-end-time') {
        this.syncFields();
        if (
          !this.isFlexibleTime &&
          (target.id === 'stop-ed-start-time' || target.id === 'stop-ed-end-time')
        ) {
          const nextEl = document.getElementById('stop-ed-next-day') as HTMLInputElement | null;
          if (this.endMin < this.startMin && !this.endsNextDay) {
            this.endsNextDay = true;
            if (nextEl) nextEl.checked = true;
          }
        }
        this.renderTimingPreview();
      }
    });

    document.addEventListener('input', (e) => {
      const target = e.target as HTMLInputElement | null;
      if (!target || !this.modal?.contains(target)) return;
      if (target.id === 'stop-ed-paste-text') {
        this.pasteText = target.value;
        return;
      }
      if (target.id === 'stop-ed-title') {
        if (/^https?:\/\//i.test(target.value.trim())) {
          this.searchSuggestions = [];
          this.searchStatus = '';
          this.renderSearchSection();
          this.applyGoogleMapsUrlIfPresent(target.value.trim(), 'title');
          return;
        }
        this.scheduleAutocomplete(target.value);
        return;
      }
      if (target.id === 'stop-ed-map' && /^https?:\/\//i.test(target.value.trim())) {
        this.applyGoogleMapsUrlIfPresent(target.value.trim(), 'map');
      }
    });

    this.modal?.addEventListener('dragover', (e) => {
      const target = e.target as HTMLElement | null;
      const dz = target?.closest('#stop-ed-dropzone');
      if (!dz) return;
      e.preventDefault();
      dz.classList.add('is-dragover');
    });
    this.modal?.addEventListener('dragleave', (e) => {
      const target = e.target as HTMLElement | null;
      const dz = target?.closest('#stop-ed-dropzone');
      if (dz && !dz.contains(e.relatedTarget as Node | null)) dz.classList.remove('is-dragover');
    });
    this.modal?.addEventListener('drop', (e) => {
      const target = e.target as HTMLElement | null;
      const dz = target?.closest('#stop-ed-dropzone');
      if (!dz) return;
      e.preventDefault();
      dz.classList.remove('is-dragover');
      const file = e.dataTransfer?.files?.[0];
      if (file) void this.handlePhotoFile(file);
    });
  }
}
