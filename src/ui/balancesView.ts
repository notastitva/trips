import {
  buildUpiPayUrl,
  computePersonalExpenseImpact,
  computeSimplifiedSettlements,
  computeTravelerBalances,
  isValidUpiId,
  parseQuickExpenseOffline,
  resolveExpensePayers,
  validateExpenseSplit,
} from '../shared/splits.ts';
import {
  makeSafeId,
  type ExpenseEntry,
  type SettlementEntry,
  type SplitMode,
  type TripDefinition,
} from '../shared/tripModel.ts';
import { closeManagedModal, openManagedModal } from '../shared/modalFocus.ts';
import { buildExpenseCategoryIconSvg, compressImageForAi, escapeHtml, formatINR, renderAvatar } from './domUtils.ts';

export type ExpenseListFilter = 'all' | 'i_paid' | 'my_share';

export interface ExpenseStopOption {
  id: string;
  title: string;
  est?: number;
  tags?: string[];
}

export interface BalancesViewOptions {
  getTrip: () => TripDefinition | null;
  getExpenses: () => ExpenseEntry[];
  getSettlements: () => SettlementEntry[];
  getDefaultPayerId: () => string;
  getIdToken?: () => Promise<string>;
  getExpenseFilter?: () => ExpenseListFilter;
  getActiveDay?: () => number;
  getStopsForDay?: (day: number) => ExpenseStopOption[];
  getMemberName?: (uid: string) => string;
  getActiveMemberUids?: () => string[] | null;
  getPendingInviteCount?: () => number;
  isExpenseQueued?: (id: string) => boolean;
  getJustSavedExpenseId?: () => string;
  openManageMembers?: () => void;
  saveExpense: (exp: ExpenseEntry) => void;
  deleteExpense: (id: string) => void;
  saveSettlement: (st: SettlementEntry) => void;
  deleteSettlement: (id: string) => void;
  showToast: (msg: string) => void;
}

export class BalancesViewController {
  private opts: BalancesViewOptions;
  private modal: HTMLElement | null;
  private editingDraft: ExpenseEntry | null = null;
  private isEditingExisting = false;
  private dayChosen = false;
  private multiPayerOpen = false;
  private settledDrawerOpen = false;
  private editorErrors: Record<string, string> = {};
  private editedExactIds = new Set<string>();
  private upiEditKey = '';

  // Booking-style capture strip state (Add mode only)
  private showPasteText = false;
  private pasteText = '';
  private captureBusy = false;
  private captureMsg = '';
  private captureError = '';
  private uploadedReceiptName = '';

  constructor(opts: BalancesViewOptions) {
    this.opts = opts;
    this.modal = document.getElementById('expense-editor-modal');
    this.wireEvents();
  }

  private upiStorageKey(tripId: string): string {
    return `tpg_upi_ids_v1_${tripId}`;
  }

  private loadUpiIds(tripId: string): Record<string, string> {
    try {
      const raw = window.localStorage.getItem(this.upiStorageKey(tripId));
      const parsed = raw ? (JSON.parse(raw) as unknown) : null;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, string>)
        : {};
    } catch {
      return {};
    }
  }

  private saveUpiId(tripId: string, travelerId: string, upiId: string): void {
    try {
      const map = this.loadUpiIds(tripId);
      const clean = upiId.trim().toLowerCase();
      if (clean) map[travelerId] = clean;
      else delete map[travelerId];
      window.localStorage.setItem(this.upiStorageKey(tripId), JSON.stringify(map));
    } catch {
      /* ignore storage quota issues */
    }
  }

  public renderBalancesCard(): void {
    const root = document.getElementById('balances-card-root');
    const trip = this.opts.getTrip();
    if (!root || !trip) return;

    const expenses = this.opts.getExpenses();
    const settlements = this.opts.getSettlements();
    const balances = computeTravelerBalances(expenses, settlements, trip.travelers);
    const suggested = computeSimplifiedSettlements(balances);
    const totalSpend = expenses.reduce((s, e) => s + (e.amount || 0), 0);

    if (trip.travelers.length <= 1 && !expenses.length) {
      const pendingCount = this.opts.getPendingInviteCount?.() || 0;
      const msg =
        pendingCount > 0
          ? `<strong>${pendingCount} email invite${pendingCount === 1 ? '' : 's'} pending confirmation.</strong> Invited friends appear in splits automatically once they accept with Google.`
          : 'Invite friends or family by Google email to split expenses and track who paid what.';
      root.innerHTML =
        '<div class="balances-empty">' +
          `<p class="m-0">${msg}</p>` +
          (this.opts.openManageMembers
            ? `<button type="button" class="btn btn-sm btn-primary mt-sm" data-bal-action="manage-members">${pendingCount > 0 ? 'Manage Pending Invites' : 'Invite by Email'}</button>`
            : '') +
        '</div>';
      return;
    }

    const viewerId = this.opts.getDefaultPayerId() || trip.travelers[0]?.id || 'tr_me';
    const myBal = balances.find((b) => b.travelerId === viewerId);
    let personalBannerHtml = '';
    if (myBal && expenses.length > 0) {
      const stateClass = myBal.netBalance > 0 ? 'is-positive' : myBal.netBalance < 0 ? 'is-negative' : 'is-even';
      const headline =
        myBal.netBalance > 0
          ? `You are owed <strong class="tabular">${escapeHtml(formatINR(myBal.netBalance))}</strong>`
          : myBal.netBalance < 0
            ? `You owe <strong class="tabular">${escapeHtml(formatINR(-myBal.netBalance))}</strong>`
            : 'You are all settled up';
      const subline = `You paid ${escapeHtml(formatINR(myBal.totalPaid))} · Your share ${escapeHtml(formatINR(myBal.totalShare))}`;
      personalBannerHtml =
        `<div class="budget-personal-banner ${stateClass}">` +
          `<div class="budget-personal-headline">${headline}</div>` +
          `<div class="budget-personal-sub tabular">${subline}</div>` +
        '</div>';
    }

    const peopleHtml = balances
      .map((b) => {
        const netClass = b.netBalance > 0 ? 'is-positive' : b.netBalance < 0 ? 'is-negative' : 'is-even';
        const netLabel =
          b.netBalance > 0
            ? 'gets back'
            : b.netBalance < 0
              ? 'owes'
              : 'settled';
        const netAmt =
          b.netBalance !== 0 ? formatINR(Math.abs(b.netBalance)) : '₹0';
        return (
          '<div class="balance-person-row">' +
            '<div class="balance-person-left">' +
              renderAvatar(b.name, b.color, 'md') +
              '<div class="balance-person-info">' +
                `<strong>${escapeHtml(b.name)}${b.isFormer ? ' <span class="guest-pill">Former</span>' : b.isGuest ? ' <span class="guest-pill">Guest</span>' : ''}</strong>` +
                `<span class="tabular">Paid ${escapeHtml(formatINR(b.totalPaid))} · Share ${escapeHtml(formatINR(b.totalShare))}</span>` +
              '</div>' +
            '</div>' +
            `<div class="balance-net-col ${netClass}">` +
              `<span class="balance-net-label">${netLabel}</span>` +
              `<span class="balance-net tabular">${escapeHtml(netAmt)}</span>` +
            '</div>' +
          '</div>'
        );
      })
      .join('');

    const upiIds = this.loadUpiIds(trip.id);
    const settleHtml = suggested.length
      ? '<div class="settle-list">' +
        suggested
          .map((st) => {
            const rowKey = `${st.fromTravelerId}__${st.toTravelerId}`;
            const savedUpi = upiIds[st.toTravelerId] || '';
            const upiUrl = savedUpi
              ? buildUpiPayUrl({
                  upiId: savedUpi,
                  payeeName: st.toName,
                  amount: st.amount,
                  note: `${trip.title} settlement`,
                })
              : null;
            const isEditingUpi = this.upiEditKey === rowKey;
            const upiBtnHtml = upiUrl
              ? `<a href="${escapeHtml(upiUrl)}" class="btn btn-sm" aria-label="Pay ${escapeHtml(st.toName)} ${escapeHtml(formatINR(st.amount))} via UPI">UPI Pay</a>`
              : `<button type="button" class="btn btn-sm" data-bal-action="toggle-upi-edit" data-key="${escapeHtml(rowKey)}">UPI Pay</button>`;
            const upiEditorHtml = isEditingUpi
              ? '<div class="settle-upi-row">' +
                  `<input type="text" class="form-input settle-upi-input" id="settle-upi-input-${escapeHtml(rowKey)}" placeholder="${escapeHtml(st.toName)}'s UPI ID (name@bank)" value="${escapeHtml(savedUpi)}" autocomplete="off" />` +
                  `<button type="button" class="btn btn-sm btn-primary" data-bal-action="save-upi-id" data-key="${escapeHtml(rowKey)}" data-to="${escapeHtml(st.toTravelerId)}">Save</button>` +
                  `<button type="button" class="btn btn-sm btn-ghost" data-bal-action="cancel-upi-edit">Cancel</button>` +
                '</div>'
              : '';
            return (
              '<div class="settle-row-wrap">' +
                '<div class="settle-row">' +
                  `<span class="settle-text"><strong>${escapeHtml(st.fromName)}</strong> → <strong>${escapeHtml(st.toName)}</strong> · <strong class="tabular">${escapeHtml(formatINR(st.amount))}</strong></span>` +
                  '<div class="settle-actions">' +
                    upiBtnHtml +
                    (savedUpi
                      ? `<button type="button" class="btn btn-sm btn-ghost" data-bal-action="toggle-upi-edit" data-key="${escapeHtml(rowKey)}" title="Edit saved UPI ID">Edit UPI</button>`
                      : '') +
                    '<button type="button" class="btn btn-sm btn-primary" data-bal-action="mark-settled" ' +
                      `data-from="${escapeHtml(st.fromTravelerId)}" data-to="${escapeHtml(st.toTravelerId)}" data-amount="${st.amount}">` +
                      'Mark Settled' +
                    '</button>' +
                  '</div>' +
                '</div>' +
                upiEditorHtml +
              '</div>'
            );
          })
          .join('') +
        '</div>'
      : '<p class="settle-all-good">Everyone is completely settled up!</p>';

    const historyHtml = settlements.length
      ? '<div class="settled-history-wrap">' +
          `<button type="button" class="inline-disclosure-btn" data-bal-action="toggle-settled-history" aria-expanded="${this.settledDrawerOpen ? 'true' : 'false'}">` +
            `Recorded Settlements (${settlements.length})` +
          '</button>' +
          (this.settledDrawerOpen
            ? '<div class="settled-history-list">' +
              settlements
                .slice()
                .sort((a, b) => b.settledAt - a.settledAt)
                .map((st) => {
                  const fromName = trip.travelers.find((t) => t.id === st.fromTravelerId)?.name || 'Traveler';
                  const toName = trip.travelers.find((t) => t.id === st.toTravelerId)?.name || 'Traveler';
                  return (
                    '<div class="settled-history-row">' +
                      `<span>${escapeHtml(fromName)} → ${escapeHtml(toName)} · <strong class="tabular">${escapeHtml(formatINR(st.amount))}</strong></span>` +
                      `<button type="button" class="btn btn-sm btn-ghost" data-bal-action="delete-settlement" data-id="${escapeHtml(st.id)}">Undo</button>` +
                    '</div>'
                  );
                })
                .join('') +
              '</div>'
            : '') +
        '</div>'
      : '';

    root.innerHTML =
      personalBannerHtml +
      '<div class="balances-head-row">' +
        '<div class="balances-head-center">' +
          '<h2 class="section-title">Who Paid What</h2>' +
          `<p class="section-subtitle">${trip.travelers.length} travelers · ${expenses.length} expense${expenses.length === 1 ? '' : 's'} · Total ${escapeHtml(formatINR(totalSpend))}</p>` +
        '</div>' +
      '</div>' +
      `<div class="balance-person-list">${peopleHtml}</div>` +
      '<div class="settle-section">' +
        '<h3 class="settle-heading">Settle Up</h3>' +
        settleHtml +
        historyHtml +
      '</div>';
  }

  public renderExpensesFeed(): void {
    const root = document.getElementById('expenses-list-root');
    const trip = this.opts.getTrip();
    if (!root || !trip) return;

    const viewerId = this.opts.getDefaultPayerId() || trip.travelers[0]?.id || 'tr_me';
    const filter: ExpenseListFilter = this.opts.getExpenseFilter?.() || 'all';
    const allExpenses = this.opts.getExpenses();

    if (!allExpenses.length) {
      root.innerHTML =
        '<p class="wallet-summary-empty m-0">No expenses logged yet. Use Quick Add above or tap <strong>+</strong> to split with your group.</p>';
      return;
    }

    const filtered = allExpenses.filter((exp) => {
      if (filter === 'all') return true;
      const impact = computePersonalExpenseImpact(exp, trip.travelers, viewerId);
      if (filter === 'i_paid') return impact.viewerPaid > 0;
      return impact.viewerShare > 0;
    });

    if (!filtered.length) {
      root.innerHTML =
        '<p class="wallet-summary-empty m-0">No matching expenses for this filter.</p>';
      return;
    }

    const sorted = filtered
      .slice()
      .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0) || b.day - a.day);
    const dayMeta = new Map(trip.days.map((d) => [d.day, d]));
    const stopTitleById = new Map<string, string>();
    for (const d of trip.days) {
      const stops = this.opts.getStopsForDay ? this.opts.getStopsForDay(d.day) : d.stops;
      for (const st of stops) {
        if (st.id && st.title) stopTitleById.set(st.id, st.title);
      }
    }
    const justSavedId = this.opts.getJustSavedExpenseId?.() || '';

    const rowsHtml = sorted
      .map((exp) => {
        const impact = computePersonalExpenseImpact(exp, trip.travelers, viewerId);
        const isQueued = Boolean(this.opts.isExpenseQueued?.(exp.id));
        const syncPill = isQueued ? ' <span class="invite-status-pill is-pending">Queued</span>' : '';
        const savedClass = justSavedId && exp.id === justSavedId ? ' is-just-saved' : '';
        const actorUid = exp.updatedByUid || exp.createdByUid || '';
        const actorName = actorUid && this.opts.getMemberName ? this.opts.getMemberName(actorUid) : '';

        const dNum = Number.isFinite(exp.day) ? exp.day : 0;
        const dMeta = dNum > 0 ? dayMeta.get(dNum) : undefined;
        const whenLabel = dNum > 0 ? (dMeta?.shortDate ? `Day ${dNum} (${dMeta.shortDate})` : `Day ${dNum}`) : 'Pre-Trip';
        const linkedTitle = exp.linkedItemId ? stopTitleById.get(exp.linkedItemId) || '' : '';
        const metaParts = [whenLabel, impact.payerSummary];
        if (linkedTitle && linkedTitle.toLowerCase() !== exp.title.trim().toLowerCase()) {
          metaParts.push(linkedTitle);
        }
        if (actorName && !impact.payerSummary.toLowerCase().includes(actorName.toLowerCase())) {
          metaParts.push(`by ${actorName}`);
        }
        const metaLine = metaParts.join(' · ');

        let impactClass = 'is-even';
        let impactTop = 'settled';
        let impactSub = formatINR(exp.amount);
        if (impact.status === 'lent') {
          impactClass = 'is-positive';
          impactTop = 'you lent';
          impactSub = formatINR(impact.netAmount);
        } else if (impact.status === 'borrowed') {
          impactClass = 'is-negative';
          impactTop = 'you borrowed';
          impactSub = formatINR(impact.netAmount);
        } else if (impact.status === 'not_involved') {
          impactClass = 'is-muted';
          impactTop = 'not involved';
          impactSub = formatINR(exp.amount);
        }

        return (
          `<button type="button" class="expense-feed-row expense-feed-row-btn${savedClass}" data-bal-action="edit-expense" data-id="${escapeHtml(exp.id)}" aria-label="Edit ${escapeHtml(exp.title)}, ${escapeHtml(formatINR(exp.amount))}">` +
            `<span class="expense-cat-badge" aria-hidden="true">${buildExpenseCategoryIconSvg(exp.category)}</span>` +
            '<span class="expense-feed-main">' +
              `<span class="expense-feed-title">${escapeHtml(exp.title)}${syncPill}</span>` +
              `<span class="expense-feed-meta">${escapeHtml(metaLine)}</span>` +
              (exp.note ? `<span class="expense-feed-note">${escapeHtml(exp.note)}</span>` : '') +
            '</span>' +
            `<span class="expense-feed-right ${impactClass}">` +
              `<span class="expense-impact-label">${escapeHtml(impactTop)}</span>` +
              `<span class="expense-feed-amt tabular">${escapeHtml(impactSub)}</span>` +
              `<span class="expense-total-sub tabular">${impact.status === 'lent' || impact.status === 'borrowed' ? `of ${escapeHtml(formatINR(exp.amount))}` : 'total'}</span>` +
            '</span>' +
          '</button>'
        );
      })
      .join('');

    root.innerHTML = `<div class="expense-feed">${rowsHtml}</div>`;
  }

  public openExpenseEditor(prefill?: Partial<ExpenseEntry>): void {
    const trip = this.opts.getTrip();
    if (!trip) return;
    this.editedExactIds.clear();
    const defaultPayerId = this.opts.getDefaultPayerId() || trip.travelers[0]?.id || 'tr_me';
    const existing = prefill?.id ? this.opts.getExpenses().find((e) => e.id === prefill.id) : null;

    if (existing) {
      this.isEditingExisting = true;
      this.dayChosen = true;
      this.editingDraft = {
        ...existing,
        payers: existing.payers.map((p) => ({ ...p })),
        participants: existing.participants.map((p) => ({ ...p })),
      };
      this.multiPayerOpen = existing.payers.length > 1;
    } else {
      this.isEditingExisting = false;
      this.dayChosen = prefill?.day !== undefined || Boolean(prefill?.linkedItemId);
      const defaultPool = this.getEligibleTravelers(trip);
      const poolIds = new Set(defaultPool.map((t) => t.id));
      const defaultActivePayer = defaultPool.some((t) => t.id === defaultPayerId)
        ? defaultPayerId
        : defaultPool[0]?.id || defaultPayerId;
      const amount = Math.max(0, Math.round(Number(prefill?.amount) || 0));
      const filteredPayers = (prefill?.payers || [])
        .filter((p) => poolIds.has(p.travelerId))
        .map((p) => ({ ...p }));
      const payers = filteredPayers.length
        ? filteredPayers
        : [{ travelerId: defaultActivePayer, amount }];
      const filteredParticipants = (prefill?.participants || [])
        .filter((p) => poolIds.has(p.travelerId))
        .map((p) => ({ ...p }));
      this.editingDraft = {
        id: makeSafeId('ex'),
        ...(prefill?.linkedItemId ? { linkedItemId: prefill.linkedItemId } : {}),
        title: prefill?.title || '',
        day: prefill?.day ?? this.opts.getActiveDay?.() ?? 1,
        category: prefill?.category || 'dining',
        paymentMode: prefill?.paymentMode || trip.paymentBuckets[1]?.id || trip.paymentBuckets[0]?.id || 'upi_card',
        amount,
        payers,
        splitMode: prefill?.splitMode || 'equal',
        participants: filteredParticipants.length
          ? filteredParticipants
          : defaultPool.map((t) => ({ travelerId: t.id, shares: 1 })),
        note: prefill?.note || '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      this.multiPayerOpen = payers.length > 1;
    }

    this.editorErrors = {};
    this.showPasteText = false;
    this.pasteText = '';
    this.captureBusy = false;
    this.captureMsg = '';
    this.captureError = '';
    this.uploadedReceiptName = '';
    this.renderEditorModal();
    openManagedModal(this.modal);
  }

  private setProgress(active: boolean): void {
    const el = document.getElementById('expense-editor-progress');
    if (el) el.classList.toggle('is-hidden', !active);
  }

  private applyExtractedExpense(
    parsed: {
      amount?: number;
      title?: string;
      paymentMode?: string;
      category?: string;
      suggestedDay?: number;
      paidByTravelerId?: string;
      splitMode?: 'equal' | 'selected';
      participantIds?: string[];
      note?: string;
    },
    sourceLabel: string
  ): void {
    const trip = this.opts.getTrip();
    const draft = this.editingDraft;
    if (!trip || !draft) return;
    const pool = this.getEligibleTravelers(trip);
    const poolIds = new Set(pool.map((t) => t.id));
    const defaultPayerId = this.opts.getDefaultPayerId();
    const safePayer = parsed.paidByTravelerId && poolIds.has(parsed.paidByTravelerId)
      ? parsed.paidByTravelerId
      : poolIds.has(defaultPayerId)
        ? defaultPayerId
        : pool[0]?.id || defaultPayerId;
    const amt = Math.max(0, Math.round(Number(parsed.amount) || 0));

    if (parsed.title) draft.title = parsed.title.slice(0, 120);
    if (amt > 0) draft.amount = amt;
    if (typeof parsed.suggestedDay === 'number' && parsed.suggestedDay >= 1 && parsed.suggestedDay <= trip.totalDays) {
      draft.day = Math.round(parsed.suggestedDay);
      this.dayChosen = true;
    } else if (!this.dayChosen) {
      draft.day = this.opts.getActiveDay?.() ?? 1;
      this.dayChosen = true;
    }
    if (parsed.category && trip.spendCategories.some((c) => c.id === parsed.category)) {
      draft.category = parsed.category;
    }
    if (parsed.paymentMode && trip.paymentBuckets.some((b) => b.id === parsed.paymentMode)) {
      draft.paymentMode = parsed.paymentMode;
    }
    if (parsed.note) draft.note = parsed.note.slice(0, 240);

    draft.payers = [{ travelerId: safePayer, amount: draft.amount }];
    this.multiPayerOpen = false;
    const safeParts = (parsed.participantIds || []).filter((id) => poolIds.has(id));
    if (parsed.splitMode === 'selected' && safeParts.length > 0) {
      draft.splitMode = 'selected';
      draft.participants = safeParts.map((id) => ({ travelerId: id }));
    } else if (draft.splitMode === 'equal') {
      draft.participants = pool.map((t) => ({ travelerId: t.id, shares: 1 }));
    }
    this.editorErrors = {};
    this.captureError = '';
    this.captureMsg = `Filled from ${sourceLabel} — review details and split below.`;
    this.opts.showToast(`Filled from ${sourceLabel}.`);
  }

  private async handleReceiptFile(file: File): Promise<void> {
    const trip = this.opts.getTrip();
    if (!trip || !this.editingDraft || this.captureBusy) return;
    if (!/^image\/(jpeg|png|webp)$/i.test(file.type)) {
      this.captureError = 'Please upload a JPG, PNG, or WebP receipt photo.';
      this.renderEditorModal();
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      this.captureError = 'Receipt image must be under 5 MB.';
      this.renderEditorModal();
      return;
    }
    this.syncEditorFields();
    this.uploadedReceiptName = file.name;
    this.captureError = '';
    if (navigator.onLine === false) {
      this.captureMsg = 'Offline — enter the bill details below.';
      this.renderEditorModal();
      return;
    }
    this.captureBusy = true;
    this.captureMsg = 'Reading receipt…';
    this.setProgress(true);
    this.renderEditorModal();
    try {
      const idToken = (await this.opts.getIdToken?.()) || '';
      if (!idToken) {
        this.captureError = 'Sign in with Google to scan receipts automatically.';
        return;
      }
      const image = await compressImageForAi(file);
      const activeTravelers = this.getEligibleTravelers(trip);
      const res = await fetch('./api/ai', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          mode: 'expense',
          note: this.pasteText.trim(),
          image,
          tripSummary: trip.title,
          totalDays: trip.totalDays,
          activeDay: this.editingDraft.day || this.opts.getActiveDay?.() || 1,
          travelers: activeTravelers.map((t) => ({ id: t.id, name: t.name })),
          paymentModes: trip.paymentBuckets.map((b) => b.id),
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        expense?: {
          amount: number;
          title: string;
          paymentMode: string;
          category: string;
          suggestedDay: number;
          paidByTravelerId: string;
          splitMode: 'equal' | 'selected';
          participantIds: string[];
          note: string;
        };
        error?: string;
      };
      if (res.ok && json.expense) {
        this.applyExtractedExpense(json.expense, 'receipt');
      } else {
        this.captureError = json.error || 'Could not read receipt — enter details below.';
      }
    } catch {
      this.captureError = 'Could not reach AI right now — enter details below.';
    } finally {
      this.captureBusy = false;
      this.setProgress(false);
      this.renderEditorModal();
    }
  }

  private async handlePasteExtract(): Promise<void> {
    const trip = this.opts.getTrip();
    if (!trip || !this.editingDraft || this.captureBusy) return;
    const pasteEl = document.getElementById('exp-ed-paste-text') as HTMLTextAreaElement | null;
    if (pasteEl) this.pasteText = pasteEl.value;
    const raw = this.pasteText.trim();
    if (!raw) {
      this.captureError = 'Paste a UPI alert, bank SMS, or quick expense note first.';
      this.renderEditorModal();
      return;
    }
    this.syncEditorFields();
    this.captureError = '';
    const activeTravelers = this.getEligibleTravelers(trip);
    const modeIds = trip.paymentBuckets.map((b) => b.id);
    const defaultPayerId = this.opts.getDefaultPayerId();

    const applyOffline = () => {
      const parsed = parseQuickExpenseOffline(raw, activeTravelers, defaultPayerId, modeIds);
      this.applyExtractedExpense(
        {
          amount: parsed.amount,
          title: parsed.title,
          paymentMode: parsed.paymentMode,
          category: parsed.category,
          paidByTravelerId: parsed.paidByTravelerId,
          splitMode: parsed.splitMode === 'selected' ? 'selected' : 'equal',
          participantIds: parsed.participantIds,
        },
        'pasted text'
      );
    };

    if (navigator.onLine === false || !this.opts.getIdToken) {
      applyOffline();
      this.renderEditorModal();
      return;
    }

    this.captureBusy = true;
    this.captureMsg = 'Extracting expense details…';
    this.setProgress(true);
    this.renderEditorModal();
    try {
      const idToken = await this.opts.getIdToken();
      if (!idToken) {
        applyOffline();
        return;
      }
      const res = await fetch('./api/ai', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          mode: 'expense',
          note: raw,
          tripSummary: trip.title,
          totalDays: trip.totalDays,
          activeDay: this.editingDraft.day || this.opts.getActiveDay?.() || 1,
          travelers: activeTravelers.map((t) => ({ id: t.id, name: t.name })),
          paymentModes: modeIds,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        expense?: {
          amount: number;
          title: string;
          paymentMode: string;
          category: string;
          suggestedDay: number;
          paidByTravelerId: string;
          splitMode: 'equal' | 'selected';
          participantIds: string[];
          note: string;
        };
      };
      if (res.ok && json.expense) {
        this.applyExtractedExpense(json.expense, 'pasted text');
      } else {
        applyOffline();
      }
    } catch {
      applyOffline();
    } finally {
      this.captureBusy = false;
      this.setProgress(false);
      this.renderEditorModal();
    }
  }

  private isTravelerInactive(t: { uid?: string; isFormer?: boolean }): boolean {
    if (t.isFormer) return true;
    const activeUids = this.opts.getActiveMemberUids?.();
    if (activeUids && activeUids.length > 0 && t.uid && !activeUids.includes(t.uid)) {
      return true;
    }
    return false;
  }

  private getEligibleTravelers(trip: TripDefinition) {
    const active = trip.travelers.filter((t) => !this.isTravelerInactive(t));
    return active.length ? active : trip.travelers;
  }

  private getSelectablePayers(trip: TripDefinition, draft: ExpenseEntry) {
    const existingIds = new Set(
      this.isEditingExisting ? draft.payers.filter((p) => p.amount > 0).map((p) => p.travelerId) : []
    );
    const list = trip.travelers.filter((t) => !this.isTravelerInactive(t) || existingIds.has(t.id));
    return list.length ? list : trip.travelers;
  }

  private getSelectableParticipants(trip: TripDefinition, draft: ExpenseEntry) {
    const existingIds = new Set(
      this.isEditingExisting ? draft.participants.map((p) => p.travelerId) : []
    );
    const list = trip.travelers.filter((t) => !this.isTravelerInactive(t) || existingIds.has(t.id));
    return list.length ? list : trip.travelers;
  }

  public closeEditor(): void {
    this.editingDraft = null;
    this.isEditingExisting = false;
    this.dayChosen = false;
    this.editorErrors = {};
    this.showPasteText = false;
    this.pasteText = '';
    this.captureBusy = false;
    this.captureMsg = '';
    this.captureError = '';
    this.uploadedReceiptName = '';
    this.setProgress(false);
    closeManagedModal(this.modal);
  }

  private renderEditorModal(): void {
    const body = document.getElementById('expense-editor-body');
    const footerEl = document.getElementById('expense-editor-footer');
    const titleEl = document.getElementById('expense-editor-title');
    const subEl = document.getElementById('expense-editor-subtitle');
    const trip = this.opts.getTrip();
    const draft = this.editingDraft;
    if (!body || !trip || !draft) return;

    if (titleEl) titleEl.textContent = this.isEditingExisting ? 'Edit Expense' : 'Add Expense';
    if (subEl) {
      subEl.textContent = this.isEditingExisting
        ? 'Adjust amount, payer, or how it is split.'
        : 'Scan a bill, paste UPI/SMS text, or enter details manually.';
    }

    const selectablePayers = this.getSelectablePayers(trip, draft);
    const selectableParticipants = this.getSelectableParticipants(trip, draft);
    const primaryPayerId = draft.payers[0]?.travelerId || selectablePayers[0]?.id || '';
    const payerMap = new Map(draft.payers.map((p) => [p.travelerId, p.amount]));
    const participantMap = new Map(draft.participants.map((p) => [p.travelerId, p]));
    const selectedSet = new Set(draft.participants.map((p) => p.travelerId));
    const validation = validateExpenseSplit(draft, trip.travelers);
    const labelName = (t: { name: string; isFormer?: boolean }) =>
      t.isFormer ? `${t.name} (Former)` : t.name;

    const payerSum = draft.payers.reduce((s, p) => s + (p.amount || 0), 0);
    const payerRem = draft.amount - payerSum;
    const payerSection = this.multiPayerOpen
      ? '<div class="split-rows">' +
        selectablePayers
          .map(
            (t) =>
              '<label class="split-input-row">' +
                `<span class="split-row-name">${renderAvatar(t.name, t.color)} ${escapeHtml(labelName(t))}</span>` +
                `<input type="number" min="0" step="1" class="text-input tabular split-num-input" data-exp-payer-amt="${escapeHtml(t.id)}" value="${payerMap.get(t.id) || ''}" placeholder="0" />` +
              '</label>'
          )
          .join('') +
        (payerRem !== 0 && draft.amount > 0
          ? `<div class="wizard-subhead mt-xs"><span class="wizard-muted-note muted-note-sm">Remaining to assign: <strong class="tabular">${escapeHtml(formatINR(payerRem))}</strong></span><button type="button" class="btn btn-sm inline-balance-btn" data-exp-action="balance-payers">Fill Remaining</button></div>`
          : '') +
        '</div>'
      : '<div class="wizard-chip-row">' +
        selectablePayers
          .map(
            (t) =>
              `<button type="button" class="filter-pill${primaryPayerId === t.id ? ' is-active' : ''}" data-exp-action="set-single-payer" data-id="${escapeHtml(t.id)}">` +
                `${escapeHtml(labelName(t))}` +
              '</button>'
          )
          .join('') +
        '</div>';

    let splitSection = '';
    const activeCount = draft.splitMode === 'equal' && draft.participants.length
      ? draft.participants.filter((p) => selectableParticipants.some((t) => t.id === p.travelerId)).length
      : selectableParticipants.length;
    if (draft.splitMode === 'equal') {
      splitSection = `<p class="wizard-muted-note m-0" id="exp-equal-preview">Split equally across ${activeCount} traveler${activeCount === 1 ? '' : 's'} (${draft.amount > 0 ? escapeHtml(formatINR(Math.round(draft.amount / Math.max(1, activeCount)))) : '₹0'} each approx.).</p>`;
    } else if (draft.splitMode === 'selected') {
      splitSection =
        '<p class="wizard-muted-note m-0 mb-xs">Uncheck yourself if you paid for someone else without involving yourself.</p>' +
        '<div class="wizard-chip-row">' +
          selectableParticipants
            .map(
              (t) =>
                `<button type="button" class="filter-pill${selectedSet.has(t.id) ? ' is-active' : ''}" data-exp-action="toggle-participant" data-id="${escapeHtml(t.id)}">` +
                  `${selectedSet.has(t.id) ? '✓ ' : ''}${escapeHtml(labelName(t))}` +
                '</button>'
            )
            .join('') +
        '</div>';
    } else if (draft.splitMode === 'exact') {
      const exactSum = draft.participants.reduce((s, p) => s + (p.amount || 0), 0);
      const exactRem = draft.amount - exactSum;
      splitSection =
        '<div class="split-rows">' +
        selectableParticipants
          .map(
            (t) =>
              '<label class="split-input-row">' +
                `<span class="split-row-name">${renderAvatar(t.name, t.color)} ${escapeHtml(labelName(t))}</span>` +
                `<input type="number" min="0" step="1" class="text-input tabular split-num-input" data-exp-exact-amt="${escapeHtml(t.id)}" value="${participantMap.get(t.id)?.amount ?? ''}" placeholder="0" />` +
              '</label>'
          )
          .join('') +
        `<div class="wizard-subhead mt-xs${exactRem !== 0 && draft.amount > 0 ? '' : ' is-hidden'}" id="exp-exact-rem-wrap">` +
          `<span class="wizard-muted-note muted-note-sm">Remaining to split: <strong class="tabular" id="exp-exact-rem-val">${escapeHtml(formatINR(exactRem))}</strong></span>` +
          '<button type="button" class="btn btn-sm inline-balance-btn" data-exp-action="balance-exact">Fill Remaining</button>' +
        '</div>' +
        '</div>';
    } else {
      const totalWt = selectableParticipants.reduce((sum, t) => sum + (participantMap.get(t.id)?.shares ?? 1), 0);
      splitSection =
        '<div class="split-rows">' +
        selectableParticipants
          .map((t) => {
            const wt = participantMap.get(t.id)?.shares ?? 1;
            const est = totalWt > 0 && draft.amount > 0 ? Math.round((draft.amount * wt) / totalWt) : 0;
            return (
              '<label class="split-input-row">' +
                `<span class="split-row-name">${renderAvatar(t.name, t.color)} ${escapeHtml(labelName(t))} <span class="wizard-muted-note muted-note-sm tabular" data-exp-share-preview="${escapeHtml(t.id)}">${est > 0 ? `(${escapeHtml(formatINR(est))})` : ''}</span></span>` +
                `<input type="number" min="0" step="0.5" class="text-input tabular split-num-input" data-exp-share-wt="${escapeHtml(t.id)}" value="${wt}" placeholder="1" />` +
              '</label>'
            );
          })
          .join('') +
        '</div>';
    }

    const dayOpts = [
      ...(!this.dayChosen ? ['<option value="" selected>Choose a day…</option>'] : []),
      `<option value="0"${this.dayChosen && draft.day === 0 ? ' selected' : ''}>Pre-Trip / Fixed Stay</option>`,
      ...trip.days.map(
        (d) => `<option value="${d.day}"${this.dayChosen && draft.day === d.day ? ' selected' : ''}>Day ${d.day} · ${escapeHtml(d.shortDate)} (${escapeHtml(d.region)})</option>`
      ),
    ].join('');

    const dayStops = this.dayChosen && draft.day > 0
      ? this.opts.getStopsForDay
        ? this.opts.getStopsForDay(draft.day)
        : trip.days.find((d) => d.day === draft.day)?.stops || []
      : [];
    const canPickStop = this.dayChosen && draft.day > 0 && dayStops.length > 0;
    let stopPlaceholder = 'Choose a day first…';
    let stopHint = 'Select a day above to link this expense to a specific stop.';
    if (this.dayChosen && draft.day === 0) {
      stopPlaceholder = 'Not available for Pre-Trip expenses';
      stopHint = 'Pre-Trip items are logged standalone.';
    } else if (this.dayChosen && draft.day > 0 && !dayStops.length) {
      stopPlaceholder = `No stops saved on Day ${draft.day}`;
      stopHint = 'Add stops on this day or log this as a standalone expense.';
    } else if (canPickStop) {
      stopHint = '';
    }
    const linkedStopHtml =
      '<div class="form-field span-2">' +
        '<label for="exp-ed-linked-stop">Link to a specific stop (optional)</label>' +
        `<select id="exp-ed-linked-stop" class="form-select"${canPickStop ? '' : ' disabled'}>` +
          (canPickStop
            ? `<option value=""${!draft.linkedItemId ? ' selected' : ''}>Standalone item (not linked to a stop)</option>` +
              dayStops
                .map(
                  (st) =>
                    `<option value="${escapeHtml(st.id)}"${draft.linkedItemId === st.id ? ' selected' : ''}>${escapeHtml(st.title)}${st.est ? ` (~${escapeHtml(formatINR(st.est))})` : ''}</option>`
                )
                .join('')
            : `<option value="" selected>${escapeHtml(stopPlaceholder)}</option>`) +
        '</select>' +
        (stopHint ? `<p class="exp-stop-hint">${escapeHtml(stopHint)}</p>` : '') +
      '</div>';

    const titleErr = this.editorErrors['exp-ed-title'] || '';
    const amtErr = this.editorErrors['exp-ed-amount'] || '';
    const dayErr = this.editorErrors['exp-ed-day'] || '';

    const captureHtml = !this.isEditingExisting
      ? '<div class="wizard-hero-card editor-capture-card">' +
          '<div class="wizard-dropzone" id="exp-ed-dropzone">' +
            '<div class="wizard-dropzone-copy">' +
              '<strong>Scan a bill or receipt</strong>' +
              '<span>JPG, PNG, WebP (max 5 MB) · fills fields below to review before saving</span>' +
            '</div>' +
            `<label class="btn btn-primary btn-sm${this.captureBusy ? ' is-disabled' : ''}" for="exp-ed-receipt-input">${this.captureBusy ? 'Reading…' : '+ Upload'}</label>` +
            `<input id="exp-ed-receipt-input" type="file" accept="image/jpeg,image/png,image/webp" class="sr-only"${this.captureBusy ? ' disabled' : ''} />` +
          '</div>' +
          (this.uploadedReceiptName
            ? '<div class="wizard-doc-chips mt-xs">' +
                `<span class="wizard-doc-chip"><span>${escapeHtml(this.uploadedReceiptName)}</span></span>` +
              '</div>'
            : '') +
          '<div class="wizard-bookings-toolbar mt-sm">' +
            '<span class="wizard-sub-label">Or enter details</span>' +
            '<div class="wizard-bookings-toolbar-btns">' +
              `<button type="button" class="btn btn-sm btn-ghost" data-exp-action="toggle-paste">${this.showPasteText ? 'Hide paste' : 'Paste text'}</button>` +
            '</div>' +
          '</div>' +
          (this.showPasteText
            ? '<div class="wizard-paste-row mt-xs">' +
                `<textarea id="exp-ed-paste-text" class="text-input wizard-paste-box" rows="2" maxlength="600" placeholder="e.g., Dinner 3400 UPI paid by Rohan, or paste a UPI/bank SMS…">${escapeHtml(this.pasteText)}</textarea>` +
                `<button type="button" class="btn btn-sm btn-primary" data-exp-action="extract-paste"${this.captureBusy ? ' disabled' : ''}>Extract</button>` +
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
        '<div class="wizard-hero-card">' +
          '<div class="wizard-grid-2">' +
            '<div class="form-field span-2">' +
              '<label for="exp-ed-title">What was it for? <span class="req-star" aria-hidden="true">*</span></label>' +
              `<input id="exp-ed-title" type="text" class="text-input${titleErr ? ' is-invalid' : ''}" maxlength="120" placeholder="e.g., Dinner, Cab, Tickets" value="${escapeHtml(draft.title)}" aria-invalid="${titleErr ? 'true' : 'false'}" />` +
              (titleErr ? `<p class="wizard-field-error" role="alert">${escapeHtml(titleErr)}</p>` : '') +
            '</div>' +
            '<div class="form-field">' +
              '<label for="exp-ed-amount">Amount (₹) <span class="req-star" aria-hidden="true">*</span></label>' +
              `<input id="exp-ed-amount" type="number" min="0" step="1" class="text-input tabular${amtErr ? ' is-invalid' : ''}" value="${draft.amount || ''}" placeholder="0" aria-invalid="${amtErr ? 'true' : 'false'}" />` +
              (amtErr ? `<p class="wizard-field-error" role="alert">${escapeHtml(amtErr)}</p>` : '') +
            '</div>' +
            '<div class="form-field">' +
              '<label for="exp-ed-mode">Payment Method</label>' +
              '<select id="exp-ed-mode" class="form-select">' +
                trip.paymentBuckets
                  .map((b) => `<option value="${escapeHtml(b.id)}"${draft.paymentMode === b.id ? ' selected' : ''}>${escapeHtml(b.label)}</option>`)
                  .join('') +
              '</select>' +
            '</div>' +
            '<div class="form-field">' +
              '<label for="exp-ed-day">Day <span class="req-star" aria-hidden="true">*</span></label>' +
              `<select id="exp-ed-day" class="form-select${dayErr ? ' is-invalid' : ''}" aria-invalid="${dayErr ? 'true' : 'false'}">${dayOpts}</select>` +
              (dayErr ? `<p class="wizard-field-error" role="alert">${escapeHtml(dayErr)}</p>` : '') +
            '</div>' +
            '<div class="form-field">' +
              '<label for="exp-ed-cat">Category</label>' +
              '<select id="exp-ed-cat" class="form-select">' +
                trip.spendCategories
                  .map((c) => `<option value="${escapeHtml(c.id)}"${draft.category === c.id ? ' selected' : ''}>${escapeHtml(c.label)}</option>`)
                  .join('') +
              '</select>' +
            '</div>' +
            linkedStopHtml +
          '</div>' +
        '</div>' +

        '<div class="exp-section-box">' +
          '<div class="wizard-subhead">' +
            '<span>Paid by</span>' +
            `<button type="button" class="inline-disclosure-btn" data-exp-action="toggle-multi-payer">${this.multiPayerOpen ? 'Single payer' : 'Multiple payers'}</button>` +
          '</div>' +
          payerSection +
        '</div>' +

        '<div class="exp-section-box">' +
          '<div class="wizard-subhead"><span>Split between</span></div>' +
          '<div class="phase-tabs exp-split-tabs mb-sm" role="tablist">' +
            (
              [
                ['equal', 'Equal'],
                ['selected', 'Select'],
                ['exact', 'Exact ₹'],
                ['shares', 'Shares'],
              ] as Array<[SplitMode, string]>
            )
              .map(
                ([mode, label]) =>
                  `<button type="button" class="phase-tab-btn${draft.splitMode === mode ? ' is-active' : ''}" data-exp-action="set-split-mode" data-mode="${mode}">${label}</button>`
              )
              .join('') +
          '</div>' +
          splitSection +
        '</div>' +

        '<div class="form-field">' +
          '<label for="exp-ed-note">Note (optional)</label>' +
          `<input id="exp-ed-note" type="text" class="text-input" maxlength="240" placeholder="Add bill detail or reminder" value="${escapeHtml(draft.note || '')}" />` +
        '</div>' +

        (!validation.valid && validation.error
          ? `<div class="wizard-error-bar" id="exp-live-error" role="alert">${escapeHtml(validation.error)}</div>`
          : '<div class="wizard-error-bar is-hidden" id="exp-live-error" role="alert"></div>') +
      '</div>';

    if (footerEl) {
      footerEl.innerHTML =
        '<footer class="wizard-bottom-bar">' +
          '<div class="wizard-bottom-inner editor-footer-inner">' +
            (this.isEditingExisting
              ? '<button type="button" class="btn btn-sm btn-danger-outline" data-exp-action="delete-current">Delete</button>'
              : '<span></span>') +
            '<div class="wizard-bottom-actions">' +
              '<button type="button" class="btn btn-ghost" data-exp-action="close">Cancel</button>' +
              `<button type="button" class="btn btn-primary" data-exp-action="save-expense"${this.captureBusy ? ' disabled' : ''}>Save Expense</button>` +
            '</div>' +
          '</div>' +
        '</footer>';
    }
  }

  private syncEditorFields(): void {
    const draft = this.editingDraft;
    const trip = this.opts.getTrip();
    if (!draft || !trip) return;

    const titleEl = document.getElementById('exp-ed-title') as HTMLInputElement | null;
    const amtEl = document.getElementById('exp-ed-amount') as HTMLInputElement | null;
    const modeEl = document.getElementById('exp-ed-mode') as HTMLSelectElement | null;
    const dayEl = document.getElementById('exp-ed-day') as HTMLSelectElement | null;
    const catEl = document.getElementById('exp-ed-cat') as HTMLSelectElement | null;
    const stopEl = document.getElementById('exp-ed-linked-stop') as HTMLSelectElement | null;
    const noteEl = document.getElementById('exp-ed-note') as HTMLInputElement | null;

    if (titleEl) draft.title = titleEl.value.trim();
    if (amtEl) draft.amount = Math.max(0, Math.round(Number(amtEl.value) || 0));
    if (modeEl) draft.paymentMode = modeEl.value;
    if (dayEl) {
      if (dayEl.value === '') {
        this.dayChosen = false;
      } else {
        this.dayChosen = true;
        draft.day = Number(dayEl.value) || 0;
      }
    }
    if (catEl) draft.category = catEl.value;
    if (stopEl && !stopEl.disabled) {
      if (stopEl.value) draft.linkedItemId = stopEl.value;
      else delete draft.linkedItemId;
    }
    if (noteEl) draft.note = noteEl.value.trim();

    if (this.multiPayerOpen) {
      const inputs = Array.from(document.querySelectorAll('[data-exp-payer-amt]')) as HTMLInputElement[];
      draft.payers = inputs
        .map((inp) => ({
          travelerId: inp.getAttribute('data-exp-payer-amt') || '',
          amount: Math.max(0, Math.round(Number(inp.value) || 0)),
        }))
        .filter((p) => p.travelerId && p.amount > 0);
    } else if (draft.payers.length) {
      draft.payers = [{ travelerId: draft.payers[0].travelerId, amount: draft.amount }];
    }

    if (draft.splitMode === 'exact') {
      const inputs = Array.from(document.querySelectorAll('[data-exp-exact-amt]')) as HTMLInputElement[];
      draft.participants = inputs
        .map((inp) => ({
          travelerId: inp.getAttribute('data-exp-exact-amt') || '',
          amount: Math.max(0, Math.round(Number(inp.value) || 0)),
        }))
        .filter((p) => p.travelerId);
    } else if (draft.splitMode === 'shares') {
      const inputs = Array.from(document.querySelectorAll('[data-exp-share-wt]')) as HTMLInputElement[];
      draft.participants = inputs
        .map((inp) => ({
          travelerId: inp.getAttribute('data-exp-share-wt') || '',
          shares: Math.max(0, Number(inp.value) || 0),
        }))
        .filter((p) => p.travelerId);
    }
  }

  private wireEvents(): void {
    document.addEventListener('click', (e) => {
      const target = e.target as HTMLElement | null;

      // Balances / Feed buttons
      const balBtn = target?.closest('[data-bal-action]') as HTMLElement | null;
      if (balBtn) {
        const action = balBtn.getAttribute('data-bal-action');
        if (action === 'manage-members') {
          this.opts.openManageMembers?.();
          return;
        }
        if (action === 'toggle-upi-edit') {
          const key = balBtn.getAttribute('data-key') || '';
          this.upiEditKey = this.upiEditKey === key ? '' : key;
          this.renderBalancesCard();
          if (this.upiEditKey) {
            setTimeout(() => {
              document.getElementById(`settle-upi-input-${this.upiEditKey}`)?.focus();
            }, 0);
          }
          return;
        }
        if (action === 'cancel-upi-edit') {
          this.upiEditKey = '';
          this.renderBalancesCard();
          return;
        }
        if (action === 'save-upi-id') {
          const trip = this.opts.getTrip();
          const key = balBtn.getAttribute('data-key') || '';
          const toId = balBtn.getAttribute('data-to') || '';
          const input = document.getElementById(`settle-upi-input-${key}`) as HTMLInputElement | null;
          const raw = (input?.value || '').trim();
          if (trip && toId) {
            if (raw && !isValidUpiId(raw)) {
              this.opts.showToast('Enter a valid UPI ID (e.g. name@okaxis).');
              return;
            }
            this.saveUpiId(trip.id, toId, raw);
            this.upiEditKey = '';
            this.renderBalancesCard();
            this.opts.showToast(raw ? 'UPI ID saved on this device.' : 'Saved UPI ID cleared.');
          }
          return;
        }
        if (action === 'mark-settled') {
          const from = balBtn.getAttribute('data-from') || '';
          const to = balBtn.getAttribute('data-to') || '';
          const amount = Number(balBtn.getAttribute('data-amount') || 0);
          if (from && to && amount > 0) {
            this.opts.saveSettlement({
              id: makeSafeId('st'),
              fromTravelerId: from,
              toTravelerId: to,
              amount: Math.round(amount),
              method: 'UPI / Cash',
              settledAt: Date.now(),
            });
            this.opts.showToast(`Recorded settlement of ${formatINR(amount)}.`);
          }
          return;
        }
        if (action === 'delete-settlement') {
          const id = balBtn.getAttribute('data-id') || '';
          if (id) this.opts.deleteSettlement(id);
          return;
        }
        if (action === 'toggle-settled-history') {
          this.settledDrawerOpen = !this.settledDrawerOpen;
          this.renderBalancesCard();
          return;
        }
        if (action === 'edit-expense') {
          const id = balBtn.getAttribute('data-id') || '';
          if (id) this.openExpenseEditor({ id });
          return;
        }
        if (action === 'delete-expense') {
          const id = balBtn.getAttribute('data-id') || '';
          if (id) {
            this.opts.deleteExpense(id);
          }
          return;
        }
      }

      // Expense Editor Modal buttons
      const expBtn = target?.closest('[data-exp-action]') as HTMLElement | null;
      if (expBtn && this.modal?.contains(expBtn) && this.editingDraft) {
        const trip = this.opts.getTrip();
        if (!trip) return;
        const action = expBtn.getAttribute('data-exp-action');

        if (action === 'close') {
          this.closeEditor();
          return;
        }
        if (action === 'toggle-paste') {
          const pasteEl = document.getElementById('exp-ed-paste-text') as HTMLTextAreaElement | null;
          if (pasteEl) this.pasteText = pasteEl.value;
          this.syncEditorFields();
          this.showPasteText = !this.showPasteText;
          this.captureError = '';
          this.renderEditorModal();
          if (this.showPasteText) document.getElementById('exp-ed-paste-text')?.focus();
          return;
        }
        if (action === 'extract-paste') {
          void this.handlePasteExtract();
          return;
        }
        this.syncEditorFields();

        if (action === 'set-single-payer') {
          const tid = expBtn.getAttribute('data-id') || '';
          if (tid) this.editingDraft.payers = [{ travelerId: tid, amount: this.editingDraft.amount }];
          this.renderEditorModal();
          return;
        }
        if (action === 'toggle-multi-payer') {
          const selectablePayers = this.getSelectablePayers(trip, this.editingDraft);
          this.multiPayerOpen = !this.multiPayerOpen;
          if (!this.multiPayerOpen) {
            const first = this.editingDraft.payers[0]?.travelerId || selectablePayers[0]?.id || 'tr_me';
            this.editingDraft.payers = [{ travelerId: first, amount: this.editingDraft.amount }];
          } else if (this.editingDraft.payers.length === 0) {
            this.editingDraft.payers = [{ travelerId: selectablePayers[0]?.id || 'tr_me', amount: this.editingDraft.amount }];
          }
          this.renderEditorModal();
          return;
        }
        if (action === 'balance-payers') {
          const selectablePayers = this.getSelectablePayers(trip, this.editingDraft);
          const assigned = this.editingDraft.payers.reduce((s, p) => s + (p.amount || 0), 0);
          const rem = this.editingDraft.amount - assigned;
          if (rem !== 0 && selectablePayers.length) {
            const zeroTraveler = selectablePayers.find((t) => !this.editingDraft!.payers.some((p) => p.travelerId === t.id && p.amount > 0)) || selectablePayers[0];
            const existing = this.editingDraft.payers.find((p) => p.travelerId === zeroTraveler.id);
            if (existing) existing.amount = Math.max(0, existing.amount + rem);
            else if (rem > 0) this.editingDraft.payers.push({ travelerId: zeroTraveler.id, amount: rem });
          }
          this.renderEditorModal();
          return;
        }
        if (action === 'balance-exact') {
          const selectableParticipants = this.getSelectableParticipants(trip, this.editingDraft);
          const assigned = this.editingDraft.participants.reduce((s, p) => s + (p.amount || 0), 0);
          const rem = this.editingDraft.amount - assigned;
          if (rem !== 0 && selectableParticipants.length) {
            const targetTr = selectableParticipants.find((t) => {
              const p = this.editingDraft!.participants.find((x) => x.travelerId === t.id);
              return !p || !p.amount;
            }) || selectableParticipants[0];
            const existing = this.editingDraft.participants.find((p) => p.travelerId === targetTr.id);
            if (existing) existing.amount = Math.max(0, (existing.amount || 0) + rem);
            else if (rem > 0) this.editingDraft.participants.push({ travelerId: targetTr.id, amount: rem });
          }
          this.renderEditorModal();
          return;
        }
        if (action === 'set-split-mode') {
          const pool = this.getEligibleTravelers(trip);
          const mode = expBtn.getAttribute('data-mode') as SplitMode;
          this.editingDraft.splitMode = mode;
          this.editedExactIds.clear();
          if (mode === 'equal') {
            this.editingDraft.participants = pool.map((t) => ({ travelerId: t.id }));
          } else if (mode === 'selected' && !this.editingDraft.participants.length) {
            this.editingDraft.participants = pool.map((t) => ({ travelerId: t.id }));
          } else if (mode === 'exact') {
            const totalAmt = this.editingDraft.amount;
            const each = Math.floor(totalAmt / Math.max(1, pool.length));
            this.editingDraft.participants = pool.map((t, idx) => ({
              travelerId: t.id,
              amount: idx === 0 ? totalAmt - each * (pool.length - 1) : each,
            }));
          } else if (mode === 'shares') {
            this.editingDraft.participants = pool.map((t) => ({ travelerId: t.id, shares: 1 }));
          }
          this.renderEditorModal();
          return;
        }
        if (action === 'toggle-participant') {
          const tid = expBtn.getAttribute('data-id') || '';
          const exists = this.editingDraft.participants.some((p) => p.travelerId === tid);
          if (exists) {
            this.editingDraft.participants = this.editingDraft.participants.filter((p) => p.travelerId !== tid);
          } else {
            this.editingDraft.participants.push({ travelerId: tid });
          }
          this.renderEditorModal();
          return;
        }
        if (action === 'delete-current') {
          const targetId = this.editingDraft.id;
          if (this.isEditingExisting && targetId) {
            this.closeEditor();
            this.opts.deleteExpense(targetId);
          }
          return;
        }
        if (action === 'save-expense') {
          this.editorErrors = {};
          if (!this.editingDraft.title.trim()) {
            this.editorErrors['exp-ed-title'] = 'Enter what this expense was for.';
          }
          if (this.editingDraft.amount <= 0) {
            this.editorErrors['exp-ed-amount'] = 'Enter an amount greater than ₹0.';
          }
          if (!this.dayChosen) {
            this.editorErrors['exp-ed-day'] = 'Choose a day for this expense.';
          }
          if (Object.keys(this.editorErrors).length > 0) {
            this.renderEditorModal();
            const firstId = Object.keys(this.editorErrors)[0];
            document.getElementById(firstId)?.focus();
            return;
          }
          const selectablePayers = this.getSelectablePayers(trip, this.editingDraft);
          if (!this.multiPayerOpen) {
            const payerId = this.editingDraft.payers[0]?.travelerId || selectablePayers[0]?.id || 'tr_me';
            this.editingDraft.payers = [{ travelerId: payerId, amount: this.editingDraft.amount }];
          } else {
            this.editingDraft.payers = resolveExpensePayers(this.editingDraft, trip.travelers);
          }
          const validation = validateExpenseSplit(this.editingDraft, trip.travelers);
          if (!validation.valid) {
            this.renderEditorModal();
            return;
          }
          this.editingDraft.updatedAt = Date.now();
          this.opts.saveExpense(this.editingDraft);
          this.closeEditor();
          this.opts.showToast('Expense saved.');
        }
      }
    });

    document.addEventListener('input', (e) => {
      const target = e.target as HTMLInputElement | null;
      if (!target || !this.modal?.contains(target) || !this.editingDraft) return;
      if (target.id === 'exp-ed-paste-text') {
        this.pasteText = target.value;
        return;
      }
      const trip = this.opts.getTrip();
      if (!trip) return;
      const draft = this.editingDraft;
      const prevAmount = draft.amount;
      this.syncEditorFields();
      const selectableParticipants = this.getSelectableParticipants(trip, draft);

      if (draft.splitMode === 'exact') {
        const editedTid = target.getAttribute('data-exp-exact-amt');
        if (editedTid) {
          this.editedExactIds.add(editedTid);
          // Auto-adjust the remaining unedited participant (or the other person in 2-way splits)
          const others = selectableParticipants.filter((t) => t.id !== editedTid);
          const unedited = others.filter((t) => !this.editedExactIds.has(t.id));
          const adjustTarget =
            others.length === 1 ? others[0] : unedited.length === 1 ? unedited[0] : null;
          if (adjustTarget && draft.amount > 0) {
            const otherSum = draft.participants
              .filter((p) => p.travelerId !== adjustTarget.id)
              .reduce((s, p) => s + (p.amount || 0), 0);
            const nextVal = Math.max(0, draft.amount - otherSum);
            const existing = draft.participants.find((p) => p.travelerId === adjustTarget.id);
            if (existing) existing.amount = nextVal;
            else draft.participants.push({ travelerId: adjustTarget.id, amount: nextVal });
            const inp = this.modal.querySelector(
              `[data-exp-exact-amt="${CSS.escape(adjustTarget.id)}"]`
            ) as HTMLInputElement | null;
            if (inp) inp.value = String(nextVal);
          }
        } else if (target.id === 'exp-ed-amount' && draft.amount !== prevAmount && selectableParticipants.length > 0) {
          // Re-balance Exact ₹ splits automatically when the total expense amount changes
          const totalAmt = draft.amount;
          const prevSum = draft.participants.reduce((s, p) => s + (p.amount || 0), 0);
          if (prevSum > 0 && totalAmt > 0 && this.editedExactIds.size > 0) {
            let assigned = 0;
            selectableParticipants.forEach((t, idx) => {
              const p = draft.participants.find((x) => x.travelerId === t.id);
              const val =
                idx === selectableParticipants.length - 1
                  ? Math.max(0, totalAmt - assigned)
                  : Math.round((totalAmt * (p?.amount || 0)) / prevSum);
              assigned += val;
              if (p) p.amount = val;
              else draft.participants.push({ travelerId: t.id, amount: val });
              const inp = this.modal?.querySelector(
                `[data-exp-exact-amt="${CSS.escape(t.id)}"]`
              ) as HTMLInputElement | null;
              if (inp) inp.value = String(val);
            });
          } else {
            const each = Math.floor(totalAmt / Math.max(1, selectableParticipants.length));
            selectableParticipants.forEach((t, idx) => {
              const val = idx === 0 ? totalAmt - each * (selectableParticipants.length - 1) : each;
              const p = draft.participants.find((x) => x.travelerId === t.id);
              if (p) p.amount = val;
              else draft.participants.push({ travelerId: t.id, amount: val });
              const inp = this.modal?.querySelector(
                `[data-exp-exact-amt="${CSS.escape(t.id)}"]`
              ) as HTMLInputElement | null;
              if (inp) inp.value = String(val);
            });
          }
        }
        const exactSum = draft.participants.reduce((s, p) => s + (p.amount || 0), 0);
        const exactRem = draft.amount - exactSum;
        const remWrap = document.getElementById('exp-exact-rem-wrap');
        const remVal = document.getElementById('exp-exact-rem-val');
        if (remWrap) remWrap.classList.toggle('is-hidden', !(exactRem !== 0 && draft.amount > 0));
        if (remVal) remVal.textContent = formatINR(exactRem);
      } else if (draft.splitMode === 'shares') {
        const totalWt = draft.participants.reduce((s, p) => s + (p.shares || 0), 0);
        for (const t of selectableParticipants) {
          const wt = draft.participants.find((p) => p.travelerId === t.id)?.shares ?? 0;
          const est = totalWt > 0 && draft.amount > 0 ? Math.round((draft.amount * wt) / totalWt) : 0;
          const prevEl = this.modal.querySelector(`[data-exp-share-preview="${CSS.escape(t.id)}"]`);
          if (prevEl) prevEl.textContent = est > 0 ? `(${formatINR(est)})` : '';
        }
      }

      const eqEl = document.getElementById('exp-equal-preview');
      if (eqEl && draft.splitMode === 'equal') {
        const count = draft.participants.length
          ? draft.participants.filter((p) => selectableParticipants.some((t) => t.id === p.travelerId)).length
          : selectableParticipants.length;
        const each = draft.amount > 0 ? Math.round(draft.amount / Math.max(1, count)) : 0;
        eqEl.textContent = `Split equally across ${count} traveler${count === 1 ? '' : 's'} (${formatINR(each)} each approx.).`;
      }
      const errEl = document.getElementById('exp-live-error');
      if (errEl) {
        const validation = validateExpenseSplit(draft, trip.travelers);
        errEl.textContent = validation.valid ? '' : validation.error || '';
        errEl.classList.toggle('is-hidden', validation.valid || !validation.error);
      }
    });

    document.addEventListener('change', (e) => {
      const target = e.target as HTMLSelectElement | null;
      if (!target || !this.modal?.contains(target) || !this.editingDraft) return;
      const trip = this.opts.getTrip();
      if (!trip) return;

      if (target.id === 'exp-ed-receipt-input') {
        const inputEl = target as unknown as HTMLInputElement;
        const file = inputEl.files?.[0];
        if (file) void this.handleReceiptFile(file);
        inputEl.value = '';
        return;
      }

      if (target.id === 'exp-ed-day') {
        this.syncEditorFields();
        if (this.dayChosen) delete this.editorErrors['exp-ed-day'];
        const stops =
          this.dayChosen && this.editingDraft.day > 0
            ? this.opts.getStopsForDay
              ? this.opts.getStopsForDay(this.editingDraft.day)
              : trip.days.find((d) => d.day === this.editingDraft!.day)?.stops || []
            : [];
        if (
          !this.dayChosen ||
          this.editingDraft.day <= 0 ||
          (this.editingDraft.linkedItemId && !stops.some((s) => s.id === this.editingDraft!.linkedItemId))
        ) {
          delete this.editingDraft.linkedItemId;
        }
        this.renderEditorModal();
        return;
      }

      if (target.id === 'exp-ed-linked-stop') {
        if (!this.dayChosen || this.editingDraft.day <= 0) return;
        this.syncEditorFields();
        const stopId = target.value;
        if (!stopId) return;
        const stops =
          this.editingDraft.day > 0
            ? this.opts.getStopsForDay
              ? this.opts.getStopsForDay(this.editingDraft.day)
              : trip.days.find((d) => d.day === this.editingDraft!.day)?.stops || []
            : [];
        const picked = stops.find((s) => s.id === stopId);
        if (!picked) return;
        let changed = false;
        if (!this.editingDraft.title.trim()) {
          this.editingDraft.title = picked.title;
          changed = true;
        }
        if (this.editingDraft.amount <= 0 && picked.est && picked.est > 0) {
          this.editingDraft.amount = Math.round(picked.est);
          changed = true;
        }
        if (picked.tags?.includes('cafes') && !this.isEditingExisting) {
          this.editingDraft.category = 'dining';
          changed = true;
        }
        if (changed) this.renderEditorModal();
      }
    });

    this.modal?.addEventListener('dragover', (e) => {
      const target = e.target as HTMLElement | null;
      const dz = target?.closest('#exp-ed-dropzone');
      if (!dz) return;
      e.preventDefault();
      dz.classList.add('is-dragover');
    });
    this.modal?.addEventListener('dragleave', (e) => {
      const target = e.target as HTMLElement | null;
      const dz = target?.closest('#exp-ed-dropzone');
      if (dz && !dz.contains(e.relatedTarget as Node | null)) dz.classList.remove('is-dragover');
    });
    this.modal?.addEventListener('drop', (e) => {
      const target = e.target as HTMLElement | null;
      const dz = target?.closest('#exp-ed-dropzone');
      if (!dz) return;
      e.preventDefault();
      dz.classList.remove('is-dragover');
      const file = e.dataTransfer?.files?.[0];
      if (file) void this.handleReceiptFile(file);
    });
  }
}
