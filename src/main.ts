import {
  REDIRECT_IN_PROGRESS_KEY,
  parseRedirectInProgress,
  type AuthErrorInfo,
  type AuthSignInResult,
  type RedirectResumeTarget,
} from './shared/authHelpers.ts';
import type { CloudSyncStatus, GroupCloudSync } from './firebaseCloud.ts';
import { safeParseJsonRecord, type ChangeRequestRecord } from './shared/syncMerge.ts';
import { parseOfflineUpdateBundle, type OfflineUpdateBundle } from './shared/syncOutbox.ts';
import {
  actorInitials,
  buildTripLabelLookup,
  categoryLabel,
  filterActivityEvents,
  formatActivityTimeOnly,
  groupEventsByDate,
  humanizeActivitySummary,
  humanizeOutboxSubLabel,
  type ActivityCategory,
  type ActivityEvent,
} from './shared/activityLog.ts';
import {
  computeDayCompletion,
  formatStopCostDisplay,
  getCarryOverStopsForDay,
  getLegTransitionLabel,
  sortStopsChronologically,
} from './shared/itineraryView.ts';
import { formatTimeRangeDisplay } from './shared/stopSchedule.ts';
import {
  classifyTripSchedule,
  getLocalTodayIso,
  getTripArtVariant,
  type TripArtVariant,
} from './shared/tripSchedule.ts';
import { StopEditorViewController, type StopEditorSavePayload } from './ui/stopEditorView.ts';
import {
  formatShortDate,
  isValidIsoDate,
  makeSafeId,
  pruneUnreferencedGuestTravelers,
  type ExpenseEntry,
  type SettlementEntry,
  type SplitMode,
  type TripDefinition,
  type TripProgress,
  type TripStop,
  type TripSummaryMeta,
} from './shared/tripModel.ts';
import {
  CLOUD_HINT_KEY,
  THEME_KEY,
  WEATHER_CACHE_KEY,
  cloneTripAsTemplate,
  createBackupBundle,
  createBrowserStorageAdapter,
  deleteTripData,
  filterTripsForUser,
  loadHubIndex,
  loadTripExpenses,
  loadTripPlan,
  loadTripProgress,
  loadTripSettlements,
  parseBackupBundle,
  saveTripExpenses,
  saveTripPlan,
  saveTripProgress,
  saveTripSettlements,
  setActiveTripId,
  updateTripCloudCode,
  updateTripOwnerUid,
} from './shared/tripStore.ts';
import {
  computeSimplifiedSettlements,
  computeTravelerBalances,
  describeExpenseSplit,
  formatBalancesShareText,
  parseQuickExpenseOffline,
} from './shared/splits.ts';
import {
  dataUrlToBlob,
  deleteVaultDocument,
  deleteVaultDocumentsForTrip,
  exportTripVaultEncrypted,
  formatFileSize,
  getVaultDocument,
  importTripVaultEncrypted,
  inferVaultCategoryFromFilename,
  inferVaultCategoryFromScan,
  isSafeVaultDataUrl,
  listVaultDocuments,
  saveVaultDocument,
  validateVaultInput,
  type VaultDocument,
} from './shared/docVault.ts';
import { closeManagedModal, openManagedModal, syncTablistRoving, wireRovingTablist } from './shared/modalFocus.ts';
import { wireSheetSwipeDismiss } from './shared/sheetSwipe.ts';
import { initSheetScrollHints } from './shared/scrollHint.ts';
import { renderRouteDirectoryHtml, type DirectoryStopItem } from './shared/routeDirectory.ts';
import { renderDailySpendChartSvg } from './shared/spendChart.ts';
import {
  buildForecastSummaryText,
  geocodeLocation,
  parseForecastPayload,
  type EnrichedWeatherSnapshot,
} from './shared/weatherMarine.ts';
import { buildGoogleCalendarUrl, buildIcsCalendarText, type CalendarEventSpec } from './core/calendar.ts';
import { sanitizePhoneForTel } from './core/format.ts';
import { BalancesViewController, type ExpenseListFilter } from './ui/balancesView.ts';
import {
  buildBookingIconLabel,
  buildBookingIconSvg,
  compressImageForAi,
  copyToClipboard,
  downloadFile,
  escapeHtml,
  fileToDataUrl,
  formatINR,
  renderAvatar,
  shareOrCopyText,
} from './ui/domUtils.ts';
import {
  buildDiagnosticReportText,
  installGlobalErrorHandlers,
  recordClientError,
} from './shared/telemetry.ts';
import {
  MAX_GROUP_MEMBERS,
  buildEmailInviteMailtoUrl,
  buildEmailInviteUrl,
  canReissueInvite,
  canResendPendingInvite,
  clearTripSentInviteDrafts,
  loadSentInviteDrafts,
  loadSuggestedEmails,
  normalizeInviteEmail,
  removeSentInviteDraft,
  saveSentInviteDraft,
  saveSuggestedEmail,
  type InboxInviteRecord,
  type SentInviteDraft,
  type TripInviteRecord,
} from './shared/invites.ts';
import type { CloudTripSummary } from './firebaseCloud.ts';
import { TripWizardController } from './ui/tripWizard.ts';

(function bootstrapTripPocketGuide() {
  installGlobalErrorHandlers();
  const storage = createBrowserStorageAdapter();
  let hubIndex = loadHubIndex(storage);
  // Start locked until Firebase Auth confirms a verified Google user (prevents leaking private trips on shared devices).
  let activeTrip: TripDefinition | null = null;
  let progress: TripProgress | null = null;
  let expensesMap: Record<string, ExpenseEntry> = {};
  let settlementsMap: Record<string, SettlementEntry> = {};
  let unlockedForUid = '';

  let activeChecklistPhase: 'pre' | 'mid' | 'end' = 'pre';
  let searchQuery = '';
  let mapViewActive = false;
  let currentMapScope = 'all';
  let activePdfBlobUrl: string | null = null;
  let openStopIds = new Set<string>();
  let weatherCache: Record<string, EnrichedWeatherSnapshot> = {};
  let pendingReceiptFile: File | null = null;
  let pendingWalletScan: {
    documentType: string;
    summary: string;
    documentCheck: string;
    suggestedMasterCheckId: string;
    fields: Array<{ key: string; value: string; note: string }>;
  } | null = null;
  let deferredInstallPrompt: { prompt: () => Promise<void> } | null = null;
  let undoStack: Array<{
    label: string;
    progress: TripProgress;
    expenses: Record<string, ExpenseEntry>;
    plan?: TripDefinition;
  }> = [];
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingDeleteTripId = '';
  let pendingDeleteCloudCode = '';
  let deletingTripId = '';
  let deletingCloudCode = '';
  let deletingTripPhase = '';
  const TRASH_ICON_SVG =
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<polyline points="3 6 5 6 21 6"></polyline>' +
    '<path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path>' +
    '<path d="M10 11v6"></path><path d="M14 11v6"></path>' +
    '<path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path>' +
    '</svg>';

  let cloudSync: GroupCloudSync | null = null;
  let cloudLoadPromise: Promise<GroupCloudSync | null> | null = null;
  let cloudLoadFailed = false;
  let cloudLoadErrorMsg = '';
  let cloudSignInBusy = false;
  let returningFromRedirect = false;
  let latestCloudStatus: CloudSyncStatus | null = null;
  let pendingRemoveMemberUid = '';
  let pendingTransferOwnerUid = '';
  let bookingsSubTab: 'passes' | 'checklist' | 'rules' = 'passes';
  let budgetSubTab: 'expenses' | 'balances' | 'insights' = 'expenses';
  let expenseListFilter: ExpenseListFilter = 'all';
  let groupSubTab: 'members' | 'conflicts' | 'history' | 'offline' = 'members';
  let historyFilter: 'all' | ActivityCategory = 'all';
  let groupPanelOpenWithoutTrip = false;
  let pendingAutoOpenTripOnLoad = false;
  let pendingOfflineImportBundle: OfflineUpdateBundle | null = null;
  let cloudTripSummaries: CloudTripSummary[] = [];
  let cloudTripSummariesUid = '';

  function getVisibleTrips(): TripSummaryMeta[] {
    const uid = latestCloudStatus?.signedIn && latestCloudStatus?.isGoogleVerified ? latestCloudStatus.uid : '';
    if (!uid) return [];
    const memberCodes = new Set(cloudTripSummaries.map((c) => c.code));
    if (latestCloudStatus?.tripCode) memberCodes.add(latestCloudStatus.tripCode);
    for (const c of latestCloudStatus?.tripIds || []) memberCodes.add(c);
    return filterTripsForUser(hubIndex.trips, uid, memberCodes);
  }

  function lockLocalStateForSignOut(): void {
    unlockedForUid = '';
    activeTrip = null;
    progress = null;
    expensesMap = {};
    settlementsMap = {};
    openStopIds.clear();
    undoStack = [];
    pendingDeleteTripId = '';
    pendingDeleteCloudCode = '';
    deletingTripId = '';
    deletingCloudCode = '';
    deletingTripPhase = '';
    pendingRemoveMemberUid = '';
    pendingTransferOwnerUid = '';
    pendingOfflineImportBundle = null;
    groupPanelOpenWithoutTrip = false;
    pendingAutoOpenTripOnLoad = false;
    bookingsSubTab = 'passes';
    budgetSubTab = 'expenses';
    expenseListFilter = 'all';
    groupSubTab = 'members';
    historyFilter = 'all';
    cloudTripSummaries = [];
    cloudTripSummariesUid = '';
    closeVaultViewer();
    ['trip-switcher-modal', 'expense-editor-modal', 'stop-editor-modal', 'print-keepsake-modal', 'calendar-export-modal', 'share-export-modal', 'reset-data-modal'].forEach((id) => {
      closeManagedModal(document.getElementById(id));
    });
    renderAll();
  }

  function unlockActiveTripForUser(uid: string): void {
    hubIndex = loadHubIndex(storage);
    const visible = getVisibleTrips();
    if (!visible.length) {
      unlockedForUid = uid;
      activeTrip = null;
      progress = null;
      expensesMap = {};
      settlementsMap = {};
      renderAll();
      return;
    }
    const stillVisible = activeTrip && visible.some((t) => t.id === activeTrip!.id);
    if (stillVisible && unlockedForUid === uid) return;
    const targetMeta = visible.find((t) => t.id === hubIndex.activeTripId) || visible[0];
    const plan = loadTripPlan(storage, targetMeta.id);
    unlockedForUid = uid;
    if (!plan) return;
    activeTrip = plan;
    progress = loadTripProgress(storage, plan);
    expensesMap = loadTripExpenses(storage, plan.id, plan.totalDays);
    settlementsMap = loadTripSettlements(storage, plan.id);
    if (!targetMeta.ownerUid && !targetMeta.cloudCode) {
      updateTripOwnerUid(storage, plan.id, uid);
      hubIndex = loadHubIndex(storage);
    }
    renderAll();
    void refreshVaultList();
    void fetchAllLegWeather();
  }

  function getMemberNameByUid(uid: string): string {
    if (!uid) return '';
    if (latestCloudStatus?.uid && uid === latestCloudStatus.uid) return 'You';
    const member = latestCloudStatus?.members.find((m) => m.uid === uid);
    if (member?.displayName) return member.displayName;
    const traveler = activeTrip?.travelers.find((t) => t.uid === uid);
    if (traveler?.name) return traveler.name;
    return '';
  }

  function getInviteDrafts(): Record<string, SentInviteDraft> {
    const uid = latestCloudStatus?.uid || '';
    const code = latestCloudStatus?.tripCode || '';
    return uid && code ? loadSentInviteDrafts(storage, uid, code) : {};
  }

  function renderIncomingInboxHtml(invites: InboxInviteRecord[], compact = false): string {
    const now = Date.now();
    const visible = invites.filter((i) => i.status === 'pending' || i.status === 'revoked' || i.status === 'declined');
    if (!visible.length) return '';
    return visible
      .map((inv) => {
        const isExpired = inv.status === 'pending' && inv.expiresAtMs > 0 && inv.expiresAtMs <= now;
        const canRespond = inv.status === 'pending' && !isExpired;
        const badgeText = isExpired
          ? 'Expired'
          : inv.status === 'pending'
            ? 'Invited'
            : inv.status === 'declined'
              ? 'Declined'
              : 'Revoked';
        const badgeCls = canRespond ? 'is-pending' : '';
        const expText =
          canRespond && inv.expiresAtMs > 0
            ? ` · exp ${new Date(inv.expiresAtMs).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}`
            : '';
        return (
          `<div class="member-row${compact ? ' mb-xs' : ''}">` +
            '<div class="invite-meta-col">' +
              `<span class="invite-hint-line"><strong>${escapeHtml(inv.tripTitle)}</strong> <span class="me-pill tabular">${escapeHtml(inv.tripCode)}</span></span>` +
              `<span class="invite-sub-line"><span class="invite-status-pill ${badgeCls}">${badgeText}</span><span>From ${escapeHtml(inv.ownerDisplayName)}${inv.dateLabel ? ` · ${escapeHtml(inv.dateLabel)}` : ''}${escapeHtml(expText)}</span></span>` +
            '</div>' +
            '<div class="member-row-actions">' +
              (canRespond
                ? `<button type="button" class="btn btn-sm btn-primary" data-app-action="accept-inbox-invite" data-code="${escapeHtml(inv.tripCode)}" data-invite-id="${escapeHtml(inv.inviteId)}">Accept</button>` +
                  `<button type="button" class="btn btn-sm" data-app-action="decline-inbox-invite" data-code="${escapeHtml(inv.tripCode)}" data-invite-id="${escapeHtml(inv.inviteId)}">Decline</button>`
                : `<button type="button" class="btn btn-sm" data-app-action="dismiss-inbox-invite" data-code="${escapeHtml(inv.tripCode)}" aria-label="Dismiss invite">Dismiss</button>`) +
            '</div>' +
          '</div>'
        );
      })
      .join('');
  }

  const removingCloudCodes = new Set<string>();

  async function removeLocalTripByCloudCode(code: string): Promise<void> {
    if (!code || removingCloudCodes.has(code)) return;
    const uid = latestCloudStatus?.uid || '';
    hubIndex = loadHubIndex(storage);
    const matches = hubIndex.trips.filter((t) => t.cloudCode === code && t.id !== deletingTripId);
    cloudTripSummaries = cloudTripSummaries.filter((c) => c.code !== code);
    if (!matches.length) {
      renderTripSwitcher();
      renderHeader();
      return;
    }
    removingCloudCodes.add(code);
    try {
      const removedTitles: string[] = [];
      let activeRemoved = false;
      for (const meta of matches) {
        removedTitles.push(meta.title);
        if (uid) clearTripSentInviteDrafts(storage, uid, code);
        await deleteVaultDocumentsForTrip(meta.id).catch(() => undefined);
        const idx = deleteTripData(storage, meta.id);
        hubIndex = idx;
        if (activeTrip?.id === meta.id) activeRemoved = true;
      }
      if (activeRemoved) {
        const nextId = hubIndex.activeTripId;
        activeTrip = nextId ? loadTripPlan(storage, nextId) : null;
        progress = activeTrip ? loadTripProgress(storage, activeTrip) : null;
        expensesMap = activeTrip ? loadTripExpenses(storage, activeTrip.id, activeTrip.totalDays) : {};
        settlementsMap = activeTrip ? loadTripSettlements(storage, activeTrip.id) : {};
        openStopIds.clear();
      }
      renderTripSwitcher();
      renderAll();
      void refreshVaultList();
      const label = removedTitles.length === 1 ? `"${removedTitles[0]}"` : `${removedTitles.length} trips`;
      showToast(`${label} was deleted on another device and removed here.`, { duration: 4800 });
    } finally {
      removingCloudCodes.delete(code);
    }
  }

  async function refreshCloudTripSummaries(): Promise<void> {
    if (!cloudSync || !latestCloudStatus?.signedIn) {
      cloudTripSummaries = [];
      cloudTripSummariesUid = '';
      return;
    }
    const uid = latestCloudStatus.uid;
    const localCodes = hubIndex.trips
      .map((t) => t.cloudCode || '')
      .filter((c) => Boolean(c) && c !== deletingCloudCode);
    try {
      const list = await cloudSync.listCloudTripSummaries(localCodes);
      if (latestCloudStatus?.uid === uid) {
        cloudTripSummaries = list;
        cloudTripSummariesUid = uid;
        renderTripSwitcher();
        renderHeader();
      }
    } catch {
      /* ignore transient offline error */
    }
  }

  /* ---------- Toast & Undo ---------- */
  function showToast(msg: string, opts?: { undoable?: boolean; duration?: number }): void {
    const el = document.getElementById('toast');
    const textEl = document.getElementById('toast-text');
    if (!el || !textEl) return;
    const canUndo = Boolean(opts?.undoable && undoStack.length);
    textEl.textContent = msg;
    el.classList.toggle('has-undo', canUndo);
    el.classList.add('is-visible');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.classList.remove('is-visible', 'has-undo');
    }, canUndo ? 7500 : opts?.duration || 3200);
  }

  function pushUndo(label: string, includePlan = false): void {
    if (!progress) return;
    undoStack.push({
      label,
      progress: JSON.parse(JSON.stringify(progress)) as TripProgress,
      expenses: JSON.parse(JSON.stringify(expensesMap)) as Record<string, ExpenseEntry>,
      ...(includePlan && activeTrip ? { plan: JSON.parse(JSON.stringify(activeTrip)) as TripDefinition } : {}),
    });
    if (undoStack.length > 10) undoStack.shift();
  }

  function isCloudBoundToActiveTrip(): boolean {
    if (!activeTrip || !cloudSync) return false;
    const bound = cloudSync.getCurrentTripCode();
    if (!bound) return false;
    const meta = hubIndex.trips.find((t) => t.id === activeTrip!.id);
    return Boolean(meta?.cloudCode && meta.cloudCode === bound);
  }

  function describeInviteEmailReason(reason?: string): string {
    if (reason === 'ip_not_authorized') return 'Email blocked by Brevo IP restriction — tap Email or Link';
    if (reason === 'sender_unverified') return 'Sender email not verified in Brevo — tap Email or Link';
    if (reason === 'api_key_invalid') return 'Brevo API key rejected — tap Email or Link';
    if (reason === 'rate_limited') return 'Email rate limit reached — tap Email or Link';
    if (reason === 'not_configured') return 'Email service not configured — tap Email or Link';
    if (reason === 'offline') return 'Offline — invite queued in-app only';
    if (reason === 'provider_error') return 'Email provider error — tap Resend, Email, or Link';
    return '';
  }

  function performUndo(): void {
    const entry = undoStack.pop();
    if (!entry || !activeTrip) return;
    if (entry.plan) {
      activeTrip = entry.plan;
      persistPlan();
    }
    progress = entry.progress;
    expensesMap = entry.expenses;
    persistProgress();
    saveTripExpenses(storage, activeTrip.id, expensesMap);
    if (isCloudBoundToActiveTrip()) {
      for (const exp of Object.values(expensesMap)) {
        void cloudSync!.pushExpense(exp);
      }
    }
    renderAll();
    showToast(`Undid ${entry.label}.`);
  }

  /* ---------- Persistence Helpers ---------- */
  function persistPlan(syncCloud = true): void {
    if (!activeTrip) return;
    activeTrip.updatedAt = Date.now();
    saveTripPlan(storage, activeTrip);
    hubIndex = loadHubIndex(storage);
    if (syncCloud && isCloudBoundToActiveTrip()) {
      void cloudSync!.pushPlan(activeTrip);
    }
  }

  function persistProgress(syncCloud = true): void {
    if (!activeTrip || !progress) return;
    saveTripProgress(storage, activeTrip.id, progress);
    if (syncCloud && isCloudBoundToActiveTrip()) cloudSync!.notifyProgressChange();
  }

  function getDefaultPayerId(): string {
    if (!activeTrip) return 'tr_me';
    const uid = latestCloudStatus?.uid;
    if (uid) {
      const linked = activeTrip.travelers.find((t) => t.uid === uid);
      if (linked) return linked.id;
    }
    return activeTrip.travelers[0]?.id || 'tr_me';
  }

  let lastSavedExpenseId = '';
  let lastSavedExpenseTimer: ReturnType<typeof setTimeout> | null = null;

  function saveExpense(exp: ExpenseEntry): void {
    if (!activeTrip) return;
    expensesMap[exp.id] = exp;
    saveTripExpenses(storage, activeTrip.id, expensesMap);
    lastSavedExpenseId = exp.id;
    if (lastSavedExpenseTimer) clearTimeout(lastSavedExpenseTimer);
    lastSavedExpenseTimer = setTimeout(() => {
      if (lastSavedExpenseId === exp.id) {
        lastSavedExpenseId = '';
        balancesView.renderExpensesFeed();
      }
      lastSavedExpenseTimer = null;
    }, 2200);
    if (isCloudBoundToActiveTrip()) void cloudSync!.pushExpense(exp);
    if (budgetSubTab !== 'expenses') switchBudgetSubTab('expenses');
    renderBudgetTab();
    renderItinerary();
    renderHistoryUI(latestCloudStatus);
  }

  function removeExpense(id: string): void {
    if (!activeTrip || !expensesMap[id]) return;
    pushUndo('delete expense');
    delete expensesMap[id];
    saveTripExpenses(storage, activeTrip.id, expensesMap);
    if (isCloudBoundToActiveTrip()) void cloudSync!.deleteExpense(id);
    renderBudgetTab();
    renderItinerary();
    renderHistoryUI(latestCloudStatus);
    showToast('Expense removed.', { undoable: true });
  }

  function saveSettlement(st: SettlementEntry): void {
    if (!activeTrip) return;
    settlementsMap[st.id] = st;
    saveTripSettlements(storage, activeTrip.id, settlementsMap);
    if (isCloudBoundToActiveTrip()) void cloudSync!.pushSettlement(st);
    balancesView.renderBalancesCard();
    renderHistoryUI(latestCloudStatus);
  }

  function removeSettlement(id: string): void {
    if (!activeTrip || !settlementsMap[id]) return;
    delete settlementsMap[id];
    saveTripSettlements(storage, activeTrip.id, settlementsMap);
    if (isCloudBoundToActiveTrip()) void cloudSync!.deleteSettlement(id);
    balancesView.renderBalancesCard();
    renderHistoryUI(latestCloudStatus);
    showToast('Settlement undone.');
  }

  function getLoggedSpendForItem(itemId: string): number | null {
    let sum = 0;
    let found = false;
    for (const ex of Object.values(expensesMap)) {
      if (ex.linkedItemId === itemId) {
        sum += ex.amount || 0;
        found = true;
      }
    }
    return found ? sum : null;
  }

  function getTotalEstimated(): number {
    if (!activeTrip) return 0;
    let est = 0;
    for (const s of activeTrip.stays) est += s.est || 0;
    for (const d of activeTrip.days) {
      for (const st of getStopsForDay(d.day)) {
        if (!progress?.skippedStops[st.id]) est += st.est || 0;
      }
    }
    // Include standalone non-linked expenses in estimated? Keep estimated as plan baseline, actual as expenses.
    return est;
  }

  function getStopsForDay(dayNum: number): TripStop[] {
    if (!activeTrip) return [];
    const dayObj = activeTrip.days.find((d) => d.day === dayNum);
    const base = dayObj ? dayObj.stops : [];
    const custom = (progress?.customStops || []).filter((c) => c.day === dayNum);
    const combined = [...base, ...custom];
    const orderList = progress?.stopOrder?.[String(dayNum)];
    if (!Array.isArray(orderList) || !orderList.length) return combined;
    const pos = new Map(orderList.map((id, idx) => [id, idx]));
    return combined.slice().sort((a, b) => (pos.get(a.id) ?? 9999) - (pos.get(b.id) ?? 9999));
  }

  function switchBookingsSubTab(subtab: 'passes' | 'checklist' | 'rules'): void {
    bookingsSubTab = subtab;
    document.querySelectorAll('.bookings-subtab-panel').forEach((p) => p.classList.remove('is-active'));
    document.getElementById(`bookings-subtab-${subtab}`)?.classList.add('is-active');
    document.querySelectorAll('[data-app-action="switch-bookings-subtab"]').forEach((btn) => {
      const isAct = btn.getAttribute('data-subtab') === subtab;
      btn.classList.toggle('is-active', isAct);
      btn.setAttribute('aria-selected', isAct ? 'true' : 'false');
    });
  }

  function switchBudgetSubTab(subtab: 'expenses' | 'balances' | 'insights'): void {
    budgetSubTab = subtab;
    document.querySelectorAll('.budget-subtab-panel').forEach((p) => p.classList.remove('is-active'));
    document.getElementById(`budget-subtab-${subtab}`)?.classList.add('is-active');
    document.querySelectorAll('[data-app-action="switch-budget-subtab"]').forEach((btn) => {
      const isAct = btn.getAttribute('data-subtab') === subtab;
      btn.classList.toggle('is-active', isAct);
      btn.setAttribute('aria-selected', isAct ? 'true' : 'false');
    });
  }

  function switchGroupSubTab(subtab: 'members' | 'conflicts' | 'history' | 'offline'): void {
    groupSubTab = subtab;
    document.querySelectorAll('.group-subtab-panel').forEach((p) => p.classList.remove('is-active'));
    document.getElementById(`group-subtab-${subtab}`)?.classList.add('is-active');
    document.querySelectorAll('[data-app-action="switch-group-subtab"]').forEach((btn) => {
      const isAct = btn.getAttribute('data-subtab') === subtab;
      btn.classList.toggle('is-active', isAct);
      btn.setAttribute('aria-selected', isAct ? 'true' : 'false');
    });
  }

  function openGroupTab(subtab: 'members' | 'conflicts' | 'history' | 'offline' = 'members'): void {
    document.getElementById('header-tools-popover')?.classList.remove('is-open');
    document.getElementById('tools-sheet-backdrop')?.classList.remove('is-open');
    document.getElementById('btn-tools-menu')?.setAttribute('aria-expanded', 'false');
    switchGroupSubTab(subtab);
    if (activeTrip && progress) {
      groupPanelOpenWithoutTrip = false;
      switchTab('group');
    } else {
      groupPanelOpenWithoutTrip = true;
      renderHeader();
    }
    void ensureCloudSync().then(() => {
      renderGroupUI();
      void refreshQrDisplay();
    });
  }

  function openManageMembersModal(): void {
    openGroupTab('members');
    window.setTimeout(() => {
      const target =
        document.getElementById('cloud-invites-section') &&
        !document.getElementById('cloud-invites-section')?.classList.contains('is-hidden')
          ? document.getElementById('cloud-invites-section')
          : document.getElementById('cloud-incoming-invites-section');
      target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 60);
  }

  /* ---------- Sub-Controllers ---------- */
  const balancesView = new BalancesViewController({
    getTrip: () => activeTrip,
    getExpenses: () => Object.values(expensesMap),
    getSettlements: () => Object.values(settlementsMap),
    getDefaultPayerId,
    getExpenseFilter: () => expenseListFilter,
    getActiveDay: () => Number(progress?.activeDay) || 1,
    getStopsForDay: (day: number) => getStopsForDay(day),
    getMemberName: getMemberNameByUid,
    getActiveMemberUids: () =>
      isCloudBoundToActiveTrip() && latestCloudStatus?.members?.length
        ? latestCloudStatus.members.map((m) => m.uid).filter(Boolean)
        : null,
    getPendingInviteCount: () => {
      const nowMs = Date.now();
      return (latestCloudStatus?.invites || []).filter(
        (i) => i.status === 'pending' && (!i.expiresAtMs || i.expiresAtMs > nowMs)
      ).length;
    },
    isExpenseQueued: (id: string) =>
      Boolean(
        latestCloudStatus?.outboxOps?.some(
          (op) => op.targetCollection === 'expenses' && op.targetDocId === id
        )
      ),
    getJustSavedExpenseId: () => lastSavedExpenseId,
    openManageMembers: openManageMembersModal,
    saveExpense,
    deleteExpense: removeExpense,
    saveSettlement,
    deleteSettlement: removeSettlement,
    showToast,
  });

  function isCollaboratorNonOwner(): boolean {
    if (!isCloudBoundToActiveTrip() || !latestCloudStatus) return false;
    return !latestCloudStatus.isOwner;
  }

  function handleSaveStopFromEditor(payload: StopEditorSavePayload): void {
    if (!activeTrip || !progress) return;
    const { mode, stop, origDay, targetDay } = payload;

    if (mode === 'create') {
      progress.customStops.push(stop);
      persistProgress();
      renderItinerary();
      renderBudgetTab();
      showToast('Stop added.');
      return;
    }

    if (mode === 'edit_custom') {
      const idx = progress.customStops.findIndex((s) => s.id === stop.id);
      if (idx >= 0) progress.customStops[idx] = stop;
      else progress.customStops.push(stop);
      if (origDay !== targetDay && progress.stopOrder[String(origDay)]) {
        progress.stopOrder[String(origDay)] = progress.stopOrder[String(origDay)].filter((id) => id !== stop.id);
      }
      persistProgress();
      renderItinerary();
      renderBudgetTab();
      showToast('Stop updated.');
      return;
    }

    // Existing planned stop
    if (isCollaboratorNonOwner() && cloudSync) {
      const proposalPlan: TripDefinition = {
        ...activeTrip,
        days: activeTrip.days.map((d) => {
          const filtered = d.stops.filter((s) => s.id !== stop.id);
          if (d.day !== targetDay) return { ...d, stops: filtered };
          const existingIdx = d.stops.findIndex((s) => s.id === stop.id);
          if (existingIdx >= 0 && origDay === targetDay) {
            const nextStops = d.stops.slice();
            nextStops[existingIdx] = stop;
            return { ...d, stops: nextStops };
          }
          return { ...d, stops: [...filtered, stop] };
        }),
      };
      void cloudSync.proposePlanStopChange(proposalPlan, stop.id).then((outcome) => {
        if (outcome === 'queued') {
          showToast('Offline — proposed stop edit queued for owner review.');
        } else if (outcome === 'submitted') {
          showToast('Stop edit sent to the trip owner for review (Group → Conflicts).');
        }
      });
      return;
    }

    activeTrip.days = activeTrip.days.map((d) => {
      const filtered = d.stops.filter((s) => s.id !== stop.id);
      if (d.day !== targetDay) return { ...d, stops: filtered };
      const existingIdx = d.stops.findIndex((s) => s.id === stop.id);
      if (existingIdx >= 0 && origDay === targetDay) {
        const nextStops = d.stops.slice();
        nextStops[existingIdx] = stop;
        return { ...d, stops: nextStops };
      }
      return { ...d, stops: [...filtered, stop] };
    });
    activeTrip.updatedAt = Date.now();
    if (origDay !== targetDay && progress.stopOrder[String(origDay)]) {
      progress.stopOrder[String(origDay)] = progress.stopOrder[String(origDay)].filter((id) => id !== stop.id);
    }
    saveTripPlan(storage, activeTrip);
    if (isCloudBoundToActiveTrip()) void cloudSync!.pushPlan(activeTrip);
    renderItinerary();
    renderBudgetTab();
    showToast('Stop & estimate updated.');
  }

  function removeStopById(stopId: string, dayNum?: number): void {
    if (!activeTrip || !progress || !stopId) return;

    const customStop = progress.customStops.find((s) => s.id === stopId);
    if (customStop) {
      pushUndo('remove stop');
      progress.customStops = progress.customStops.filter((s) => s.id !== stopId);
      delete progress.skippedStops[stopId];
      const dayKey = String(dayNum || customStop.day);
      if (progress.stopOrder[dayKey]) {
        progress.stopOrder[dayKey] = progress.stopOrder[dayKey].filter((id) => id !== stopId);
      }
      persistProgress();
      renderItinerary();
      renderBudgetTab();
      showToast('Stop removed.', { undoable: true });
      return;
    }

    // Already-created planned stop
    let plannedStop: TripStop | undefined;
    let plannedDay = dayNum || 0;
    for (const d of activeTrip.days) {
      const found = d.stops.find((s) => s.id === stopId);
      if (found) {
        plannedStop = found;
        plannedDay = d.day;
        break;
      }
    }
    if (!plannedStop) return;

    if (isCollaboratorNonOwner() && cloudSync) {
      void cloudSync.proposePlanStopDelete(stopId, plannedStop.title).then((outcome) => {
        if (outcome === 'queued') {
          showToast('Offline — proposed stop removal queued for owner review.');
        } else if (outcome === 'submitted') {
          showToast('Stop removal sent to the trip owner for review (Group → Conflicts).');
        }
      });
      return;
    }

    pushUndo('remove stop', true);
    activeTrip.days = activeTrip.days.map((d) =>
      d.day === plannedDay ? { ...d, stops: d.stops.filter((s) => s.id !== stopId) } : d
    );
    delete progress.skippedStops[stopId];
    const dayKey = String(plannedDay);
    if (progress.stopOrder[dayKey]) {
      progress.stopOrder[dayKey] = progress.stopOrder[dayKey].filter((id) => id !== stopId);
    }
    persistPlan();
    persistProgress();
    renderItinerary();
    renderBudgetTab();
    showToast('Stop removed.', { undoable: true });
  }

  const stopEditorView = new StopEditorViewController({
    getTrip: () => activeTrip,
    getIdToken: async () => {
      if (!cloudSync) return '';
      return await cloudSync.getIdToken();
    },
    isCollaboratorNonOwner,
    saveStop: handleSaveStopFromEditor,
    deleteStop: (stopId: string, day: number) => {
      removeStopById(stopId, day);
    },
    showToast,
  });

  function triggerGoogleSignIn(useRedirect = false, target: RedirectResumeTarget = 'sync'): Promise<AuthSignInResult> {
    const startWith = (s: GroupCloudSync | null): Promise<AuthSignInResult> => {
      if (!s) {
        const info: AuthErrorInfo = {
          code: 'auth/sdk-load-failed',
          message:
            cloudLoadErrorMsg ||
            'Could not load Google Sign-In. Check your internet connection or ad blocker and try again.',
          canRetryWithRedirect: false,
        };
        cloudSignInBusy = false;
        renderGroupUI();
        return Promise.resolve({ ok: false, error: info });
      }
      cloudSignInBusy = true;
      renderGroupUI();
      const promise = useRedirect ? s.signInWithRedirectFlow(target) : s.signIn();
      return promise.finally(() => {
        if (!useRedirect) {
          cloudSignInBusy = false;
          renderGroupUI();
        }
      });
    };

    // CRITICAL: when cloudSync is already loaded, invoke signInWithPopup synchronously inside the click gesture
    if (cloudSync) {
      return startWith(cloudSync);
    }
    cloudSignInBusy = true;
    renderGroupUI();
    return ensureCloudSync().then((s) => startWith(s));
  }

  let tripSetupBusy = false;

  function setTripSetupOverlay(visible: boolean, title?: string, phase?: string, sub?: string): void {
    const overlay = document.getElementById('trip-setup-overlay');
    const titleEl = document.getElementById('trip-setup-title');
    const phaseEl = document.getElementById('trip-setup-phase');
    const subEl = document.getElementById('trip-setup-sub');
    tripSetupBusy = visible;
    if (titleEl && title) titleEl.textContent = title;
    if (phaseEl && phase) phaseEl.textContent = phase;
    if (subEl && sub) subEl.textContent = sub;
    if (overlay) {
      overlay.classList.toggle('is-hidden', !visible);
      overlay.setAttribute('aria-busy', visible ? 'true' : 'false');
    }
    document.body.classList.toggle('trip-setup-locked', visible);
    const appShell = document.querySelector('.app-shell') as (HTMLElement & { inert?: boolean }) | null;
    if (appShell) appShell.inert = visible;
  }

  const wizard = new TripWizardController({
    storage,
    getCurrentUser: () => cloudSync?.getCurrentUser() || null,
    isAuthResolved: () =>
      cloudLoadFailed || (cloudSync ? cloudSync.isAuthResolved() : storage.get(CLOUD_HINT_KEY) !== '1'),
    requestGoogleSignIn: () => triggerGoogleSignIn(false, 'wizard'),
    requestGoogleSignInRedirect: () => triggerGoogleSignIn(true, 'wizard'),
    requestGoogleSignOut: async () => {
      await cloudSync?.signOutUser();
    },
    getIdToken: async () => {
      if (!cloudSync) return '';
      return await cloudSync.getIdToken();
    },
    onTripCreated: (trip, isAdapt, pendingInviteEmails) => {
      const currentUid = latestCloudStatus?.signedIn && latestCloudStatus?.isGoogleVerified ? latestCloudStatus.uid : undefined;
      activeTrip = trip;
      if (currentUid) unlockedForUid = currentUid;
      saveTripPlan(storage, trip, undefined, currentUid);
      setActiveTripId(storage, trip.id);
      hubIndex = loadHubIndex(storage);
      if (!isAdapt) {
        progress = loadTripProgress(storage, trip);
        saveTripProgress(storage, trip.id, progress);
        expensesMap = {};
        settlementsMap = {};
        saveTripExpenses(storage, trip.id, expensesMap);
        saveTripSettlements(storage, trip.id, settlementsMap);
      } else {
        progress = loadTripProgress(storage, trip);
        expensesMap = loadTripExpenses(storage, trip.id, trip.totalDays);
        settlementsMap = loadTripSettlements(storage, trip.id);
      }
      if (isAdapt && isCloudBoundToActiveTrip()) {
        void cloudSync!.pushPlan(trip);
      }
      mapViewActive = false;
      currentMapScope = 'all';
      renderAll();
      void fetchAllLegWeather();

      const shouldBlockForSpace =
        (!isAdapt && navigator.onLine !== false) ||
        (isAdapt && pendingInviteEmails.length > 0 && navigator.onLine !== false);

      if (!shouldBlockForSpace) {
        showToast(isAdapt ? 'Trip adapted to updated bookings!' : `Created "${trip.title}"!`);
        return;
      }

      const sendQueuedInvites = async (s: GroupCloudSync, uid: string) => {
        if (!pendingInviteEmails.length) return;
        const code = s.getCurrentTripCode();
        let createdCount = 0;
        let emailedCount = 0;
        const failedReasons: string[] = [];
        let lastEmailWarn = '';
        for (let idx = 0; idx < pendingInviteEmails.length; idx++) {
          const em = pendingInviteEmails[idx];
          setTripSetupOverlay(
            true,
            isAdapt ? 'Updating your trip…' : `Setting up "${trip.title}"`,
            `Sending invitation ${idx + 1} of ${pendingInviteEmails.length}…`
          );
          try {
            const res = await s.createEmailInvite(em);
            if (code) {
              saveSentInviteDraft(storage, uid, code, res.inviteId, {
                email: em,
                inboxHash: res.inboxHash,
                emailSent: res.emailSent === true,
                emailReason: res.emailSent ? undefined : res.emailReason,
                savedAtMs: Date.now(),
              });
            }
            saveSuggestedEmail(storage, uid, em);
            createdCount += 1;
            if (res.emailSent) emailedCount += 1;
            else if (res.emailReason) lastEmailWarn = describeInviteEmailReason(res.emailReason);
          } catch (err: unknown) {
            const reason = err instanceof Error ? err.message : 'failed';
            failedReasons.push(`${em} (${reason})`);
          }
        }
        renderGroupUI();
        renderBudgetTab();
        if (createdCount > 0 || failedReasons.length > 0) {
          openGroupTab('members');
          if (failedReasons.length > 0) {
            showToast(
              `Sent ${createdCount} invite${createdCount === 1 ? '' : 's'}; ${failedReasons.length} failed: ${failedReasons[0]}`,
              { duration: 6000 }
            );
          } else {
            showToast(
              emailedCount > 0
                ? `Sent ${emailedCount} invite email${emailedCount === 1 ? '' : 's'} (Pending confirmation).`
                : lastEmailWarn
                  ? `Created ${createdCount} pending invite${createdCount === 1 ? '' : 's'} — ${lastEmailWarn}`
                  : `Created ${createdCount} pending invite${createdCount === 1 ? '' : 's'} — added to their in-app inbox. Tap Email or Link to share.`,
              { duration: lastEmailWarn ? 6500 : 4000 }
            );
          }
        }
      };

      const ensureSpaceAndSendInvites = async () => {
        setTripSetupOverlay(
          true,
          isAdapt ? 'Updating your trip…' : `Setting up "${trip.title}"`,
          'Connecting to cloud sync…',
          'Please wait a moment while your private Trip Space finishes setting up before making changes.'
        );
        try {
          const s = await ensureCloudSync();
          const u = s?.getCurrentUser();
          if (!s || !u?.isGoogleVerified) {
            showToast(isAdapt ? 'Trip adapted to updated bookings!' : `Created "${trip.title}"!`);
            return;
          }
          const ownMeta = hubIndex.trips.find((t) => t.id === trip.id);
          // Strict per-trip isolation: only reuse a trip space when adapting an existing
          // trip that ALREADY owns its own cloudCode. Creating a new trip must ALWAYS
          // mint a brand-new Trip Space instead of leaking into the previously active trip.
          if (isAdapt && ownMeta?.cloudCode) {
            if (s.getCurrentTripCode() !== ownMeta.cloudCode) {
              setTripSetupOverlay(true, 'Updating your trip…', 'Opening your Trip Space…');
              await s.switchToTripSpace(ownMeta.cloudCode);
            }
            await sendQueuedInvites(s, u.uid);
            return;
          }
          setTripSetupOverlay(
            true,
            `Setting up "${trip.title}"`,
            'Creating private Trip Space…',
            'Please wait a moment while your itinerary and checklist sync before making changes.'
          );
          try {
            const code = await s.createTripSpace(trip);
            updateTripCloudCode(storage, trip.id, code);
            updateTripOwnerUid(storage, trip.id, u.uid);
            hubIndex = loadHubIndex(storage);
            renderGroupUI();
            if (pendingInviteEmails.length) {
              await sendQueuedInvites(s, u.uid);
            } else {
              showToast(`Created & synced "${trip.title}" (${code})!`);
            }
          } catch (err: unknown) {
            // Ensure we never keep sending edits/invites to another trip's space
            s.detachActiveTrip();
            renderGroupUI();
            const reason = err instanceof Error && err.message ? err.message.slice(0, 120) : '';
            showToast(
              pendingInviteEmails.length
                ? `Saved "${trip.title}" locally — cloud sync failed${reason ? `: ${reason}` : ''}. Reconnect to send invites.`
                : `Saved "${trip.title}" locally — cloud sync failed${reason ? `: ${reason}` : ''}.`,
              { duration: 6000 }
            );
          }
        } finally {
          setTripSetupOverlay(false);
        }
      };

      void ensureSpaceAndSendInvites();
    },
    showToast,
    refreshVaultList: () => refreshVaultList(),
  });

  /* ---------- Trip Switching ---------- */
  function selectTrip(tripId: string): void {
    const plan = loadTripPlan(storage, tripId);
    if (!plan) return;
    activeTrip = plan;
    progress = loadTripProgress(storage, plan);
    expensesMap = loadTripExpenses(storage, plan.id, plan.totalDays);
    settlementsMap = loadTripSettlements(storage, plan.id);
    setActiveTripId(storage, tripId);
    hubIndex = loadHubIndex(storage);
    mapViewActive = false;
    currentMapScope = 'all';
    openStopIds.clear();
    pendingDeleteTripId = '';
    pendingOfflineImportBundle = null;
    historyFilter = 'all';
    closeManagedModal(document.getElementById('trip-switcher-modal'));
    renderAll();
    void refreshVaultList();
    void fetchAllLegWeather();

    const meta = hubIndex.trips.find((t) => t.id === tripId);
    if (cloudSync) {
      if (meta?.cloudCode) {
        if (cloudSync.getCurrentTripCode() !== meta.cloudCode) {
          void cloudSync.switchToTripSpace(meta.cloudCode);
        }
      } else {
        // Strict per-trip isolation: detach previous synced trip when opening a local-only trip
        cloudSync.detachActiveTrip();
      }
    }
  }

  function renderTripSwitcher(): void {
    const listEl = document.getElementById('trip-switcher-list');
    const incomingSec = document.getElementById('switcher-incoming-section');
    const incomingList = document.getElementById('switcher-incoming-list');
    const cloudSec = document.getElementById('switcher-cloud-section');
    const cloudList = document.getElementById('switcher-cloud-list');
    const signOutBtn = document.getElementById('btn-switcher-sign-out');
    const modalProgressEl = document.getElementById('trip-switcher-delete-progress');
    if (!listEl) return;

    const anyDeleting = Boolean(deletingTripId || deletingCloudCode);
    if (modalProgressEl) modalProgressEl.classList.toggle('is-hidden', !anyDeleting);

    hubIndex = loadHubIndex(storage);
    const isSignedIn = Boolean(latestCloudStatus?.signedIn && latestCloudStatus?.isGoogleVerified);
    if (signOutBtn) signOutBtn.classList.toggle('is-hidden', !isSignedIn);

    if (incomingSec && incomingList) {
      const inboxHtml = isSignedIn ? renderIncomingInboxHtml(latestCloudStatus?.incomingInvites || [], true) : '';
      incomingList.innerHTML = inboxHtml;
      incomingSec.classList.toggle('is-hidden', !inboxHtml);
    }

    const visibleTrips = getVisibleTrips();
    if (!isSignedIn) {
      listEl.innerHTML =
        '<p class="wizard-muted-note m-0">Your trips are locked while signed out. Sign in with Google to view or switch your trips.</p>';
    } else if (!visibleTrips.length) {
      listEl.innerHTML =
        '<p class="wizard-muted-note m-0">No local trips on this device yet. Accept an invite above, recover a synced cloud trip below, or plan a new trip.</p>';
    } else {
      listEl.innerHTML = visibleTrips
        .map((t) => {
          const isActive = activeTrip?.id === t.id;
          const isDeleting = deletingTripId === t.id;
          const confirming = pendingDeleteTripId === t.id && !isDeleting;
          const cloudSummary = t.cloudCode ? cloudTripSummaries.find((c) => c.code === t.cloudCode) : null;
          const isSoloCloudOwner = Boolean(t.cloudCode && (!cloudSummary || (cloudSummary.isOwner && cloudSummary.memberCount <= 1)));
          const busyLabel = t.cloudCode && isSignedIn && !isSoloCloudOwner ? 'Leaving…' : 'Deleting…';
          const statusMsg = deletingTripPhase || busyLabel;
          let activeTravelerCount = t.travelerCount;
          if (isActive && activeTrip) {
            const liveUids =
              isCloudBoundToActiveTrip() && latestCloudStatus?.members?.length
                ? new Set(latestCloudStatus.members.map((m) => m.uid).filter(Boolean))
                : null;
            const activeOnly = activeTrip.travelers.filter(
              (tr) => !tr.isFormer && !(liveUids && tr.uid && !liveUids.has(tr.uid))
            );
            activeTravelerCount = activeOnly.length || 1;
          } else if (t.cloudCode && cloudSummary) {
            activeTravelerCount = Math.max(1, cloudSummary.memberCount);
          }
          return (
            `<div class="trip-switcher-card${isActive ? ' is-active' : ''}${confirming ? ' is-confirming' : ''}${isDeleting ? ' is-deleting' : ''}">` +
              `<button type="button" class="trip-switcher-main" data-app-action="select-trip" data-trip-id="${escapeHtml(t.id)}"${isDeleting ? ' disabled' : ''}>` +
                `<div class="trip-switcher-title-row">` +
                  `<strong>${escapeHtml(t.title)}</strong>` +
                  (t.cloudCode ? '<span class="trip-sync-badge">Synced</span>' : '') +
                '</div>' +
                `<div class="trip-switcher-sub">${escapeHtml(t.dateLabel)} · ${escapeHtml(t.legsLabel)}</div>` +
                `<div class="trip-switcher-meta">${t.totalDays}D · ${activeTravelerCount} ${activeTravelerCount === 1 ? 'traveler' : 'travelers'}</div>` +
              '</button>' +
              (isDeleting
                ? '<div class="trip-delete-progress-wrap">' +
                    `<progress class="m3-linear-progress is-danger" aria-label="${escapeHtml(statusMsg)}"></progress>` +
                    `<div class="trip-delete-status-line" role="status" aria-live="polite">` +
                      '<progress class="m3-spinner" aria-hidden="true"></progress>' +
                      `<span>${escapeHtml(statusMsg)}</span>` +
                    '</div>' +
                  '</div>' +
                  '<div class="trip-switcher-actions">' +
                    `<button type="button" class="btn btn-sm btn-danger is-busy" disabled>${busyLabel}</button>` +
                  '</div>'
                : '<div class="trip-switcher-actions">' +
                    (confirming
                      ? '<div class="trip-switcher-cloud-confirm">' +
                          '<div class="wizard-delete-confirm">' +
                            (t.cloudCode && isSignedIn
                              ? `<button type="button" class="btn btn-sm btn-danger" data-app-action="confirm-delete-trip-both" data-trip-id="${escapeHtml(t.id)}" data-code="${escapeHtml(t.cloudCode)}">${isSoloCloudOwner ? 'Delete' : 'Leave Trip'}</button>`
                              : `<button type="button" class="btn btn-sm btn-danger" data-app-action="confirm-delete-trip" data-trip-id="${escapeHtml(t.id)}">Delete</button>`) +
                            '<button type="button" class="btn btn-sm btn-ghost" data-app-action="cancel-delete-trip">Cancel</button>' +
                          '</div>' +
                          (t.cloudCode && isSignedIn
                            ? `<span class="trip-switcher-confirm-note">${isSoloCloudOwner ? 'Permanently deletes this trip from your device and the cloud.' : 'Leaves this shared trip and removes it from your device.'}</span>`
                            : '') +
                        '</div>'
                      : `<button type="button" class="btn btn-sm btn-ghost" data-app-action="adapt-trip" data-trip-id="${escapeHtml(t.id)}">Edit</button>` +
                        `<button type="button" class="btn btn-icon btn-ghost" data-app-action="delete-trip" data-trip-id="${escapeHtml(t.id)}" aria-label="Delete ${escapeHtml(t.title)}" title="Delete trip">${TRASH_ICON_SVG}</button>`) +
                  '</div>') +
            '</div>'
          );
        })
        .join('');
    }

    if (cloudSec && cloudList) {
      const cachedCodes = new Set(visibleTrips.map((t) => t.cloudCode).filter(Boolean));
      const recoverable = isSignedIn && cloudTripSummariesUid === latestCloudStatus?.uid
        ? cloudTripSummaries.filter((c) => !cachedCodes.has(c.code))
        : [];
      if (recoverable.length) {
        cloudList.innerHTML = recoverable
          .map((c) => {
            const isDeletingCloud = deletingCloudCode === c.code;
            const confirmingCloud = pendingDeleteCloudCode === c.code && !isDeletingCloud;
            const isSoloDelete = c.isOwner && c.memberCount <= 1;
            const actionLabel = isSoloDelete ? 'Delete' : 'Leave';
            const busyLabel = isSoloDelete ? 'Deleting…' : 'Leaving…';
            const statusMsg = deletingTripPhase || busyLabel;
            const datePart = c.dateLabel || 'Synced Trip';
            const metaLine = /\b\d+D\b/i.test(datePart)
              ? `${datePart} · ${c.code}`
              : `${datePart} · ${c.totalDays}D · ${c.code}`;
            return (
              `<div class="member-row${confirmingCloud ? ' is-confirming' : ''}${isDeletingCloud ? ' is-deleting' : ''}">` +
                '<div class="invite-meta-col">' +
                  `<span class="invite-hint-line"><strong>${escapeHtml(c.title)}</strong></span>` +
                  `<span class="invite-sub-line"><span>${escapeHtml(metaLine)}</span></span>` +
                '</div>' +
                (isDeletingCloud
                  ? '<div class="trip-delete-progress-wrap">' +
                      `<progress class="m3-linear-progress is-danger" aria-label="${escapeHtml(statusMsg)}"></progress>` +
                      '<div class="trip-delete-status-line" role="status" aria-live="polite">' +
                        '<progress class="m3-spinner" aria-hidden="true"></progress>' +
                        `<span>${escapeHtml(statusMsg)}</span>` +
                      '</div>' +
                    '</div>' +
                    '<div class="member-row-actions">' +
                      `<button type="button" class="btn btn-sm btn-danger is-busy" disabled>${busyLabel}</button>` +
                    '</div>'
                  : '<div class="member-row-actions">' +
                      (confirmingCloud
                        ? `<button type="button" class="btn btn-sm btn-danger" data-app-action="confirm-delete-cloud-trip" data-code="${escapeHtml(c.code)}">${actionLabel}</button>` +
                          '<button type="button" class="btn btn-sm btn-ghost" data-app-action="cancel-delete-cloud-trip">Cancel</button>'
                        : `<button type="button" class="btn btn-sm btn-primary" data-app-action="open-cloud-trip" data-code="${escapeHtml(c.code)}">Open</button>` +
                          `<button type="button" class="btn btn-icon btn-ghost" data-app-action="delete-cloud-trip" data-code="${escapeHtml(c.code)}" aria-label="${actionLabel} ${escapeHtml(c.title)}" title="${actionLabel} cloud trip">${TRASH_ICON_SVG}</button>`) +
                    '</div>') +
              '</div>'
            );
          })
          .join('');
        cloudSec.classList.remove('is-hidden');
      } else {
        cloudList.innerHTML = '';
        cloudSec.classList.add('is-hidden');
      }
    }
  }

  /* ---------- Weather (Dynamic Multi-Location + Free Open-Meteo Geocoding) ---------- */
  function loadWeatherCache(): void {
    try {
      const raw = storage.get(WEATHER_CACHE_KEY);
      if (raw) weatherCache = JSON.parse(raw) as Record<string, EnrichedWeatherSnapshot>;
    } catch {
      weatherCache = {};
    }
  }

  function saveWeatherCache(): void {
    storage.set(WEATHER_CACHE_KEY, JSON.stringify(weatherCache));
  }

  async function fetchLegWeather(legId: string): Promise<void> {
    if (!activeTrip || navigator.onLine === false) return;
    const leg = activeTrip.legs.find((l) => l.id === legId);
    if (!leg) return;

    const cacheKey = leg.name.toLowerCase();
    const cached = weatherCache[cacheKey];
    if (cached && Date.now() - cached.fetchedAt < 30 * 60 * 1000) {
      renderHeaderWeather();
      return;
    }

    if (leg.lat === undefined || leg.lon === undefined) {
      const geo = await geocodeLocation(leg.name);
      if (!geo) return;
      leg.lat = geo.lat;
      leg.lon = geo.lon;
      persistPlan(false);
    }

    try {
      const forecastUrl =
        `https://api.open-meteo.com/v1/forecast?latitude=${leg.lat}&longitude=${leg.lon}` +
        '&current=temperature_2m,wind_speed_10m&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,uv_index_max,sunset&timezone=auto&forecast_days=1';
      const [fRes, mRes] = await Promise.all([
        fetch(forecastUrl),
        leg.marine
          ? fetch(`https://marine-api.open-meteo.com/v1/marine?latitude=${leg.lat}&longitude=${leg.lon}&daily=wave_height_max&timezone=auto&forecast_days=1`).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (!fRes.ok) return;
      const fJson = (await fRes.json()) as Record<string, unknown>;
      const mJson = mRes && mRes.ok ? ((await mRes.json()) as Record<string, unknown>) : null;
      const parsed = parseForecastPayload(fJson, mJson);
      if (parsed) {
        weatherCache[cacheKey] = parsed;
        saveWeatherCache();
        renderHeaderWeather();
      }
    } catch {
      /* Stay quiet offline */
    }
  }

  async function fetchAllLegWeather(): Promise<void> {
    if (!activeTrip) return;
    await Promise.allSettled(activeTrip.legs.slice(0, 6).map((leg) => fetchLegWeather(leg.id)));
  }

  function renderHeaderWeather(): void {
    const pill = document.getElementById('climate-pill');
    const txt = document.getElementById('climate-pill-text');
    if (!pill || !txt || !activeTrip || !activeTrip.legs.length) {
      if (pill) pill.classList.add('is-hidden');
      return;
    }
    pill.classList.remove('is-hidden');
    const leg = activeTrip.legs.find((l) => l.id === progress?.climateLegId) || activeTrip.legs[0];
    const snap = weatherCache[leg.name.toLowerCase()];
    if (snap) {
      const caution = snap.seaCaution ? ' · Sea Caution' : '';
      txt.textContent = `${buildForecastSummaryText(leg.name, snap)}${caution}`;
    } else {
      txt.textContent = leg.name;
    }
  }

  /* ---------- Header & Empty State ---------- */
  function renderHeader(): void {
    const titleEl = document.getElementById('site-title');
    const dateEl = document.getElementById('site-date-label');
    const countdownEl = document.getElementById('trip-countdown-text');
    const switcherLabel = document.getElementById('trip-switcher-label');
    const emptyEl = document.getElementById('empty-trip-welcome');
    const tabsEl = document.getElementById('main-tabs-nav');
    const mainEl = document.getElementById('main-content');
    const mobileDock = document.getElementById('mobile-dock-wrap');
    const homeDock = document.getElementById('welcome-home-dock');
    const mobileNav = document.getElementById('mobile-bottom-nav');
    const exportJsonBtn = document.getElementById('btn-export-json-backup') as HTMLButtonElement | null;

    if (exportJsonBtn) {
      exportJsonBtn.disabled = !activeTrip;
    }

    const authSettled = Boolean(latestCloudStatus?.authResolved) || cloudLoadFailed;
    const isSignedIn = Boolean(latestCloudStatus?.signedIn && latestCloudStatus?.isGoogleVerified);
    const isRestoringSession = !isSignedIn && !authSettled && storage.get(CLOUD_HINT_KEY) === '1';
    if (isSignedIn || authSettled) {
      document.documentElement.removeAttribute('data-auth-restoring');
    }

    const toolsName = document.getElementById('tools-account-name');
    const toolsEmail = document.getElementById('tools-account-email');
    const toolsSignIn = document.getElementById('btn-tools-sign-in');
    const toolsSwitch = document.getElementById('btn-tools-switch-account');
    const toolsSignOut = document.getElementById('btn-tools-sign-out');
    if (toolsName) {
      toolsName.textContent = isSignedIn
        ? latestCloudStatus?.displayName || 'Google User'
        : isRestoringSession
          ? 'Restoring session…'
          : 'Not signed in';
    }
    if (toolsEmail) {
      toolsEmail.textContent = isSignedIn
        ? latestCloudStatus?.email || 'Verified Google Account'
        : isRestoringSession
          ? 'Checking your Google account'
          : 'Sign in with Google to unlock trips';
    }
    if (toolsSignIn) toolsSignIn.classList.toggle('is-hidden', isSignedIn || isRestoringSession);
    if (toolsSwitch) toolsSwitch.classList.toggle('is-hidden', !isSignedIn);
    if (toolsSignOut) toolsSignOut.classList.toggle('is-hidden', !isSignedIn);

    const welcomeRestoringView = document.getElementById('welcome-restoring-view');
    const welcomeOutView = document.getElementById('welcome-signed-out-view');
    const welcomeInView = document.getElementById('welcome-signed-in-view');
    if (welcomeRestoringView) welcomeRestoringView.classList.toggle('is-hidden', !isRestoringSession);
    if (welcomeOutView) welcomeOutView.classList.toggle('is-hidden', isSignedIn || isRestoringSession);
    if (welcomeInView) welcomeInView.classList.toggle('is-hidden', !isSignedIn);

    const welcomeSignInBtn = document.getElementById('btn-welcome-sign-in') as HTMLButtonElement | null;
    if (welcomeSignInBtn) {
      welcomeSignInBtn.disabled = cloudSignInBusy;
      const span = welcomeSignInBtn.querySelector('span');
      const label = returningFromRedirect
        ? 'Completing Google Sign-In…'
        : cloudSignInBusy
          ? 'Opening Google Sign-In…'
          : 'Continue with Google';
      if (span) span.textContent = label;
      else welcomeSignInBtn.textContent = label;
    }

    const greetingTitle = document.getElementById('welcome-greeting-title');
    const signedText = document.getElementById('welcome-signed-in-text');
    const welcomeAvatar = document.getElementById('welcome-user-avatar');
    const headerAvatarMedia = document.getElementById('header-avatar-media');
    const headerAvatarDot = document.getElementById('header-avatar-dot');

    const applyAvatarPhoto = (el: HTMLElement | null, photoUrl: string, initials: string) => {
      if (!el) return;
      const isSafePhoto = /^https:\/\//i.test(photoUrl) && (typeof navigator === 'undefined' || navigator.onLine !== false);
      const curSrc = el.getAttribute('data-photo-url') || '';
      if (isSafePhoto) {
        if (curSrc !== photoUrl) {
          el.setAttribute('data-photo-url', photoUrl);
          el.innerHTML = '';
          const img = document.createElement('img');
          img.src = photoUrl;
          img.alt = '';
          img.referrerPolicy = 'no-referrer';
          img.addEventListener('error', () => {
            el.setAttribute('data-photo-url', 'fallback');
            el.textContent = initials;
          });
          el.appendChild(img);
        }
      } else if (curSrc !== `initials:${initials}`) {
        el.setAttribute('data-photo-url', `initials:${initials}`);
        el.textContent = initials;
      }
    };

    const getTimeGreeting = (firstName: string): string => {
      const hr = new Date().getHours();
      const base = hr < 12 ? 'Good morning' : hr < 17 ? 'Good afternoon' : 'Good evening';
      return firstName ? `${base}, ${firstName}` : base;
    };

    const renderTripArtSvg = (variant: TripArtVariant): string => {
      if (variant === 'coast') {
        return (
          '<svg viewBox="0 0 56 56" fill="none" aria-hidden="true">' +
            '<rect width="56" height="56" rx="12" fill="var(--teal)" fill-opacity="0.14"/>' +
            '<circle cx="38" cy="18" r="8" fill="var(--amber)" fill-opacity="0.72"/>' +
            '<path d="M0 36 Q14 29 28 36 T56 34 V56 H0 Z" fill="var(--teal)" fill-opacity="0.28"/>' +
            '<path d="M0 44 Q14 39 28 44 T56 42 V56 H0 Z" fill="var(--teal)" fill-opacity="0.46"/>' +
            '<path d="M18 33 L24 18 L28 33 Z" fill="var(--surface)" fill-opacity="0.9"/>' +
          '</svg>'
        );
      }
      if (variant === 'heritage') {
        return (
          '<svg viewBox="0 0 56 56" fill="none" aria-hidden="true">' +
            '<rect width="56" height="56" rx="12" fill="var(--amber)" fill-opacity="0.15"/>' +
            '<circle cx="17" cy="17" r="7" fill="var(--amber)" fill-opacity="0.6"/>' +
            '<path d="M12 56 V36 C12 28 28 24 28 19 C28 24 44 28 44 36 V56 Z" fill="var(--amber)" fill-opacity="0.34"/>' +
            '<path d="M23 56 V44 C23 40 33 40 33 44 V56 Z" fill="var(--surface)" fill-opacity="0.88"/>' +
          '</svg>'
        );
      }
      if (variant === 'city') {
        return (
          '<svg viewBox="0 0 56 56" fill="none" aria-hidden="true">' +
            '<rect width="56" height="56" rx="12" fill="var(--teal)" fill-opacity="0.1"/>' +
            '<circle cx="40" cy="15" r="5" fill="var(--amber)" fill-opacity="0.58"/>' +
            '<rect x="8" y="30" width="12" height="26" rx="2" fill="var(--teal)" fill-opacity="0.26"/>' +
            '<rect x="22" y="21" width="13" height="35" rx="2" fill="var(--teal-dark)" fill-opacity="0.36"/>' +
            '<rect x="37" y="33" width="11" height="23" rx="2" fill="var(--teal)" fill-opacity="0.22"/>' +
            '<rect x="26" y="27" width="2" height="2" rx="0.5" fill="var(--surface)" fill-opacity="0.85"/>' +
            '<rect x="30" y="27" width="2" height="2" rx="0.5" fill="var(--surface)" fill-opacity="0.85"/>' +
            '<rect x="26" y="33" width="2" height="2" rx="0.5" fill="var(--surface)" fill-opacity="0.85"/>' +
          '</svg>'
        );
      }
      return (
        '<svg viewBox="0 0 56 56" fill="none" aria-hidden="true">' +
          '<rect width="56" height="56" rx="12" fill="var(--teal)" fill-opacity="0.13"/>' +
          '<circle cx="40" cy="16" r="7" fill="var(--amber)" fill-opacity="0.62"/>' +
          '<path d="M0 44 L17 22 L32 39 L42 29 L56 45 V56 H0 Z" fill="var(--teal)" fill-opacity="0.28"/>' +
          '<path d="M0 49 L22 31 L39 48 L56 41 V56 H0 Z" fill="var(--teal-dark)" fill-opacity="0.34"/>' +
        '</svg>'
      );
    };

    let userInitials = 'T';
    if (isSignedIn) {
      const fullName = (latestCloudStatus?.displayName || '').trim();
      const firstName = fullName.split(/\s+/)[0] || '';
      if (greetingTitle) greetingTitle.textContent = getTimeGreeting(firstName);
      const parts = (fullName || latestCloudStatus?.email || 'T').split(/[\s.@_-]+/).filter(Boolean);
      userInitials =
        parts.length >= 2
          ? `${parts[0][0]}${parts[1][0]}`.toUpperCase()
          : (parts[0]?.slice(0, 2) || 'T').toUpperCase();
      const photoUrl = latestCloudStatus?.photoURL || '';
      applyAvatarPhoto(welcomeAvatar, photoUrl, userInitials);
      applyAvatarPhoto(headerAvatarMedia, photoUrl, userInitials);
    } else {
      if (signedText) signedText.textContent = '';
      if (headerAvatarMedia && headerAvatarMedia.getAttribute('data-photo-url') !== 'signed_out') {
        headerAvatarMedia.setAttribute('data-photo-url', 'signed_out');
        headerAvatarMedia.innerHTML =
          '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
            '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>' +
            '<circle cx="12" cy="7" r="4"></circle>' +
          '</svg>';
      }
    }

    const upcomingListEl = document.getElementById('welcome-upcoming-list');
    const upcomingCountEl = document.getElementById('welcome-upcoming-count');
    const upcomingEmptyEl = document.getElementById('welcome-upcoming-empty');
    const manageAllBtn = document.getElementById('welcome-manage-all-btn');
    const pastSecEl = document.getElementById('welcome-past-section');
    const pastListEl = document.getElementById('welcome-past-list');
    const pastCountEl = document.getElementById('welcome-past-count');
    let hasAnyKnownTrip = Boolean(activeTrip);

    if (isSignedIn) {
      const todayIso = getLocalTodayIso();
      const localTrips = getVisibleTrips();
      const cachedCodes = new Set(localTrips.map((t) => t.cloudCode).filter(Boolean));
      const recoverableCloud =
        cloudTripSummariesUid === latestCloudStatus?.uid
          ? cloudTripSummaries.filter((c) => !cachedCodes.has(c.code))
          : [];
      hasAnyKnownTrip = hasAnyKnownTrip || localTrips.length > 0 || recoverableCloud.length > 0;

      interface HomeTripCardItem {
        action: 'select-trip' | 'open-cloud-trip';
        attrName: 'data-trip-id' | 'data-code';
        attrVal: string;
        title: string;
        meta: string;
        days: number;
        syncBadge: string;
        schedule: ReturnType<typeof classifyTripSchedule>;
      }

      const items: HomeTripCardItem[] = [];
      for (const t of localTrips) {
        let startDate = t.startDate || '';
        let endDate = t.endDate || '';
        if (!startDate) {
          const cached = loadTripPlan(storage, t.id);
          if (cached) {
            startDate = cached.startDate || '';
            endDate = cached.endDate || '';
          }
        }
        const schedule = classifyTripSchedule(
          { startDate, endDate, dateLabel: t.dateLabel, totalDays: t.totalDays },
          todayIso
        );
        const routeHint = t.legsLabel && t.legsLabel !== t.title ? t.legsLabel : '';
        items.push({
          action: 'select-trip',
          attrName: 'data-trip-id',
          attrVal: t.id,
          title: t.title,
          meta: [t.dateLabel || 'Dates TBD', routeHint].filter(Boolean).join(' · '),
          days: t.totalDays || 1,
          syncBadge: t.cloudCode ? 'Synced' : '',
          schedule,
        });
      }
      for (const c of recoverableCloud) {
        const schedule = classifyTripSchedule(
          { dateLabel: c.dateLabel, totalDays: c.totalDays },
          todayIso
        );
        items.push({
          action: 'open-cloud-trip',
          attrName: 'data-code',
          attrVal: c.code,
          title: c.title,
          meta: [c.dateLabel || 'Synced Trip', c.legsSummary || ''].filter(Boolean).join(' · '),
          days: c.totalDays || 1,
          syncBadge: 'Cloud',
          schedule,
        });
      }

      const upcomingItems = items
        .filter((it) => it.schedule.bucket !== 'past')
        .sort((a, b) => a.schedule.sortKey - b.schedule.sortKey);
      const pastItems = items
        .filter((it) => it.schedule.bucket === 'past')
        .sort((a, b) => a.schedule.sortKey - b.schedule.sortKey);

      const renderHomeTripCard = (it: HomeTripCardItem, isPast: boolean): string => {
        const art = getTripArtVariant(it.title);
        const toneClass =
          it.schedule.bucket === 'ongoing'
            ? ' is-live'
            : it.schedule.bucket === 'upcoming'
              ? ' is-soon'
              : isPast
                ? ' is-past'
                : '';
        return (
          `<button type="button" class="welcome-trip-card${isPast ? ' is-past' : ''}" data-app-action="${it.action}" ${it.attrName}="${escapeHtml(it.attrVal)}">` +
            `<span class="welcome-trip-art">${renderTripArtSvg(art)}<span class="welcome-trip-days">${it.days}D</span></span>` +
            '<span class="welcome-trip-body">' +
              `<span class="welcome-trip-kicker">` +
                `<span class="welcome-status-pill${toneClass}">${escapeHtml(it.schedule.badgeText)}</span>` +
                (it.syncBadge ? `<span class="trip-sync-badge">${escapeHtml(it.syncBadge)}</span>` : '') +
              '</span>' +
              `<span class="welcome-trip-title">${escapeHtml(it.title)}</span>` +
              `<span class="welcome-trip-meta">${escapeHtml(it.meta)}</span>` +
            '</span>' +
            '<svg class="welcome-alt-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
              '<polyline points="9 18 15 12 9 6"></polyline>' +
            '</svg>' +
          '</button>'
        );
      };

      if (upcomingListEl) {
        upcomingListEl.innerHTML = upcomingItems.slice(0, 8).map((it) => renderHomeTripCard(it, false)).join('');
        upcomingListEl.classList.toggle('is-hidden', upcomingItems.length === 0);
      }
      if (upcomingCountEl) {
        upcomingCountEl.textContent = String(upcomingItems.length);
        upcomingCountEl.classList.toggle('is-hidden', upcomingItems.length === 0);
      }
      if (upcomingEmptyEl) {
        upcomingEmptyEl.classList.toggle('is-hidden', upcomingItems.length > 0);
      }
      if (manageAllBtn) {
        manageAllBtn.classList.toggle('is-hidden', items.length === 0);
      }
      if (pastSecEl && pastListEl) {
        pastListEl.innerHTML = pastItems.slice(0, 8).map((it) => renderHomeTripCard(it, true)).join('');
        pastSecEl.classList.toggle('is-hidden', pastItems.length === 0);
      }
      if (pastCountEl) {
        pastCountEl.textContent = String(pastItems.length);
      }
      if (signedText) {
        const parts: string[] = [];
        if (upcomingItems.length > 0) parts.push(`${upcomingItems.length} upcoming`);
        if (pastItems.length > 0) parts.push(`${pastItems.length} past`);
        signedText.textContent = parts.length
          ? parts.join(' · ')
          : latestCloudStatus?.email || 'Your travel desk is ready';
      }
    } else {
      if (upcomingListEl) upcomingListEl.innerHTML = '';
      if (upcomingEmptyEl) upcomingEmptyEl.classList.add('is-hidden');
      if (upcomingCountEl) upcomingCountEl.classList.add('is-hidden');
      if (manageAllBtn) manageAllBtn.classList.add('is-hidden');
      if (pastListEl) pastListEl.innerHTML = '';
      if (pastSecEl) pastSecEl.classList.add('is-hidden');
    }

    const nowMs = Date.now();
    const pendingIncoming = isSignedIn
      ? (latestCloudStatus?.incomingInvites || []).filter(
          (i) => i.status === 'pending' && (!i.expiresAtMs || i.expiresAtMs > nowMs)
        )
      : [];
    const globalBanner = document.getElementById('global-incoming-invite-banner');
    const globalBannerText = document.getElementById('global-incoming-invite-text');
    if (globalBanner && globalBannerText) {
      if (activeTrip && pendingIncoming.length > 0) {
        globalBannerText.textContent = `You have ${pendingIncoming.length} pending trip invitation${pendingIncoming.length === 1 ? '' : 's'} waiting for your confirmation.`;
        globalBanner.classList.remove('is-hidden');
      } else {
        globalBanner.classList.add('is-hidden');
      }
    }
    const welcomeIncomingBox = document.getElementById('welcome-incoming-box');
    const welcomeIncomingList = document.getElementById('welcome-incoming-list');
    if (welcomeIncomingBox && welcomeIncomingList) {
      const inboxHtml = isSignedIn ? renderIncomingInboxHtml(latestCloudStatus?.incomingInvites || [], true) : '';
      welcomeIncomingList.innerHTML = inboxHtml;
      welcomeIncomingBox.classList.toggle('is-hidden', !inboxHtml);
    }

    const pendingConflictCount =
      isSignedIn && latestCloudStatus?.isOwner ? latestCloudStatus.pendingChangeRequestCount || 0 : 0;
    if (headerAvatarDot) {
      headerAvatarDot.classList.toggle('is-hidden', !(isSignedIn && (pendingIncoming.length > 0 || pendingConflictCount > 0)));
    }
    const conflictsBanner = document.getElementById('global-conflicts-banner');
    const conflictsBannerText = document.getElementById('global-conflicts-banner-text');
    if (conflictsBanner && conflictsBannerText) {
      if (activeTrip && pendingConflictCount > 0) {
        conflictsBannerText.textContent = `${pendingConflictCount} offline/protected change${pendingConflictCount === 1 ? '' : 's'} awaiting your review as trip owner.`;
        conflictsBanner.classList.remove('is-hidden');
      } else {
        conflictsBanner.classList.add('is-hidden');
      }
    }

    const backWelcomeBtn = document.getElementById('btn-group-back-welcome');
    if (backWelcomeBtn) {
      backWelcomeBtn.classList.toggle('is-hidden', Boolean(activeTrip));
    }

    const siteHeader = document.querySelector('.site-header');
    if (siteHeader) siteHeader.classList.toggle('is-no-trip', !activeTrip);
    const headerTitleBtn = document.querySelector('.header-title-btn');
    if (headerTitleBtn) {
      headerTitleBtn.classList.toggle('is-no-trips', !activeTrip && !hasAnyKnownTrip);
      if (!activeTrip && !hasAnyKnownTrip) {
        headerTitleBtn.setAttribute('aria-disabled', 'true');
      } else {
        headerTitleBtn.removeAttribute('aria-disabled');
      }
    }

    const cloudBtn = document.getElementById('btn-cloud-sync');
    if (cloudBtn) {
      cloudBtn.classList.toggle('is-trip-open', Boolean(activeTrip));
      cloudBtn.classList.toggle('is-hidden', !activeTrip && !groupPanelOpenWithoutTrip);
    }

    if (!activeTrip) {
      document.title = 'Trip Pocket Guide';
      if (titleEl) titleEl.textContent = 'Trip Pocket Guide';
      if (dateEl) dateEl.textContent = '';
      if (countdownEl) countdownEl.textContent = '';
      if (switcherLabel) switcherLabel.textContent = 'Trips';
      if (groupPanelOpenWithoutTrip) {
        if (emptyEl) emptyEl.classList.add('is-hidden');
        if (tabsEl) tabsEl.classList.add('is-hidden');
        if (mobileDock) mobileDock.classList.add('is-hidden');
        if (homeDock) homeDock.classList.add('is-hidden');
        homeDockWasVisible = false;
        tripDockWasVisible = false;
        if (mobileNav) mobileNav.classList.add('is-hidden');
        if (mainEl) mainEl.classList.remove('is-hidden');
        document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('is-active'));
        document.getElementById('panel-group')?.classList.add('is-active');
        switchGroupSubTab(groupSubTab);
      } else {
        if (emptyEl) emptyEl.classList.remove('is-hidden');
        if (tabsEl) tabsEl.classList.add('is-hidden');
        if (mainEl) mainEl.classList.add('is-hidden');
        if (mobileDock) mobileDock.classList.add('is-hidden');
        if (homeDock) homeDock.classList.toggle('is-hidden', !isSignedIn);
        if (isSignedIn && !homeDockWasVisible) {
          pulseExpandFab('welcome-home-fab-btn');
        }
        homeDockWasVisible = isSignedIn;
        tripDockWasVisible = false;
        if (mobileNav) mobileNav.classList.add('is-hidden');
      }
      renderHeaderWeather();
      return;
    }

    document.title = `${activeTrip.title} — Trip Pocket Guide`;
    if (titleEl) titleEl.textContent = activeTrip.title;
    if (dateEl) dateEl.textContent = activeTrip.dateLabel;
    if (switcherLabel) switcherLabel.textContent = activeTrip.legs.length > 1 ? `${activeTrip.legs.length} stops` : 'Trips';
    if (emptyEl) emptyEl.classList.add('is-hidden');
    if (tabsEl) tabsEl.classList.remove('is-hidden');
    if (mainEl) mainEl.classList.remove('is-hidden');
    if (mobileDock) mobileDock.classList.remove('is-hidden');
    if (homeDock) homeDock.classList.add('is-hidden');
    homeDockWasVisible = false;
    if (mobileNav) mobileNav.classList.remove('is-hidden');
    const shouldExpandTripFab = !tripDockWasVisible;
    tripDockWasVisible = true;
    syncMobileFab((progress?.activeTab || 'itinerary') as 'itinerary' | 'logistics' | 'budget' | 'group', {
      expand: shouldExpandTripFab,
    });

    if (countdownEl && isValidIsoDate(activeTrip.startDate)) {
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const [y, m, d] = activeTrip.startDate.split('-').map(Number);
      const diff = Math.round((new Date(y, m - 1, d).getTime() - today.getTime()) / 86_400_000);
      if (diff > 1) countdownEl.textContent = ` · In ${diff} days`;
      else if (diff === 1) countdownEl.textContent = ' · Tomorrow';
      else if (diff === 0) countdownEl.textContent = ' · Starts today';
      else if (diff < 0 && Math.abs(diff) < activeTrip.totalDays) countdownEl.textContent = ` · Day ${Math.abs(diff) + 1}`;
      else countdownEl.textContent = '';
    }
    renderHeaderWeather();
  }

  /* ---------- Tab Switching ---------- */
  let mobileFabCollapseTimer: number | null = null;
  let homeFabCollapseTimer: number | null = null;
  let lastMobileFabTab = '';
  let homeDockWasVisible = false;
  let tripDockWasVisible = false;

  function collapseMobileFab(id: 'mobile-fab-btn' | 'welcome-home-fab-btn'): void {
    document.getElementById(id)?.classList.remove('is-expanded');
    if (id === 'mobile-fab-btn' && mobileFabCollapseTimer !== null) {
      window.clearTimeout(mobileFabCollapseTimer);
      mobileFabCollapseTimer = null;
    }
    if (id === 'welcome-home-fab-btn' && homeFabCollapseTimer !== null) {
      window.clearTimeout(homeFabCollapseTimer);
      homeFabCollapseTimer = null;
    }
  }

  function pulseExpandFab(id: 'mobile-fab-btn' | 'welcome-home-fab-btn', durationMs = 2200): void {
    const fab = document.getElementById(id);
    if (!fab) return;
    collapseMobileFab(id);
    window.requestAnimationFrame(() => {
      fab.classList.add('is-expanded');
      const timer = window.setTimeout(() => {
        fab.classList.remove('is-expanded');
        if (id === 'mobile-fab-btn') mobileFabCollapseTimer = null;
        else homeFabCollapseTimer = null;
      }, durationMs);
      if (id === 'mobile-fab-btn') mobileFabCollapseTimer = timer;
      else homeFabCollapseTimer = timer;
    });
  }

  function syncMobileFab(
    tab: 'itinerary' | 'logistics' | 'budget' | 'group',
    opts?: { expand?: boolean }
  ): void {
    const fab = document.getElementById('mobile-fab-btn');
    const labelEl = document.getElementById('mobile-fab-label');
    if (!fab) return;
    const meta: Record<'itinerary' | 'logistics' | 'budget' | 'group', { aria: string; short: string }> = {
      itinerary: { aria: 'Add stop', short: 'Stop' },
      logistics: { aria: 'Add or edit booking', short: 'Booking' },
      budget: { aria: 'Log expense', short: 'Expense' },
      group: { aria: 'Invite member', short: 'Invite' },
    };
    const info = meta[tab];
    fab.setAttribute('aria-label', info.aria);
    fab.setAttribute('title', info.aria);
    if (labelEl) labelEl.textContent = info.short;

    const isTabEmpty = Boolean(
      activeTrip &&
        ((tab === 'itinerary' && getStopsForDay(Number(progress?.activeDay) || 1).length === 0) ||
          (tab === 'logistics' && activeTrip.bookings.length === 0) ||
          (tab === 'budget' && Object.keys(expensesMap).length === 0))
    );
    fab.classList.toggle('is-nudge', isTabEmpty);

    const shouldExpand = Boolean(opts?.expand || (lastMobileFabTab && lastMobileFabTab !== tab));
    lastMobileFabTab = tab;
    if (shouldExpand) {
      pulseExpandFab('mobile-fab-btn');
    }
  }

  function switchTab(tab: 'itinerary' | 'logistics' | 'budget' | 'group'): void {
    if (!progress) {
      if (tab === 'group') {
        groupPanelOpenWithoutTrip = true;
        renderHeader();
      }
      return;
    }
    groupPanelOpenWithoutTrip = false;
    progress.activeTab = tab;
    persistProgress(false);

    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('is-active'));
    document.getElementById(`panel-${tab}`)?.classList.add('is-active');

    document.querySelectorAll('[data-app-action="switch-tab"]').forEach((btn) => {
      const isAct = btn.getAttribute('data-tab') === tab;
      btn.classList.toggle('is-active', isAct);
      btn.setAttribute('aria-selected', isAct ? 'true' : 'false');
    });
    if (tab === 'logistics') {
      switchBookingsSubTab(bookingsSubTab);
    }
    if (tab === 'budget') {
      switchBudgetSubTab(budgetSubTab);
    }
    if (tab === 'group') {
      switchGroupSubTab(groupSubTab);
      void ensureCloudSync().then(() => {
        renderGroupUI();
        void refreshQrDisplay();
      });
    }
    syncMobileFab(tab, { expand: true });
    syncTablistRoving(document.getElementById('main-tabs-nav'));
    syncTablistRoving(document.getElementById('mobile-bottom-nav'));
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  /* ---------- Tab 1: Itinerary ---------- */
  function renderItinerary(): void {
    if (!activeTrip || !progress) return;
    const strip = document.getElementById('day-strip');
    const filterRow = document.getElementById('filter-row');
    const daysRoot = document.getElementById('itinerary-days-root');
    const mapScopeRow = document.getElementById('route-map-scope-row');
    const showAllBtn = document.getElementById('btn-show-all-days');
    const stickyLabel = document.getElementById('mobile-sticky-day-label');
    const stickyProg = document.getElementById('mobile-sticky-day-progress');

    if (strip) {
      strip.innerHTML = activeTrip.days
        .map((d) => {
          const leg = activeTrip!.legs.find((l) => l.id === d.legId);
          const isAct = !progress!.showAllDays && progress!.activeDay === d.day;
          const dStops = getStopsForDay(d.day);
          const dDone = dStops.filter((s) => progress!.checkedStops[s.id]).length;
          const { pct, isComplete } = computeDayCompletion(dStops.length, dDone);
          const accent = leg?.accentColor && /^#[0-9a-f]{3,8}$/i.test(leg.accentColor) ? leg.accentColor : 'var(--teal)';
          const dot = isComplete
            ? '<span class="day-pill-check" aria-hidden="true">✓</span>'
            : leg
              ? `<span class="day-pill-dot" style="background:${accent}" aria-hidden="true"></span>`
              : '';
          return (
            `<button type="button" class="day-pill${isAct ? ' is-active' : ''}${isComplete ? ' is-complete' : ''}" data-app-action="select-day" data-day="${d.day}" aria-pressed="${isAct ? 'true' : 'false'}" style="--day-accent:${accent}">` +
              `<span class="day-pill-num">${dot}D${d.day}</span>` +
              `<span class="day-pill-date">${escapeHtml(d.shortDate)}</span>` +
              (pct > 0 ? `<span class="day-pill-progress" style="width:${pct}%" aria-hidden="true"></span>` : '') +
            '</button>'
          );
        })
        .join('');
    }

    if (showAllBtn) {
      showAllBtn.textContent = progress.showAllDays ? 'Single Day View' : `Show All ${activeTrip.totalDays} Days`;
      showAllBtn.setAttribute('aria-pressed', progress.showAllDays ? 'true' : 'false');
    }

    if (filterRow) {
      filterRow.innerHTML = activeTrip.experienceFilters
        .map(
          (f) =>
            `<button type="button" class="filter-pill${progress!.activeFilter === f.id ? ' is-active' : ''}" data-app-action="set-filter" data-filter="${escapeHtml(f.id)}">${escapeHtml(f.label)}</button>`
        )
        .join('');
    }

    if (mapScopeRow) {
      mapScopeRow.innerHTML =
        activeTrip.legs
          .map(
            (l) =>
              `<button type="button" class="route-scope-btn${currentMapScope === l.id ? ' is-active' : ''}" data-app-action="map-scope" data-scope="${escapeHtml(l.id)}">${escapeHtml(l.name)}</button>`
          )
          .join('') +
        `<button type="button" class="route-scope-btn${currentMapScope === 'all' ? ' is-active' : ''}" data-app-action="map-scope" data-scope="all">All</button>` +
        '<select id="route-map-day-select" class="route-map-day-select" aria-label="Filter by day">' +
          '<option value="">All in selection</option>' +
          activeTrip.days.map((d) => `<option value="${d.day}"${currentMapScope === String(d.day) ? ' selected' : ''}>Day ${d.day}</option>`).join('') +
        '</select>';
    }

    if (mapViewActive) renderRouteDirectory();

    const activeDayObj = activeTrip.days.find((d) => d.day === progress!.activeDay) || activeTrip.days[0];
    if (stickyLabel && activeDayObj) stickyLabel.textContent = `Day ${activeDayObj.day} · ${activeDayObj.region}`;
    if (stickyProg && activeDayObj) {
      const stops = getStopsForDay(activeDayObj.day);
      const done = stops.filter((s) => progress!.checkedStops[s.id]).length;
      const { pct } = computeDayCompletion(stops.length, done);
      stickyProg.textContent = `${done}/${stops.length}`;
      const stickyFill = document.getElementById('mobile-sticky-daybar-fill');
      if (stickyFill) stickyFill.style.width = `${pct}%`;
    }

    if (!daysRoot) return;
    const q = searchQuery.trim().toLowerCase();
    const visibleDays = progress.showAllDays || q
      ? activeTrip.days
      : activeTrip.days.filter((d) => d.day === progress!.activeDay);

    const allDays = activeTrip.days;
    const singleView = !progress.showAllDays && !q;

    let html = '';
    for (const d of visibleDays) {
      const dayIdx = allDays.findIndex((item) => item.day === d.day);
      const prevDay = dayIdx > 0 ? allDays[dayIdx - 1] : null;
      const nextDay = dayIdx >= 0 && dayIdx < allDays.length - 1 ? allDays[dayIdx + 1] : null;
      const leg = activeTrip.legs.find((l) => l.id === d.legId);
      const accent = leg?.accentColor && /^#[0-9a-f]{3,8}$/i.test(leg.accentColor) ? leg.accentColor : 'var(--teal)';
      const transitionLabel = getLegTransitionLabel(prevDay, d, activeTrip.legs);

      let stops = getStopsForDay(d.day);
      if (progress.activeFilter !== 'all') {
        stops = stops.filter((s) => (s.tags || []).includes(progress!.activeFilter));
      }
      if (q) {
        stops = stops.filter((s) =>
          `${s.title} ${s.desc} ${(s.highlights || []).join(' ')} ${d.region}`.toLowerCase().includes(q)
        );
      }

      const carryOverItems = getCarryOverStopsForDay(d.day, getStopsForDay).filter(({ stop }) => {
        if (progress!.activeFilter !== 'all' && !(stop.tags || []).includes(progress!.activeFilter)) return false;
        if (q) {
          const hay = `${stop.title} ${stop.desc} ${(stop.highlights || []).join(' ')} ${progress!.stopNotes[stop.id] || ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      if (q && !stops.length && !carryOverItems.length) continue;

      const dayStopsAll = getStopsForDay(d.day);
      const dayDone = dayStopsAll.filter((s) => progress!.checkedStops[s.id]).length;
      const { pct: dayPct } = computeDayCompletion(dayStopsAll.length, dayDone);
      const daySpent = Object.values(expensesMap)
        .filter((ex) => ex.day === d.day)
        .reduce((sum, ex) => sum + (ex.amount || 0), 0);

      const sortedStops = sortStopsChronologically(stops);
      const carryOverHtml = carryOverItems
        .map(({ stop, fromDay, label }) =>
          renderStopRow(stop, fromDay, {
            isCarryOver: true,
            displayTimeOverride: label,
            expandKey: `carry_${stop.id}`,
          })
        )
        .join('');
      const stopsHtml = sortedStops
        .map(({ stop, endsNextDay }) => renderStopRow(stop, d.day, { endsNextDay }))
        .join('');
      const allRowsHtml = carryOverHtml + stopsHtml;

      const navFooterHtml =
        singleView && (prevDay || nextDay)
          ? '<div class="day-card-nav no-print">' +
              (prevDay
                ? `<button type="button" class="btn btn-sm day-nav-btn" data-app-action="select-day" data-day="${prevDay.day}">‹ Day ${prevDay.day}</button>`
                : '<span></span>') +
              (nextDay
                ? `<button type="button" class="btn btn-sm day-nav-btn" data-app-action="select-day" data-day="${nextDay.day}">Day ${nextDay.day} ›</button>`
                : '<span></span>') +
            '</div>'
          : '';

      html +=
        `<article class="day-card" data-day="${d.day}" style="--leg-accent:${accent}">` +
          `<div class="day-card-progress" aria-hidden="true"><div class="day-card-progress-fill" style="width:${dayPct}%"></div></div>` +
          (transitionLabel
            ? `<div class="leg-transition-ribbon" role="note">${escapeHtml(transitionLabel)}</div>`
            : '') +
          '<div class="day-card-head">' +
            '<div>' +
              '<div class="day-card-meta-row">' +
                `<div class="day-region-tag" style="color:${accent}">${escapeHtml(d.region)}${d.isTransitDay ? ' · Transit Day' : ''}</div>` +
                `<span class="day-progress-pill tabular">${dayDone}/${dayStopsAll.length} done</span>` +
                (daySpent > 0 ? `<span class="day-progress-pill tabular">${escapeHtml(formatINR(daySpent))}</span>` : '') +
              '</div>' +
              `<h2 class="day-card-title">${escapeHtml(d.title)}</h2>` +
            '</div>' +
            `<button type="button" class="btn btn-sm no-print hide-mobile-fab-dup" data-app-action="toggle-add-stop" data-day="${d.day}">+ Stop</button>` +
          '</div>' +
          `<div class="stops-flow">${allRowsHtml || '<p class="map-list-empty">No stops planned for this day yet. Tap <strong>+</strong> to add one.</p>'}</div>` +
          navFooterHtml +
        '</article>';
    }

    daysRoot.innerHTML =
      html ||
      '<div class="section-card" style="text-align:center;">' +
        '<p class="map-list-empty m-0">No stops match your search or filter.</p>' +
        '<button type="button" class="btn btn-sm mt-sm" data-app-action="clear-filters">Clear Search &amp; Filter</button>' +
      '</div>';
  }

  function renderStopRow(
    st: TripStop,
    dayNum: number,
    opts?: { endsNextDay?: boolean; isCarryOver?: boolean; displayTimeOverride?: string; expandKey?: string }
  ): string {
    const endsNextDay = Boolean(opts?.endsNextDay);
    const isCarryOver = Boolean(opts?.isCarryOver);
    const expandKey = opts?.expandKey || st.id;
    const checked = Boolean(progress?.checkedStops[st.id]);
    const skipped = Boolean(progress?.skippedStops[st.id]);
    const expanded = openStopIds.has(expandKey);
    const logged = getLoggedSpendForItem(st.id);
    const cost = formatStopCostDisplay(st.est || 0, logged);
    const displayTime = opts?.displayTimeOverride || formatTimeRangeDisplay(st.time);
    const mapQuery = st.maps?.[0]?.query || st.mapQuery || st.title;
    const navUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(mapQuery)}`;
    const note = progress?.stopNotes[st.id] || '';
    const legacyEstNote = (st.estNote || '').trim();
    const showLegacyEstNote = Boolean(legacyEstNote && !(st.desc || '').includes(legacyEstNote));
    const transitConnector =
      !isCarryOver && st.transitAfter && !skipped
        ? `<div class="stop-transit-connector" aria-label="Next transit"><span class="stop-transit-arrow" aria-hidden="true">↳</span>${escapeHtml(st.transitAfter)}</div>`
        : '';

    const metaParts: string[] = [
      `<span class="stop-summary-time tabular">${escapeHtml(displayTime)}</span>`,
    ];
    if (cost.text) {
      metaParts.push('<span class="stop-meta-dot" aria-hidden="true">·</span>');
      metaParts.push(
        `<span class="stop-summary-cost tabular is-${cost.kind}" title="${cost.kind === 'actual' ? 'Logged spend' : 'Estimated cost'}">${escapeHtml(cost.text)}</span>`
      );
    }

    const pillLabel = isCarryOver ? `From Day ${dayNum}` : endsNextDay ? '→ Next day' : '';

    return (
      '<div class="stop-timeline-item">' +
        `<div class="stop-row${checked ? ' is-done' : ''}${skipped ? ' is-skipped' : ''}${expanded ? ' is-expanded' : ''}" data-stop-id="${escapeHtml(st.id)}">` +
          '<div class="stop-row-summary">' +
            `<button type="button" class="stop-check-btn${checked ? ' is-checked' : ''}" data-app-action="toggle-stop" data-stop-id="${escapeHtml(st.id)}" aria-pressed="${checked ? 'true' : 'false'}" aria-label="Mark ${escapeHtml(st.title)} visited"></button>` +
            `<button type="button" class="stop-summary-main" data-app-action="toggle-stop-expand" data-stop-id="${escapeHtml(st.id)}" data-expand-key="${escapeHtml(expandKey)}" aria-expanded="${expanded ? 'true' : 'false'}">` +
              `<span class="stop-summary-title">${escapeHtml(st.title)}</span>` +
              `<span class="stop-meta-row">${metaParts.join('')}</span>` +
              (pillLabel ? `<span class="stop-pill-row"><span class="stop-carryover-pill">${escapeHtml(pillLabel)}</span></span>` : '') +
            '</button>' +
            '<div class="stop-summary-right">' +
              `<a class="stop-map-pin" href="${escapeHtml(navUrl)}" target="_blank" rel="noopener noreferrer" aria-label="Open ${escapeHtml(st.title)} in Google Maps" title="Open in Google Maps">` +
                '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path><circle cx="12" cy="10" r="3"></circle></svg>' +
              '</a>' +
              `<button type="button" class="stop-chevron-btn no-print" data-app-action="toggle-stop-expand" data-stop-id="${escapeHtml(st.id)}" data-expand-key="${escapeHtml(expandKey)}" aria-expanded="${expanded ? 'true' : 'false'}" aria-label="${expanded ? 'Collapse' : 'Expand'} ${escapeHtml(st.title)}">` +
                '<svg class="stop-disclosure-chevron" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"></polyline></svg>' +
              '</button>' +
            '</div>' +
          '</div>' +
          (expanded
            ? '<div class="stop-row-detail">' +
                '<div class="stop-detail-body">' +
                  (st.desc ? `<p class="stop-detail-desc">${escapeHtml(st.desc)}</p>` : '') +
                  (showLegacyEstNote ? `<p class="stop-detail-desc">${escapeHtml(legacyEstNote)}</p>` : '') +
                  (st.highlights?.length
                    ? `<ul class="stop-detail-highlights">${st.highlights.map((h) => `<li>${escapeHtml(h)}</li>`).join('')}</ul>`
                    : '') +
                  '<div class="stop-note-wrap">' +
                    `<input type="text" class="text-input stop-note-input" data-stop-note-id="${escapeHtml(st.id)}" value="${escapeHtml(note)}" placeholder="Add a shared note for this stop…" maxlength="300" />` +
                  '</div>' +
                '</div>' +
                '<div class="stop-detail-actions no-print">' +
                  '<div class="stop-detail-actions-group">' +
                    `<button type="button" class="btn btn-sm btn-primary" data-app-action="log-stop-spend" data-stop-id="${escapeHtml(st.id)}" data-day="${dayNum}">Log Spend</button>` +
                    `<button type="button" class="btn btn-sm" data-app-action="edit-stop" data-stop-id="${escapeHtml(st.id)}" data-day="${dayNum}">Edit</button>` +
                  '</div>' +
                  '<div class="stop-detail-actions-group">' +
                    `<button type="button" class="btn btn-sm btn-ghost" data-app-action="skip-stop" data-stop-id="${escapeHtml(st.id)}">${skipped ? 'Restore' : 'Skip'}</button>` +
                    `<button type="button" class="btn btn-sm btn-danger-outline" data-app-action="remove-stop" data-stop-id="${escapeHtml(st.id)}" data-day="${dayNum}">${!st.isCustom && isCollaboratorNonOwner() ? 'Propose Removal' : 'Remove'}</button>` +
                  '</div>' +
                '</div>' +
              '</div>'
            : '') +
        '</div>' +
        transitConnector +
      '</div>'
    );
  }

  function renderRouteDirectory(): void {
    const listEl = document.getElementById('route-map-stop-list');
    if (!listEl || !activeTrip) return;
    const stops: DirectoryStopItem[] = [];
    for (const d of activeTrip.days) {
      if (/^\d+$/.test(currentMapScope) && d.day !== Number(currentMapScope)) continue;
      if (currentMapScope !== 'all' && !/^\d+$/.test(currentMapScope) && d.legId !== currentMapScope) continue;
      for (const st of getStopsForDay(d.day)) {
        stops.push({
          id: st.id,
          day: d.day,
          slot: st.slot,
          time: st.time,
          title: st.title,
          mapQuery: st.maps?.[0]?.query || st.mapQuery || st.title,
          est: st.est || 0,
          actual: getLoggedSpendForItem(st.id),
          checked: Boolean(progress?.checkedStops[st.id]),
        });
      }
    }
    listEl.innerHTML = renderRouteDirectoryHtml(stops, { interactive: false });
  }

  /* ---------- Tab 2: Bookings, Docs & Phased Checklist ---------- */
  function renderBookingsTab(): void {
    if (!activeTrip || !progress) return;

    // 1. Bookings boarding-pass cards
    const cardList = document.getElementById('bookings-card-list');
    if (cardList) {
      const sorted = activeTrip.bookings
        .slice()
        .sort((a, b) => (a.date || '').localeCompare(b.date || '') || (a.startTime || '').localeCompare(b.startTime || ''));
      if (!sorted.length) {
        cardList.innerHTML =
          '<div class="booking-empty-state">' +
            '<p class="wallet-summary-empty m-0">No bookings added yet. Tap <strong>+</strong> to add flights, trains, stays, or permits.</p>' +
            '<button type="button" class="btn btn-sm btn-primary mt-xs no-print hide-mobile-fab-dup" data-app-action="adapt-trip">+ Add Booking</button>' +
          '</div>';
      } else {
        cardList.innerHTML = sorted
          .map((b) => {
            const route = b.from && b.to ? `${b.from} → ${b.to}` : b.destination || b.label;
            const timeRange = b.startTime && b.endTime ? `${b.startTime} – ${b.endTime}` : b.startTime || '';
            const metaLine = [b.provider || '', b.baggageNote || '', b.transferNote || ''].filter(Boolean).join(' · ');
            const dateText = b.date
              ? formatShortDate(b.date) + (b.endDate && b.endDate !== b.date ? ` – ${formatShortDate(b.endDate)}` : '')
              : 'TBD';
            const hasFooter = Boolean(b.pnr || b.cost || b.prepaid);
            return (
              `<article class="booking-card" data-booking-type="${escapeHtml(b.type)}">` +
                '<div class="booking-card-top">' +
                  `<span class="booking-type-badge">${buildBookingIconSvg(b.type)}<span>${escapeHtml(buildBookingIconLabel(b.type))}</span></span>` +
                  `<span class="booking-date tabular">${escapeHtml(dateText)}${timeRange ? ` · ${escapeHtml(timeRange)}` : ''}</span>` +
                '</div>' +
                '<div class="booking-card-body">' +
                  `<div class="booking-route route-code">${escapeHtml(route)}</div>` +
                  `<div class="booking-label">${escapeHtml(b.label)}</div>` +
                  (metaLine ? `<div class="booking-meta">${escapeHtml(metaLine)}</div>` : '') +
                '</div>' +
                (hasFooter
                  ? '<div class="booking-card-footer">' +
                      (b.pnr
                        ? `<button type="button" class="booking-pnr-btn" data-app-action="copy-text" data-copy-text="${escapeHtml(b.pnr)}" data-copy-label="PNR" aria-label="Copy booking reference ${escapeHtml(b.pnr)}">` +
                            '<span class="booking-pnr-k">Ref</span>' +
                            `<span class="booking-pnr-v">${escapeHtml(b.pnr)}</span>` +
                            '<span class="booking-pnr-copy no-print">Copy</span>' +
                          '</button>'
                        : '<span></span>') +
                      '<div class="booking-footer-right">' +
                        (b.prepaid ? '<span class="booking-status-pill is-paid">Prepaid</span>' : '') +
                        (b.cost ? `<span class="booking-cost tabular">${escapeHtml(formatINR(b.cost))}</span>` : '') +
                      '</div>' +
                    '</div>'
                  : '') +
              '</article>'
            );
          })
          .join('');
      }
    }

    // 2. Wallet summary & manual editor
    const walletSummary = document.getElementById('wallet-summary-list');
    const walletEmpty = document.getElementById('wallet-empty-state');
    const allFields = [...activeTrip.walletFields, ...activeTrip.emergencyFields];
    const savedRows = allFields.filter((f) => Boolean(progress!.wallet[f.key]?.trim()));

    if (walletSummary) {
      walletSummary.innerHTML = savedRows
        .map((f) => {
          const val = progress!.wallet[f.key];
          const tel = f.isPhone ? sanitizePhoneForTel(val) : '';
          return (
            '<div class="wallet-summary-row">' +
              `<span class="wallet-summary-label">${escapeHtml(f.label)}</span>` +
              (tel
                ? `<a class="wallet-summary-val" href="tel:${escapeHtml(tel)}">${escapeHtml(val)}</a>`
                : `<span class="wallet-summary-val">${escapeHtml(val)}</span>`) +
            '</div>'
          );
        })
        .join('');
    }
    if (walletEmpty) {
      const hasFiles = !document.getElementById('doc-vault-card')?.classList.contains('is-empty');
      walletEmpty.classList.toggle('is-hidden', savedRows.length > 0 || hasFiles);
    }

    const walletGrid = document.getElementById('wallet-grid');
    if (walletGrid) {
      walletGrid.innerHTML = activeTrip.walletFields
        .map(
          (f) =>
            '<div class="form-field">' +
              `<label for="wf_${escapeHtml(f.key)}">${escapeHtml(f.label)}</label>` +
              `<input id="wf_${escapeHtml(f.key)}" type="text" class="text-input" data-wallet-key="${escapeHtml(f.key)}" value="${escapeHtml(progress!.wallet[f.key] || '')}" placeholder="${escapeHtml(f.placeholder)}" maxlength="180" />` +
            '</div>'
        )
        .join('');
    }
    const emergencyGrid = document.getElementById('emergency-wallet-grid');
    if (emergencyGrid) {
      emergencyGrid.innerHTML = activeTrip.emergencyFields
        .map(
          (f) =>
            '<div class="form-field">' +
              `<label for="ef_${escapeHtml(f.key)}">${escapeHtml(f.label)}</label>` +
              `<input id="ef_${escapeHtml(f.key)}" type="tel" class="text-input" data-wallet-key="${escapeHtml(f.key)}" value="${escapeHtml(progress!.wallet[f.key] || '')}" placeholder="${escapeHtml(f.placeholder)}" maxlength="80" />` +
            '</div>'
        )
        .join('');
    }

    // 3. Phased Trip Checklist
    renderPhaseChecklist();

    // 4. Rules & Weather Backup
    const rulesRoot = document.getElementById('rules-grid-root');
    const backupNote = document.getElementById('weather-backup-note');
    if (rulesRoot) {
      rulesRoot.innerHTML = activeTrip.rules
        .map(
          (r) =>
            '<div class="rule-item">' +
              `<h3 class="rule-title">${escapeHtml(r.title)}</h3>` +
              `<p class="rule-desc">${escapeHtml(r.desc)}</p>` +
            '</div>'
        )
        .join('');
    }
    if (backupNote) {
      backupNote.textContent = activeTrip.weatherBackupNote || '';
    }
  }

  function isCheckItemDone(checkType: string, id: string): boolean {
    if (!progress) return false;
    if (checkType === 'master') return Boolean(progress.checkedMaster[id]);
    if (checkType === 'day-item') return Boolean(progress.checkedDayItems[id]);
    return Boolean(progress.checkedPacking[id]);
  }

  function renderPhaseChecklist(): void {
    if (!activeTrip || !progress) return;
    const tabsEl = document.getElementById('phase-checklist-tabs');
    const bodyEl = document.getElementById('phase-checklist-body');
    const badgeEl = document.getElementById('total-checklist-badge');
    const fillEl = document.getElementById('checklist-bar-fill');
    const subEl = document.getElementById('phase-checklist-subtitle');
    const msEl = document.getElementById('pre-trip-milestone-line');
    const addInput = document.getElementById('packing-add-input') as HTMLInputElement | null;

    let totalItems = 0;
    let totalDone = 0;
    for (const p of activeTrip.phaseChecklists) {
      for (const g of p.groups) {
        for (const it of g.items) {
          totalItems += 1;
          if (isCheckItemDone(it.checkType, it.id)) totalDone += 1;
        }
      }
      const custom = progress.customPacking.filter((c) => (c.phase || 'pre') === p.id);
      totalItems += custom.length;
      totalDone += custom.filter((c) => progress!.checkedPacking[c.id]).length;
    }

    if (badgeEl) badgeEl.textContent = `${totalDone}/${totalItems}`;
    if (fillEl) fillEl.style.width = `${totalItems ? Math.round((totalDone / totalItems) * 100) : 0}%`;

    if (tabsEl) {
      tabsEl.innerHTML = activeTrip.phaseChecklists
        .map((p) => {
          const isAct = p.id === activeChecklistPhase;
          return `<button type="button" role="tab" class="phase-tab-btn${isAct ? ' is-active' : ''}" aria-selected="${isAct ? 'true' : 'false'}" data-app-action="set-checklist-phase" data-phase="${p.id}">${escapeHtml(p.label)}</button>`;
        })
        .join('');
    }

    const phaseObj = activeTrip.phaseChecklists.find((p) => p.id === activeChecklistPhase) || activeTrip.phaseChecklists[0];
    if (subEl && phaseObj) subEl.textContent = phaseObj.subtitle;
    if (addInput && phaseObj) addInput.placeholder = `Add an item to ${phaseObj.label}…`;

    if (msEl) {
      const todayIso = new Date().toISOString().slice(0, 10);
      const nextMs = activeTrip.milestones.find((m) => m.date >= todayIso);
      msEl.textContent = nextMs ? `Next milestone: ${formatShortDate(nextMs.date)} — ${nextMs.label}` : '';
      msEl.classList.toggle('is-hidden', !nextMs);
    }

    if (!bodyEl || !phaseObj) return;
    const customItems = progress.customPacking.filter((c) => (c.phase || 'pre') === phaseObj.id);
    let html = phaseObj.groups
      .map(
        (g) =>
          '<div class="checklist-group">' +
            `<div class="checklist-group-label">${escapeHtml(g.label)}</div>` +
            g.items
              .map((it) => {
                const done = isCheckItemDone(it.checkType, it.id);
                return (
                  `<label class="check-row${done ? ' is-done' : ''}">` +
                    `<input type="checkbox"${done ? ' checked' : ''} data-check-type="${it.checkType}" data-check-id="${escapeHtml(it.id)}" />` +
                    `<span>${escapeHtml(it.text)}</span>` +
                  '</label>'
                );
              })
              .join('') +
          '</div>'
      )
      .join('');

    if (customItems.length) {
      html +=
        '<div class="checklist-group">' +
          '<div class="checklist-group-label">Added by your group</div>' +
          customItems
            .map((it) => {
              const done = Boolean(progress!.checkedPacking[it.id]);
              return (
                `<div class="check-row-wrap">` +
                  `<label class="check-row${done ? ' is-done' : ''}">` +
                    `<input type="checkbox"${done ? ' checked' : ''} data-check-type="packing" data-check-id="${escapeHtml(it.id)}" />` +
                    `<span>${escapeHtml(it.text)}</span>` +
                  '</label>' +
                  `<button type="button" class="btn btn-sm" data-app-action="remove-custom-pack" data-id="${escapeHtml(it.id)}" aria-label="Remove item">×</button>` +
                '</div>'
              );
            })
            .join('') +
        '</div>';
    }
    bodyEl.innerHTML = html || '<p class="map-list-empty">No items in this phase yet.</p>';
  }

  function updateBudgetSyncPill(status: CloudSyncStatus | null = latestCloudStatus): void {
    const pill = document.getElementById('budget-sync-pill');
    if (!pill) return;
    if (!activeTrip || !status?.signedIn || !status.tripCode || !isCloudBoundToActiveTrip()) {
      pill.classList.add('is-hidden');
      pill.textContent = '';
      return;
    }
    const isOfflineNow = typeof navigator !== 'undefined' && navigator.onLine === false;
    const queued = status.pendingSyncCount || 0;
    const hasErr = status.syncState === 'error' && queued > 0;
    pill.classList.remove('is-hidden', 'is-synced', 'is-offline', 'is-error');
    if (hasErr) {
      pill.classList.add('is-error');
      pill.textContent = 'Sync error';
    } else if (isOfflineNow || queued > 0) {
      pill.classList.add('is-offline');
      pill.textContent = queued > 0 ? `${isOfflineNow ? 'Offline' : 'Syncing'} · ${queued} queued` : 'Offline';
    } else {
      pill.classList.add('is-synced');
      pill.textContent = 'Live synced';
    }
  }

  function refreshShareExportModalState(): void {
    const hasTrip = Boolean(activeTrip);
    const hasExpenses = Object.keys(expensesMap).length > 0;
    const hasOps = Boolean(latestCloudStatus?.outboxOps?.length && latestCloudStatus?.tripCode);
    const setDisabled = (id: string, disabled: boolean) => {
      const btn = document.getElementById(id) as HTMLButtonElement | null;
      if (btn) btn.disabled = disabled;
    };
    setDisabled('btn-share-trip-summary', !hasTrip);
    setDisabled('btn-share-balances', !hasTrip);
    setDisabled('btn-share-calendar', !hasTrip);
    setDisabled('btn-share-print', !hasTrip);
    setDisabled('btn-share-csv', !hasTrip || !hasExpenses);
    setDisabled('btn-export-offline-updates', !hasOps);
    setDisabled('btn-export-json-backup', !hasTrip);
    setDisabled('btn-clone-trip-template', !hasTrip);
    setDisabled('btn-export-vault-enc', !hasTrip);
    const subtitle = document.getElementById('share-export-subtitle');
    if (subtitle) {
      subtitle.textContent = activeTrip
        ? `${activeTrip.title} · Share summaries, export files, and manage backups.`
        : 'One place to share summaries, export files, and manage backups.';
    }
  }

  /* ---------- Tab 3: Budget & Who Paid What ---------- */
  function renderBudgetTab(): void {
    if (!activeTrip || !progress) return;
    updateBudgetSyncPill();
    document.querySelectorAll('[data-app-action="filter-expenses"]').forEach((el) => {
      const f = el.getAttribute('data-expense-filter') || 'all';
      el.classList.toggle('is-active', f === expenseListFilter);
    });
    const expenses = Object.values(expensesMap);
    const actualTotal = expenses.reduce((sum, e) => sum + (e.amount || 0), 0);
    const estTotal = getTotalEstimated();
    const cap = progress.budgetCap || activeTrip.defaultBudgetCap;
    const pct = cap > 0 ? Math.min(100, Math.round((actualTotal / cap) * 100)) : 0;
    const cashSpent = expenses
      .filter((e) => activeTrip!.paymentBuckets.find((b) => b.id === e.paymentMode)?.isCash)
      .reduce((sum, e) => sum + (e.amount || 0), 0);
    const buffer = Math.max(0, Number(progress.cashBuffer) || 0);

    const kpiAct = document.getElementById('kpi-actual');
    const heroCap = document.getElementById('hero-cap-display');
    const kpiPerPerson = document.getElementById('kpi-per-person');
    const kpiBar = document.getElementById('kpi-bar-fill');
    const kpiEst = document.getElementById('kpi-estimated');
    const kpiBuf = document.getElementById('kpi-buffer');
    const kpiCash = document.getElementById('cash-atm-recommend');
    const capInput = document.getElementById('budget-cap-input') as HTMLInputElement | null;
    const bufInput = document.getElementById('island-cash-buffer') as HTMLInputElement | null;

    if (kpiAct) kpiAct.textContent = formatINR(actualTotal);
    if (heroCap) heroCap.textContent = formatINR(cap);
    if (kpiPerPerson) {
      const activeCount = activeTrip.travelers.filter((t) => !t.isFormer).length || activeTrip.travelers.length;
      if (activeCount > 1 && actualTotal > 0) {
        kpiPerPerson.textContent = `≈ ${formatINR(Math.round(actualTotal / activeCount))} / person`;
        kpiPerPerson.classList.remove('is-hidden');
      } else {
        kpiPerPerson.classList.add('is-hidden');
        kpiPerPerson.textContent = '';
      }
    }
    if (kpiBar) {
      kpiBar.style.width = `${pct}%`;
      kpiBar.classList.toggle('is-over', actualTotal > cap);
    }

    const catStripWrap = document.getElementById('budget-category-strip-wrap');
    const catStrip = document.getElementById('budget-category-strip');
    const catLegend = document.getElementById('budget-category-strip-legend');
    if (catStripWrap && catStrip && catLegend) {
      const nonZero = activeTrip.spendCategories
        .map((c) => {
          const spent = expenses.filter((e) => e.category === c.id).reduce((s, e) => s + (e.amount || 0), 0);
          return { ...c, spent, share: actualTotal > 0 ? (spent / actualTotal) * 100 : 0 };
        })
        .filter((c) => c.spent > 0)
        .sort((a, b) => b.spent - a.spent);
      if (nonZero.length && actualTotal > 0) {
        catStripWrap.classList.remove('is-hidden');
        catStrip.innerHTML = nonZero
          .map(
            (c) =>
              `<span class="budget-cat-seg ${c.barClass || 'is-teal'}" style="width:${c.share.toFixed(1)}%" title="${escapeHtml(c.label)}: ${escapeHtml(formatINR(c.spent))} (${Math.round(c.share)}%)"></span>`
          )
          .join('');
        catLegend.innerHTML = nonZero
          .slice(0, 4)
          .map(
            (c) =>
              `<span class="budget-cat-legend-item"><span class="budget-cat-dot ${c.barClass || 'is-teal'}" aria-hidden="true"></span>${escapeHtml(c.label)} <span class="tabular">${Math.round(c.share)}%</span></span>`
          )
          .join('');
      } else {
        catStripWrap.classList.add('is-hidden');
        catStrip.innerHTML = '';
        catLegend.innerHTML = '';
      }
    }

    if (kpiEst) kpiEst.textContent = formatINR(estTotal);
    if (kpiBuf) kpiBuf.textContent = formatINR(cap - actualTotal);
    if (kpiCash) kpiCash.textContent = formatINR(cashSpent + buffer);
    if (capInput && document.activeElement !== capInput) capInput.value = String(cap);
    if (bufInput && document.activeElement !== bufInput) bufInput.value = String(buffer);

    // Quick payer pills in inline expense bar
    const quickPayerRow = document.getElementById('quick-payer-hint');
    if (quickPayerRow) {
      const defPayer = activeTrip.travelers.find((t) => t.id === getDefaultPayerId());
      quickPayerRow.textContent = `Defaults to paid by ${defPayer?.name || 'you'}, split equally`;
    }

    // Balances & Who Paid What
    balancesView.renderBalancesCard();
    balancesView.renderExpensesFeed();

    // Daily pacing chart
    const chartCard = document.getElementById('daily-spend-chart-card');
    const chartBox = document.getElementById('daily-spend-chart-container');
    if (chartCard && chartBox) {
      if (expenses.length) {
        chartCard.classList.remove('is-hidden');
        const bars = activeTrip.days.map((d) => ({
          day: d.day,
          label: `D${d.day}`,
          region: d.region,
          estimated: getStopsForDay(d.day).reduce((s, st) => s + (st.est || 0), 0),
          actual: expenses.filter((e) => e.day === d.day).reduce((s, e) => s + (e.amount || 0), 0),
        }));
        chartBox.innerHTML = renderDailySpendChartSvg(bars, { activeDay: progress.activeDay });
      } else {
        chartCard.classList.add('is-hidden');
      }
    }

    // Category breakdown
    const catList = document.getElementById('category-breakdown-list');
    if (catList) {
      catList.innerHTML = activeTrip.spendCategories
        .map((c) => {
          const spent = expenses.filter((e) => e.category === c.id).reduce((s, e) => s + (e.amount || 0), 0);
          const sharePct = actualTotal > 0 ? Math.min(100, Math.round((spent / actualTotal) * 100)) : 0;
          return (
            '<div class="cat-row">' +
              '<div class="cat-row-top">' +
                `<span>${escapeHtml(c.label)}</span>` +
                `<span class="tabular"><strong>${escapeHtml(formatINR(spent))}</strong></span>` +
              '</div>' +
              '<div class="cat-bar-track">' +
                `<div class="cat-bar-fill ${c.barClass}" style="width:${sharePct}%"></div>` +
              '</div>' +
            '</div>'
          );
        })
        .join('');
    }

    // Dynamic payment buckets
    const bucketsRoot = document.getElementById('payment-buckets-root');
    if (bucketsRoot) {
      bucketsRoot.innerHTML = activeTrip.paymentBuckets
        .map((b) => {
          const total = expenses.filter((e) => e.paymentMode === b.id).reduce((s, e) => s + (e.amount || 0), 0);
          return (
            `<div class="cash-bucket${b.isCash ? ' cash-bucket--island' : ''}">` +
              `<span class="cash-bucket-label">${escapeHtml(b.label)}</span>` +
              `<span class="cash-bucket-val tabular">${escapeHtml(formatINR(total))}</span>` +
            '</div>'
          );
        })
        .join('');
    }
  }

  /* ---------- Document Vault (Local-Only IndexedDB, Scoped per Trip) ---------- */
  const VAULT_CATEGORY_LABELS: Record<VaultDocument['category'], string> = {
    boarding_pass: 'Ticket / Pass',
    permit: 'Permit / Visa',
    hotel: 'Hotel Voucher',
    id_proof: 'ID Proof',
    other: 'Document',
  };

  async function refreshVaultList(): Promise<void> {
    const listEl = document.getElementById('doc-vault-list');
    const cardEl = document.getElementById('doc-vault-card');
    const countEl = document.getElementById('doc-vault-count');
    if (!listEl || !activeTrip) return;

    try {
      const docs = await listVaultDocuments(activeTrip.id);
      if (countEl) countEl.textContent = docs.length === 1 ? '1 file' : `${docs.length} files`;
      if (cardEl) cardEl.classList.toggle('is-empty', docs.length === 0);
      if (!docs.length) {
        listEl.innerHTML = '';
        renderBookingsTab();
        return;
      }

      listEl.innerHTML = docs
        .map((doc) => {
          const isPdf = doc.mimeType === 'application/pdf';
          const safeUrl = isSafeVaultDataUrl(doc.dataUrl, doc.mimeType);
          const thumb =
            isPdf || !safeUrl
              ? `<span class="vault-pdf-badge">${isPdf ? 'PDF' : 'DOC'}</span>`
              : `<img src="${escapeHtml(doc.dataUrl)}" alt="" class="vault-thumb" loading="lazy" />`;
          return (
            '<div class="vault-doc-row">' +
              `<button type="button" class="vault-doc-main" data-app-action="vault-view" data-doc-id="${escapeHtml(doc.id)}">` +
                thumb +
                '<span class="vault-doc-copy">' +
                  `<span class="vault-doc-name">${escapeHtml(doc.name)}</span>` +
                  `<span class="vault-doc-meta">${escapeHtml(VAULT_CATEGORY_LABELS[doc.category] || 'Document')} · ${escapeHtml(formatFileSize(doc.sizeBytes))}</span>` +
                '</span>' +
              '</button>' +
              `<button type="button" class="btn btn-sm" data-app-action="vault-extract" data-doc-id="${escapeHtml(doc.id)}">Extract</button>` +
              `<button type="button" class="btn btn-sm" data-app-action="vault-delete" data-doc-id="${escapeHtml(doc.id)}" aria-label="Remove">×</button>` +
            '</div>'
          );
        })
        .join('');
    } catch {
      if (cardEl) cardEl.classList.add('is-empty');
    }
  }

  async function extractWalletFromDoc(docObj: { name: string; mimeType: string; dataUrl: string }): Promise<void> {
    if (!activeTrip || navigator.onLine === false) return;
    const statusEl = document.getElementById('ai-wallet-scan-status');
    const reviewEl = document.getElementById('ai-wallet-scan-review');
    if (statusEl) statusEl.textContent = 'Reading booking details…';

    try {
      const m = docObj.dataUrl.match(/^data:([^;]+);base64,(.+)$/);
      if (!m) return;
      const masterChecks = activeTrip.phaseChecklists
        .find((p) => p.id === 'pre')
        ?.groups.find((g) => g.id === 'pre_bookings')
        ?.items.map((i) => ({ id: i.id, text: i.text })) || [];

      const idToken = cloudSync ? await cloudSync.getIdToken() : '';
      if (!idToken) {
        if (statusEl) statusEl.textContent = 'Sign in with Google to auto-scan tickets — saved offline.';
        return;
      }

      const res = await fetch('./api/ai', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          mode: 'wallet_scan',
          tripSummary: activeTrip.title,
          document: { mimeType: m[1].toLowerCase(), data: m[2] },
          walletFields: [...activeTrip.walletFields, ...activeTrip.emergencyFields].map((f) => ({ key: f.key, label: f.label })),
          masterChecks,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { scan?: typeof pendingWalletScan; error?: string };
      if (!res.ok || !json.scan) {
        if (statusEl) statusEl.textContent = json.error || 'Saved offline — enter details manually below.';
        return;
      }
      pendingWalletScan = json.scan;
      if (statusEl) statusEl.textContent = '';
      if (reviewEl && json.scan.fields.length) {
        document.getElementById('ai-wallet-review-title')!.textContent = json.scan.documentType || 'Detected Details';
        document.getElementById('ai-wallet-review-summary')!.textContent = json.scan.summary || '';
        document.getElementById('ai-wallet-review-list')!.innerHTML = json.scan.fields
          .map(
            (f) =>
              `<div class="ai-wallet-review-item"><strong>${escapeHtml(f.value)}</strong><span>${escapeHtml(f.note || f.key)}</span></div>`
          )
          .join('');
        reviewEl.classList.add('is-visible');
      } else {
        if (statusEl) statusEl.textContent = json.scan.summary || 'Saved offline on this device.';
      }
    } catch {
      if (statusEl) statusEl.textContent = 'Saved offline on this device.';
    }
  }

  function closeVaultViewer(): void {
    const bodyEl = document.getElementById('vault-viewer-body');
    if (bodyEl) bodyEl.innerHTML = '';
    if (activePdfBlobUrl) {
      URL.revokeObjectURL(activePdfBlobUrl);
      activePdfBlobUrl = null;
    }
    closeManagedModal(document.getElementById('vault-viewer-modal'));
  }

  async function openVaultViewer(docId: string): Promise<void> {
    const modal = document.getElementById('vault-viewer-modal');
    const titleEl = document.getElementById('vault-viewer-title');
    const bodyEl = document.getElementById('vault-viewer-body');
    const dlLink = document.getElementById('vault-viewer-download') as HTMLAnchorElement | null;
    if (!modal || !bodyEl) return;

    const docObj = await getVaultDocument(docId);
    if (!docObj || !isSafeVaultDataUrl(docObj.dataUrl, docObj.mimeType)) {
      showToast('File unavailable.');
      return;
    }
    if (activePdfBlobUrl) {
      URL.revokeObjectURL(activePdfBlobUrl);
      activePdfBlobUrl = null;
    }
    if (titleEl) titleEl.textContent = docObj.name;
    if (docObj.mimeType === 'application/pdf') {
      const blob = dataUrlToBlob(docObj.dataUrl, docObj.mimeType);
      const url = blob ? URL.createObjectURL(blob) : docObj.dataUrl;
      if (url.startsWith('blob:')) activePdfBlobUrl = url;
      if (dlLink) {
        dlLink.href = url;
        dlLink.download = docObj.name;
      }
      bodyEl.innerHTML = `<iframe src="${escapeHtml(url)}" class="vault-viewer-frame" title="${escapeHtml(docObj.name)}"></iframe>`;
    } else {
      if (dlLink) {
        dlLink.href = docObj.dataUrl;
        dlLink.download = docObj.name;
      }
      bodyEl.innerHTML = `<img src="${escapeHtml(docObj.dataUrl)}" alt="${escapeHtml(docObj.name)}" class="vault-viewer-img" />`;
    }
    openManagedModal(modal);
  }

  /* ---------- Calendar Export (.ics) ---------- */
  function buildCalendarSpecs(): CalendarEventSpec[] {
    if (!activeTrip) return [];
    const events: CalendarEventSpec[] = [];
    for (const b of activeTrip.bookings) {
      if (!isValidIsoDate(b.date)) continue;
      const [y, m, d] = b.date.split('-').map(Number);
      const [sh, sm] = (b.startTime || '09:00').split(':').map(Number);
      const [eh, em] = (b.endTime || '11:00').split(':').map(Number);
      events.push({
        id: b.id,
        group: b.type === 'stay' ? 'stays' : 'bookings',
        summary: b.from && b.to ? `${buildBookingIconLabel(b.type)}: ${b.from} → ${b.to}` : b.label,
        location: b.address || b.destination || b.to || '',
        description: [b.pnr ? `Ref: ${b.pnr}` : '', b.baggageNote || '', b.notes || ''].filter(Boolean).join('\n'),
        start: [y, m, d, sh || 9, sm || 0],
        end: [y, m, d, eh || Math.min(23, (sh || 9) + 2), em || 0],
        alarms: ['-PT2H'],
      });
    }
    for (const ms of activeTrip.milestones) {
      if (!isValidIsoDate(ms.date)) continue;
      const [y, m, d] = ms.date.split('-').map(Number);
      events.push({
        id: ms.id,
        group: 'deadlines',
        summary: ms.label,
        start: [y, m, d, 9, 0],
        end: [y, m, d, 10, 0],
        alarms: ['-P1D'],
      });
    }
    return events;
  }

  /* ---------- CSV & Share Exports ---------- */
  function exportCsv(): void {
    if (!activeTrip) return;
    const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows: string[] = [
      ['Title', 'Day', 'Category', 'Payment Method', 'Amount (INR)', 'Split Details', 'Note'].map(esc).join(','),
    ];
    for (const ex of Object.values(expensesMap)) {
      rows.push(
        [
          ex.title,
          ex.day === 0 ? 'Pre-Trip' : `Day ${ex.day}`,
          ex.category,
          ex.paymentMode,
          ex.amount,
          describeExpenseSplit(ex, activeTrip.travelers),
          ex.note || '',
        ]
          .map(esc)
          .join(',')
      );
    }
    const balances = computeTravelerBalances(Object.values(expensesMap), Object.values(settlementsMap), activeTrip.travelers);
    const settlements = computeSimplifiedSettlements(balances);
    rows.push('');
    rows.push(['Traveler', 'Paid', 'Share', 'Net Balance'].map(esc).join(','));
    for (const b of balances) {
      rows.push([b.name, b.totalPaid, b.totalShare, b.netBalance].map(esc).join(','));
    }
    if (settlements.length) {
      rows.push('');
      rows.push(['From', 'To', 'Amount (INR)'].map(esc).join(','));
      for (const st of settlements) {
        rows.push([st.fromName, st.toName, st.amount].map(esc).join(','));
      }
    }
    downloadFile(rows.join('\n'), `${activeTrip.id}-expenses.csv`, 'text/csv;charset=utf-8');
    showToast('Exported CSV with splits & settlements.');
  }

  /* ---------- Cloud Collaboration & Group Modal ---------- */
  async function ensureCloudSync(): Promise<GroupCloudSync | null> {
    if (cloudSync) return cloudSync;
    if (cloudLoadPromise) return cloudLoadPromise;
    cloudLoadFailed = false;
    cloudLoadErrorMsg = '';
    cloudLoadPromise = import('./firebaseCloud.ts')
      .then(({ GroupCloudSync: SyncClass }) => {
        cloudSync = new SyncClass({
          getLocalPlan: () => activeTrip,
          getLocalProgress: () => (progress ? (progress as unknown as Record<string, unknown>) : null),
          getLocalExpenses: () => expensesMap,
          getLocalSettlements: () => settlementsMap,
          applyRemotePlan: (plan, code) => {
            const uid = latestCloudStatus?.signedIn && latestCloudStatus?.isGoogleVerified ? latestCloudStatus.uid : '';
            if (!uid) return;
            const shouldAutoOpen = pendingAutoOpenTripOnLoad;
            pendingAutoOpenTripOnLoad = false;
            activeTrip = plan;
            unlockedForUid = uid;
            saveTripPlan(storage, plan, code, uid);
            setActiveTripId(storage, plan.id);
            progress = loadTripProgress(storage, plan);
            if (shouldAutoOpen) {
              groupPanelOpenWithoutTrip = false;
              progress.activeTab = 'itinerary';
              saveTripProgress(storage, plan.id, progress);
            }
            hubIndex = loadHubIndex(storage);
            renderAll();
            if (shouldAutoOpen) {
              showToast(`Opened ${plan.title}.`);
            }
            void fetchAllLegWeather();
          },
          applyRemoteProgress: (remoteProg) => {
            if (!activeTrip || !progress) return;
            progress = { ...progress, ...remoteProg, version: 3 } as TripProgress;
            saveTripProgress(storage, activeTrip.id, progress);
            renderItinerary();
            renderBookingsTab();
            renderBudgetTab();
          },
          applyRemoteExpenses: (remoteExp) => {
            if (!activeTrip) return;
            expensesMap = remoteExp;
            saveTripExpenses(storage, activeTrip.id, expensesMap);
            renderBudgetTab();
            renderItinerary();
          },
          applyRemoteSettlements: (remoteSt) => {
            if (!activeTrip) return;
            settlementsMap = remoteSt;
            saveTripSettlements(storage, activeTrip.id, settlementsMap);
            balancesView.renderBalancesCard();
          },
          applyRemoteTravelers: (travelers) => {
            if (!activeTrip) return;
            activeTrip.travelers = travelers;
            saveTripPlan(storage, activeTrip);
            renderGroupUI();
            renderBudgetTab();
          },
          onNotice: (msg) => {
            showToast(msg, { duration: 4800 });
          },
          onTripDeletedRemotely: (tripCode) => {
            void removeLocalTripByCloudCode(tripCode);
          },
          onStatus: (status) => {
            const prevUid = latestCloudStatus?.uid || '';
            const prevTripIdsKey = (latestCloudStatus?.tripIds || []).join(',');
            const prevPaused = Boolean(latestCloudStatus?.deviceSessionPaused);
            latestCloudStatus = status;
            if (returningFromRedirect && status.authResolved) {
              returningFromRedirect = false;
              cloudSignInBusy = false;
              if (status.signedIn) {
                showToast('Signed in with Google.');
              }
            }
            if (!status.signedIn || !status.isGoogleVerified) {
              if (status.authResolved && (activeTrip || unlockedForUid || cloudTripSummaries.length)) {
                lockLocalStateForSignOut();
              } else {
                cloudTripSummaries = [];
                cloudTripSummariesUid = '';
                pendingRemoveMemberUid = '';
                pendingTransferOwnerUid = '';
              }
            } else {
              if (prevUid && prevUid !== status.uid) {
                lockLocalStateForSignOut();
              }
              if (unlockedForUid !== status.uid || (!activeTrip && getVisibleTrips().length)) {
                unlockActiveTripForUser(status.uid);
              }
              if (
                status.uid !== prevUid ||
                status.tripIds.join(',') !== prevTripIdsKey ||
                (prevPaused && !status.deviceSessionPaused)
              ) {
                void refreshCloudTripSummaries();
              }
            }
            wizard.handleAuthStatus(
              status.signedIn
                ? {
                    uid: status.uid,
                    displayName: status.displayName,
                    email: status.email,
                    photoURL: status.photoURL,
                    isGoogleVerified: status.isGoogleVerified,
                  }
                : null,
              status.authError,
              status.syncState,
              status.message
            );
            renderHeader();
            renderGroupUI();
            if (activeTrip) balancesView.renderExpensesFeed();
            renderTripSwitcher();
            void refreshQrDisplay();
          },
        });
        return cloudSync;
      })
      .catch((err: unknown) => {
        cloudLoadPromise = null;
        cloudLoadFailed = true;
        returningFromRedirect = false;
        cloudSignInBusy = false;
        cloudLoadErrorMsg =
          navigator.onLine === false
            ? 'You are offline — reconnect to sign in with Google or sync live.'
            : 'Could not load Google Sign-In. Check your internet connection or ad blocker and try again.';
        recordClientError(
          'cloud_load_error',
          err instanceof Error ? err.message : cloudLoadErrorMsg,
          { code: 'sdk_load_failed', source: 'firebaseCloud' }
        );
        wizard.handleAuthStatus(
          null,
          { code: 'auth/sdk-load-failed', message: cloudLoadErrorMsg, canRetryWithRedirect: false },
          'error',
          cloudLoadErrorMsg
        );
        renderHeader();
        renderGroupUI();
        showToast(cloudLoadErrorMsg);
        return null;
      });
    return cloudLoadPromise;
  }

  function renderGroupUI(): void {
    const status = latestCloudStatus;
    const headerLabel = document.getElementById('cloud-sync-btn-label');
    const signedOutPane = document.getElementById('cloud-signed-out-pane');
    const signedInPane = document.getElementById('cloud-signed-in-pane');
    const signedOutStatus = document.getElementById('cloud-signed-out-status');
    const pendingInviteBanner = document.getElementById('cloud-pending-invite-banner');
    const signInBtn = document.getElementById('btn-cloud-sign-in') as HTMLButtonElement | null;
    const redirectBtn = document.getElementById('btn-cloud-sign-in-redirect') as HTMLButtonElement | null;
    const userLabel = document.getElementById('cloud-user-label');
    const statusText = document.getElementById('cloud-status-text');
    const codeDisplay = document.getElementById('cloud-trip-code-display');
    const codeWrap = document.getElementById('cloud-code-box');
    const publishBtn = document.getElementById('btn-cloud-publish') as HTMLButtonElement | null;
    const membersRoot = document.getElementById('cloud-members-list');
    const travelersSection = document.getElementById('cloud-travelers-section');
    const travelersRoot = document.getElementById('cloud-travelers-root');
    if (travelersSection) travelersSection.classList.toggle('is-hidden', !activeTrip);
    const tripDetailsDisclosure = document.getElementById('trip-details-disclosure') as HTMLDetailsElement | null;
    if (tripDetailsDisclosure && activeTrip?.travelers.some((t) => t.isFormer)) {
      tripDetailsDisclosure.open = true;
    }
    const leaveBtn = document.getElementById('btn-cloud-leave-space');
    const spaceActionsWrap = document.getElementById('cloud-space-actions');
    const spaceMetaEl = document.getElementById('cloud-space-meta');
    const joinCard = document.getElementById('cloud-join-card');
    const invitesSection = document.getElementById('cloud-invites-section');
    const invitesList = document.getElementById('cloud-invites-list');

    const nowMs = Date.now();
    const activePendingCount = (status?.invites || []).filter(
      (i) => i.status === 'pending' && i.expiresAtMs > nowMs
    ).length;
    const incomingPendingCount = (status?.incomingInvites || []).filter(
      (i) => i.status === 'pending' && i.expiresAtMs > nowMs
    ).length;

    const pendingConflictCount = status?.signedIn ? status.pendingChangeRequestCount || 0 : 0;
    const pendingSyncCount = status?.signedIn ? status.pendingSyncCount || 0 : 0;
    const isOfflineNow = typeof navigator !== 'undefined' && navigator.onLine === false;

    const devicePaused = Boolean(status?.signedIn && status?.deviceSessionPaused);
    const devicePausedBanner = document.getElementById('global-device-paused-banner');
    const devicePausedText = document.getElementById('global-device-paused-text');
    if (devicePausedBanner && devicePausedText) {
      if (devicePaused) {
        devicePausedText.textContent = `Syncing is paused on this device — your account is active on ${status?.pausedByDeviceLabel || 'another device'}.`;
        devicePausedBanner.classList.remove('is-hidden');
      } else {
        devicePausedBanner.classList.add('is-hidden');
      }
    }

    if (headerLabel) {
      if (devicePaused) {
        headerLabel.textContent = 'Paused';
      } else if (status?.signedIn && status.isOwner && pendingConflictCount > 0) {
        headerLabel.textContent = `Review (${pendingConflictCount})`;
      } else if (isOfflineNow && pendingSyncCount > 0) {
        headerLabel.textContent = `Offline (${pendingSyncCount})`;
      } else if (incomingPendingCount > 0 && !status?.tripCode) {
        headerLabel.textContent = `Invites (${incomingPendingCount})`;
      } else if (status?.signedIn && status.tripCode) {
        headerLabel.textContent =
          pendingSyncCount > 0
            ? `Queued (${pendingSyncCount})`
            : activePendingCount > 0 && status.memberCount <= 1 && !incomingPendingCount
              ? `Pending (${activePendingCount})`
              : `Live (${status.memberCount})`;
      } else if (status?.signedIn) {
        headerLabel.textContent = 'Signed in';
      } else {
        headerLabel.textContent = 'Group';
      }
    }
    const syncDot = document.getElementById('header-sync-dot');
    if (syncDot) {
      syncDot.classList.remove('is-live', 'is-warn', 'is-idle');
      if (
        devicePaused ||
        (status?.signedIn && status.isOwner && pendingConflictCount > 0) ||
        (status?.syncState === 'error' && pendingSyncCount > 0) ||
        (isOfflineNow && pendingSyncCount > 0) ||
        pendingSyncCount > 0
      ) {
        syncDot.classList.add('is-warn');
      } else if (status?.signedIn && status.tripCode) {
        syncDot.classList.add('is-live');
      } else {
        syncDot.classList.add('is-idle');
      }
    }

    const totalGroupBadge =
      (status?.isOwner ? pendingConflictCount : 0) + incomingPendingCount + pendingSyncCount;
    const updateBadge = (id: string, count: number, isOfflineTone = false) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.textContent = count > 99 ? '99+' : String(count);
      el.classList.toggle('is-hidden', count <= 0);
      el.classList.toggle('is-offline', isOfflineTone && count > 0);
    };
    updateBadge('tab-badge-group', totalGroupBadge, !(status?.isOwner && pendingConflictCount > 0) && pendingSyncCount > 0);
    updateBadge('mobile-tab-badge-group', totalGroupBadge, !(status?.isOwner && pendingConflictCount > 0) && pendingSyncCount > 0);
    updateBadge('group-badge-conflicts', pendingConflictCount);
    updateBadge('group-badge-offline', pendingSyncCount, true);

    const offlineBar = document.getElementById('offline-status-bar');
    if (offlineBar) {
      const hasSyncErr = status?.syncState === 'error' && pendingSyncCount > 0;
      offlineBar.classList.toggle('is-visible', !devicePaused && (isOfflineNow || pendingSyncCount > 0));
      offlineBar.innerHTML =
        hasSyncErr
          ? `<div><span class="status-notice-lead">Sync Error</span>${pendingSyncCount} change${pendingSyncCount === 1 ? '' : 's'} could not sync. ${escapeHtml(status?.message || 'Check Group → Offline.')}</div>`
          : pendingSyncCount > 0
            ? `<div><span class="status-notice-lead">${isOfflineNow ? 'Offline' : 'Syncing'}</span>${pendingSyncCount} queued change${pendingSyncCount === 1 ? '' : 's'} saved locally${isOfflineNow ? ' — will auto-sync when online or export in Group → Offline.' : ' — merging automatically.'}</div>`
            : '<div><span class="status-notice-lead">Offline</span>Your trips, saved tickets, and budgets work without signal.</div>';
    }
    updateBudgetSyncPill(status);
    if (signedOutPane) signedOutPane.classList.toggle('is-hidden', Boolean(status?.signedIn));
    if (signedInPane) signedInPane.classList.toggle('is-hidden', !status?.signedIn);
    if (joinCard) joinCard.classList.toggle('is-hidden', !status?.signedIn);

    const incomingSection = document.getElementById('cloud-incoming-invites-section');
    const incomingList = document.getElementById('cloud-incoming-invites-list');
    if (incomingSection && incomingList) {
      const inboxHtml = status?.signedIn ? renderIncomingInboxHtml(status.incomingInvites || []) : '';
      incomingList.innerHTML = inboxHtml;
      incomingSection.classList.toggle('is-hidden', !inboxHtml);
    }

    if (pendingInviteBanner) {
      if (!status?.signedIn && status?.hasPendingInviteLink) {
        pendingInviteBanner.textContent = `You have a pending Google email invite${status.pendingInviteCode ? ` for ${status.pendingInviteCode}` : ''}. Sign in with Google below to accept it automatically.`;
        pendingInviteBanner.classList.remove('is-hidden');
      } else {
        pendingInviteBanner.textContent = '';
        pendingInviteBanner.classList.add('is-hidden');
      }
    }

    if (signInBtn) {
      signInBtn.disabled = cloudSignInBusy;
      signInBtn.textContent = returningFromRedirect
        ? 'Completing Google Sign-In…'
        : cloudSignInBusy
          ? 'Opening Google Sign-In…'
          : 'Sign in with Google';
    }

    const sameOriginAuthEnabled = import.meta.env.VITE_SAME_ORIGIN_AUTH === 'true';
    const showRedirect = Boolean(
      sameOriginAuthEnabled && !status?.signedIn && !cloudSignInBusy && status?.authError?.canRetryWithRedirect
    );
    if (redirectBtn) {
      redirectBtn.classList.toggle('is-hidden', !showRedirect);
    }
    const welcomeRedirectBtn = document.getElementById('btn-welcome-sign-in-redirect');
    if (welcomeRedirectBtn) {
      welcomeRedirectBtn.classList.toggle('is-hidden', !showRedirect);
    }

    let authStatusMsg = '';
    let authStatusIsErr = false;
    if (cloudLoadFailed && cloudLoadErrorMsg) {
      authStatusMsg = cloudLoadErrorMsg;
      authStatusIsErr = true;
    } else if (status && !status.signedIn && (status.syncState === 'error' || status.syncState === 'connecting' || status.authError)) {
      authStatusMsg = status.message || status.authError?.message || '';
      authStatusIsErr = status.syncState === 'error';
    }
    if (signedOutStatus) {
      signedOutStatus.textContent = authStatusMsg;
      signedOutStatus.classList.toggle('is-hidden', !authStatusMsg);
      signedOutStatus.classList.toggle('is-error', authStatusIsErr);
    }
    const welcomeAuthStatus = document.getElementById('welcome-auth-status');
    if (welcomeAuthStatus) {
      welcomeAuthStatus.textContent = authStatusMsg;
      welcomeAuthStatus.classList.toggle('is-hidden', !authStatusMsg);
      welcomeAuthStatus.classList.toggle('is-error', authStatusIsErr);
    }

    if (userLabel) {
      if (status?.displayName) {
        userLabel.innerHTML =
          `<span class="cloud-user-name">${escapeHtml(status.displayName)}</span>` +
          (status.email ? `<span class="cloud-user-email">${escapeHtml(status.email)}</span>` : '');
      } else {
        userLabel.textContent = status?.email || 'Signed in';
      }
    }
    if (statusText && status) {
      statusText.textContent = status.message;
      statusText.classList.toggle('is-error', status.syncState === 'error');
    }
    if (codeDisplay) codeDisplay.textContent = status?.tripCode || '—';
    if (codeWrap) codeWrap.classList.toggle('is-hidden', !status?.tripCode);
    if (publishBtn) {
      publishBtn.classList.toggle('is-hidden', Boolean(!activeTrip || status?.tripCode));
      publishBtn.disabled = navigator.onLine === false || status?.syncState === 'connecting' || status?.syncState === 'saving';
    }
    if (spaceActionsWrap) spaceActionsWrap.classList.toggle('is-hidden', !status?.tripCode);
    if (spaceMetaEl) {
      spaceMetaEl.textContent = status?.isOwner
        ? (status.memberCount || 0) <= 1
          ? 'Only you are in this space'
          : 'Shared trip sync'
        : 'Shared trip membership';
    }
    if (leaveBtn) {
      leaveBtn.classList.toggle('is-hidden', !status?.tripCode);
      leaveBtn.textContent = status?.isOwner
        ? (status.memberCount || 0) <= 1
          ? 'Delete Space'
          : 'Disconnect Device'
        : 'Leave';
    }

    const activeTripCtx = document.getElementById('group-active-trip-context');
    if (activeTripCtx) {
      if (activeTrip) {
        const bound = isCloudBoundToActiveTrip();
        activeTripCtx.textContent =
          bound && status?.tripCode
            ? `${activeTrip.title} · Live sync`
            : `${activeTrip.title} · Local only`;
        activeTripCtx.classList.remove('is-hidden');
      } else {
        activeTripCtx.textContent = '';
        activeTripCtx.classList.add('is-hidden');
      }
    }

    const canManageInvites = Boolean(status?.signedIn && status?.tripCode && status?.isOwner);
    if (invitesSection) invitesSection.classList.toggle('is-hidden', !canManageInvites);

    const drafts = getInviteDrafts();
    if (invitesList) {
      if (canManageInvites && status?.invites?.length) {
        const pendingItems = status.invites.filter((inv) => inv.status === 'pending' && (!inv.expiresAtMs || inv.expiresAtMs > nowMs));
        const pastItems = status.invites.filter((inv) => !(inv.status === 'pending' && (!inv.expiresAtMs || inv.expiresAtMs > nowMs)));

        const renderInviteRow = (inv: TripInviteRecord) => {
          const isExpired = inv.status === 'pending' && inv.expiresAtMs > 0 && inv.expiresAtMs <= nowMs;
          const statusTextLabel = isExpired
            ? 'Expired'
            : inv.status === 'accepted'
              ? 'Joined'
              : inv.status === 'declined'
                ? 'Declined'
                : inv.status === 'revoked'
                  ? 'Revoked'
                  : 'Pending';
          const statusCls =
            inv.status === 'accepted' ? 'is-accepted' : inv.status === 'pending' && !isExpired ? 'is-pending' : '';
          const draft = drafts[inv.id];
          const deliveryLabel = draft?.emailSent
            ? ' · Email sent'
            : inv.kind === 'email' && inv.status === 'pending' && !isExpired
              ? ' · In-app inbox'
              : '';
          const emailWarnHtml =
            !draft?.emailSent && draft?.emailReason && inv.status === 'pending' && !isExpired
              ? `<span class="invite-email-warn">${escapeHtml(describeInviteEmailReason(draft.emailReason))}</span>`
              : '';
          const kindLabel = 'Google email';
          const titleText = inv.label ? `${inv.label} · ${inv.displayHint}` : inv.displayHint;
          const expText =
            inv.status === 'pending' && inv.expiresAtMs > 0
              ? isExpired
                ? ' · expired'
                : ` · exp ${new Date(inv.expiresAtMs).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}`
              : '';
          const shareUrl = status?.tripCode
            ? buildEmailInviteUrl(window.location.origin, window.location.pathname, status.tripCode)
            : '';
          const mailtoHref =
            draft?.email && shareUrl && status?.tripCode
              ? buildEmailInviteMailtoUrl(draft.email, activeTrip?.title || 'Trip', shareUrl, status.tripCode)
              : '';
          return (
            '<div class="member-row">' +
              '<div class="invite-meta-col">' +
                `<span class="invite-hint-line">${escapeHtml(titleText)}</span>` +
                `<span class="invite-sub-line"><span class="invite-status-pill ${statusCls}">${statusTextLabel}</span><span>${kindLabel}${escapeHtml(deliveryLabel)}${escapeHtml(expText)}</span></span>` +
                emailWarnHtml +
              '</div>' +
              '<div class="member-row-actions">' +
                (canResendPendingInvite(inv, nowMs) && status?.tripCode
                  ? (draft?.email
                      ? `<button type="button" class="btn btn-sm btn-primary" data-app-action="resend-invite" data-id="${escapeHtml(inv.id)}">Resend</button>`
                      : '') +
                    (mailtoHref
                      ? `<a class="btn btn-sm" href="${escapeHtml(mailtoHref)}">Email</a>`
                      : '') +
                    `<button type="button" class="btn btn-sm" data-app-action="copy-email-invite-link" data-code="${escapeHtml(status.tripCode)}">Link</button>`
                  : '') +
                (canReissueInvite(inv, nowMs) && draft?.email
                  ? `<button type="button" class="btn btn-sm btn-primary" data-app-action="reinvite-email" data-id="${escapeHtml(inv.id)}">Re-invite</button>`
                  : '') +
                (inv.status === 'pending' && !isExpired
                  ? `<button type="button" class="btn btn-sm" data-app-action="revoke-invite" data-id="${escapeHtml(inv.id)}">Revoke</button>`
                  : `<button type="button" class="btn btn-sm" data-app-action="delete-invite" data-id="${escapeHtml(inv.id)}" aria-label="Delete invite">×</button>`) +
              '</div>' +
            '</div>'
          );
        };

        const parts: string[] = [];
        if (pendingItems.length) {
          parts.push(`<p class="cloud-code-label mt-xs">Pending Requests (${pendingItems.length})</p>`);
          parts.push(pendingItems.map(renderInviteRow).join(''));
        }
        if (pastItems.length) {
          parts.push(`<p class="cloud-code-label mt-sm">Past &amp; Responded (${pastItems.length})</p>`);
          parts.push(pastItems.map(renderInviteRow).join(''));
        }
        invitesList.innerHTML = parts.join('');
      } else {
        invitesList.innerHTML = '';
      }
    }

    if (membersRoot && status?.members?.length) {
      membersRoot.innerHTML =
        `<p class="cloud-code-label mt-sm">Active Members (${status.members.length})</p>` +
        status.members
          .map((m) => {
            const isOwnerRow = Boolean(status.isOwner && m.uid === status.uid);
            const isConfirmingRemove = pendingRemoveMemberUid === m.uid;
            const isConfirmingTransfer = pendingTransferOwnerUid === m.uid;
            return (
              '<div class="member-row">' +
                `<div class="member-row-left">${renderAvatar(m.displayName, m.color)}<span>${escapeHtml(m.displayName)}${isOwnerRow ? ' <span class="me-pill">Owner · You</span>' : m.uid === status.uid ? ' <span class="me-pill">You</span>' : ' <span class="me-pill">Verified</span>'}</span></div>` +
                '<div class="member-row-actions">' +
                  (status.isOwner && m.uid !== status.uid
                    ? isConfirmingRemove
                      ? `<button type="button" class="btn btn-sm btn-danger" data-app-action="confirm-remove-member" data-uid="${escapeHtml(m.uid)}">Remove</button>` +
                        `<button type="button" class="btn btn-sm" data-app-action="cancel-remove-member">Cancel</button>`
                      : isConfirmingTransfer
                        ? `<button type="button" class="btn btn-sm btn-primary" data-app-action="confirm-transfer-owner" data-uid="${escapeHtml(m.uid)}">Confirm Transfer</button>` +
                          `<button type="button" class="btn btn-sm" data-app-action="cancel-transfer-owner">Cancel</button>`
                        : `<button type="button" class="btn btn-sm" data-app-action="transfer-owner" data-uid="${escapeHtml(m.uid)}">Make Owner</button>` +
                          `<button type="button" class="btn btn-sm" data-app-action="remove-member" data-uid="${escapeHtml(m.uid)}">Remove</button>`
                    : '') +
                '</div>' +
              '</div>'
            );
          })
          .join('');
    } else if (membersRoot) {
      membersRoot.innerHTML = '';
    }

    if (travelersRoot && activeTrip) {
      const myUid = status?.uid || '';
      travelersRoot.innerHTML = activeTrip.travelers
        .map((t) => {
          const isMe = Boolean(myUid && t.uid === myUid);
          const badge = t.isFormer
            ? ' <span class="guest-pill">Former</span>'
            : isMe
              ? ' <span class="me-pill">You · Verified</span>'
              : t.uid
                ? ' <span class="me-pill">Verified</span>'
                : ' <span class="guest-pill">Legacy</span>';
          return (
            '<div class="member-row">' +
              `<div class="member-row-left">${renderAvatar(t.name, t.color)}<span>${escapeHtml(t.name)}${badge}</span></div>` +
              '<div class="member-row-actions">' +
                (myUid && !isMe && !t.uid && !t.isFormer && status?.tripCode
                  ? `<button type="button" class="btn btn-sm" data-app-action="claim-traveler" data-id="${escapeHtml(t.id)}">This is me</button>`
                  : '') +
                (!t.uid && !t.isFormer && activeTrip!.travelers.length > 1
                  ? `<button type="button" class="btn btn-sm" data-app-action="remove-trip-traveler" data-id="${escapeHtml(t.id)}" aria-label="Remove">×</button>`
                  : '') +
              '</div>' +
            '</div>'
          );
        })
        .join('');
    }

    const groupDatalist = document.getElementById('group-suggested-emails');
    const groupChips = document.getElementById('group-suggested-emails-chips');
    if (groupDatalist || groupChips) {
      const uid = status?.uid || '';
      const myEmail = status?.email ? normalizeInviteEmail(status.email) : null;
      const suggestions = uid
        ? loadSuggestedEmails(storage, uid).filter((em) => em !== myEmail)
        : [];
      if (groupDatalist) {
        groupDatalist.innerHTML = suggestions.map((em) => `<option value="${escapeHtml(em)}"></option>`).join('');
      }
      if (groupChips) {
        if (suggestions.length && canManageInvites) {
          groupChips.innerHTML =
            '<span class="invite-suggestions-label">Suggested</span>' +
            suggestions
              .slice(0, 5)
              .map(
                (em) =>
                  `<button type="button" class="invite-suggestion-chip" data-app-action="use-suggested-invite-email" data-email="${escapeHtml(em)}">+ ${escapeHtml(em)}</button>`
              )
              .join('');
          groupChips.classList.remove('is-hidden');
        } else {
          groupChips.innerHTML = '';
          groupChips.classList.add('is-hidden');
        }
      }
    }

    renderConflictsUI(status);
    renderHistoryUI(status);
    renderOfflineSyncUI(status);
  }

  function renderHistoryUI(status: CloudSyncStatus | null): void {
    const heading = document.getElementById('history-trip-heading');
    const listEl = document.getElementById('cloud-history-list');
    if (!listEl) return;

    document.querySelectorAll('.history-filter-btn').forEach((btn) => {
      const cat = btn.getAttribute('data-category') || 'all';
      btn.classList.toggle('is-active', cat === historyFilter);
    });

    const bound = isCloudBoundToActiveTrip();
    if (heading) {
      heading.textContent =
        activeTrip && bound && status?.tripCode
          ? `History · ${activeTrip.title} (${status.tripCode})`
          : activeTrip
            ? `History · ${activeTrip.title} (Local)`
            : 'Trip History';
    }

    const events: ActivityEvent[] = [];
    if (bound && status?.activityEvents?.length) {
      events.push(...status.activityEvents);
    }

    // Synthesize local expense/settlement entries so older trips and offline actions remain visible
    const seenExpenseKeys = new Set(
      events
        .filter((e) => e.category === 'expenses')
        .map((e) => `${e.action}:${e.summary}`)
    );
    for (const exp of Object.values(expensesMap)) {
      const isEdited = Boolean(exp.updatedByUid && exp.updatedAt > exp.createdAt + 2000);
      const actor = getMemberNameByUid(exp.updatedByUid || exp.createdByUid || '') || 'Member';
      const summary = `${actor} ${isEdited ? 'edited' : 'added'} "${exp.title}" (${formatINR(exp.amount)})`;
      if (seenExpenseKeys.has(`expense_${isEdited ? 'updated' : 'added'}:${summary}`)) continue;
      events.push({
        id: `local_exp_${exp.id}`,
        category: 'expenses',
        action: isEdited ? 'expense_updated' : 'expense_added',
        summary,
        detail: exp.day === 0 ? 'Pre-Trip expense' : `Day ${exp.day} expense`,
        actorUid: exp.updatedByUid || exp.createdByUid || '',
        actorName: actor,
        createdAtMs: exp.updatedAt || exp.createdAt || 0,
      });
    }
    for (const st of Object.values(settlementsMap)) {
      const fromName = activeTrip?.travelers.find((t) => t.id === st.fromTravelerId)?.name || 'Traveler';
      const toName = activeTrip?.travelers.find((t) => t.id === st.toTravelerId)?.name || 'Traveler';
      const actor = getMemberNameByUid(st.updatedByUid || st.createdByUid || '') || 'Member';
      events.push({
        id: `local_st_${st.id}`,
        category: 'expenses',
        action: 'settlement_recorded',
        summary: `${actor} recorded ${fromName} → ${toName} (${formatINR(st.amount)})`,
        detail: 'Settlement',
        actorUid: st.updatedByUid || st.createdByUid || '',
        actorName: actor,
        createdAtMs: st.settledAt || 0,
      });
    }

    events.sort((a, b) => b.createdAtMs - a.createdAtMs);
    const labelLookup = buildTripLabelLookup(activeTrip, progress);
    const filtered = filterActivityEvents(events, historyFilter).slice(0, 100).map((ev) => ({
      ...ev,
      summary: humanizeActivitySummary(ev.summary, labelLookup),
    }));

    if (!filtered.length) {
      listEl.innerHTML =
        `<p class="wizard-muted-note m-0">${
          !status?.signedIn
            ? 'Sign in with Google to view live per-trip history.'
            : historyFilter === 'all'
              ? 'No history recorded for this trip yet. Actions like invites, joins, expense edits, and syncs will appear here.'
              : 'No events match this filter for the current trip.'
        }</p>`;
      return;
    }

    const groups = groupEventsByDate(filtered);
    listEl.innerHTML = groups
      .map((grp) => {
        const rowsHtml = grp.events
          .map((ev) => {
            const when = formatActivityTimeOnly(ev.createdAtMs);
            const catText = categoryLabel(ev.category);
            const initials = actorInitials(ev.actorName);
            return (
              '<div class="history-row">' +
                `<span class="history-actor-avatar" aria-hidden="true">${escapeHtml(initials)}</span>` +
                '<div class="history-row-body">' +
                  '<div class="history-row-head">' +
                    `<span class="history-row-title">${escapeHtml(ev.summary)}</span>` +
                    `<span class="history-cat-pill is-${escapeHtml(ev.category)}">${escapeHtml(catText)}</span>` +
                  '</div>' +
                  `<span class="history-row-meta">${escapeHtml(ev.actorName)}${ev.detail ? ` · ${escapeHtml(ev.detail)}` : ''}${when ? ` · ${escapeHtml(when)}` : ''}</span>` +
                '</div>' +
              '</div>'
            );
          })
          .join('');
        return (
          '<div class="history-date-group">' +
            `<h3 class="history-date-heading">${escapeHtml(grp.label)}</h3>` +
            rowsHtml +
          '</div>'
        );
      })
      .join('');
  }

  function formatRecordDiffSummary(jsonStr: string): string {
    const rec = safeParseJsonRecord(jsonStr);
    if (!rec) return '(deleted or empty)';
    const parts: string[] = [];
    const pick = (label: string, val: unknown) => {
      if (val === undefined || val === null || val === '') return;
      parts.push(`${label}: ${String(val).slice(0, 80)}`);
    };
    pick('Title', rec.title || rec.label);
    if (typeof rec.amount === 'number') parts.push(`Amount: ${formatINR(rec.amount)}`);
    if (typeof rec.budgetCap === 'number') parts.push(`Budget Cap: ${formatINR(rec.budgetCap)}`);
    pick('Cash Buffer', rec.cashBuffer);
    pick('Note', rec.note);
    pick('Day', rec.day);
    pick('Paid by', rec.paidBy);
    pick('Status', rec.value);
    if (!parts.length) {
      return Object.entries(rec)
        .filter(([k]) => !['updatedAt', 'updatedBy', 'updatedByUid', 'serverCreatedAt', 'serverUpdatedAt'].includes(k))
        .slice(0, 5)
        .map(([k, v]) => `${k}: ${String(v).slice(0, 50)}`)
        .join(' · ') || '(empty)';
    }
    return parts.join(' · ');
  }

  function renderConflictsUI(status: CloudSyncStatus | null): void {
    const listEl = document.getElementById('cloud-conflicts-list');
    const roleHint = document.getElementById('conflicts-role-hint');
    const historyCard = document.getElementById('cloud-conflicts-history-card');
    const historyList = document.getElementById('cloud-conflicts-history-list');
    if (!listEl) return;

    const isOwner = Boolean(status?.signedIn && status.isOwner);
    const myUid = status?.uid || '';
    const allReqs: ChangeRequestRecord[] = status?.changeRequests || [];
    const pending = allReqs.filter((r) => r.status === 'pending');
    const resolved = allReqs.filter((r) => r.status !== 'pending');

    if (roleHint) {
      roleHint.textContent = isOwner
        ? 'You are the trip owner. Review overlapping offline edits and protected budget/plan changes below.'
        : 'Protected budget/plan changes and overlapping edits are reviewed by the trip owner. You can track or withdraw your proposals below.';
    }

    if (!status?.signedIn || !status.tripCode) {
      listEl.innerHTML = '<p class="cloud-helper-note m-0">Open a synced trip to view conflict reviews and proposals.</p>';
      if (historyCard) historyCard.classList.add('is-hidden');
      return;
    }

    if (!pending.length) {
      listEl.innerHTML = '<p class="cloud-helper-note m-0">No pending conflicts or change requests. Everything merged cleanly.</p>';
    } else {
      listEl.innerHTML = pending
        .map((r) => {
          const canKeepBoth = r.targetCollection === 'expenses' || r.targetCollection === 'stopNotes';
          const canWithdraw = myUid && r.proposedByUid === myUid;
          const kindLabel =
            r.kind === 'budget_change'
              ? 'Budget Change'
              : r.kind === 'plan_change'
                ? 'Plan Change'
                : r.kind === 'coverage_change'
                  ? 'Stop Status Conflict'
                  : 'Edit Conflict';
          const fieldsLine = r.conflictFields.length
            ? ` · Fields: ${escapeHtml(r.conflictFields.join(', '))}`
            : '';
          return (
            `<div class="conflict-card" data-req-id="${escapeHtml(r.id)}">` +
              '<div class="conflict-card-head">' +
                '<div class="invite-meta-col">' +
                  `<span class="invite-hint-line">${escapeHtml(r.summary)}</span>` +
                  `<span class="invite-sub-line"><span class="invite-status-pill is-pending">${kindLabel}</span><span>by ${escapeHtml(r.proposedByName)}${fieldsLine}</span></span>` +
                '</div>' +
              '</div>' +
              '<div class="conflict-diff-grid">' +
                `<div class="conflict-diff-box"><div class="conflict-diff-label">Current (Live)</div><div>${escapeHtml(formatRecordDiffSummary(r.currentJson))}</div></div>` +
                `<div class="conflict-diff-box"><div class="conflict-diff-label">Proposed</div><div>${escapeHtml(formatRecordDiffSummary(r.proposedJson))}</div></div>` +
              '</div>' +
              (isOwner
                ? `<input type="text" class="text-input conflict-note-input" id="conflict-note-${escapeHtml(r.id)}" placeholder="Optional owner note (e.g. reason)" maxlength="240" autocomplete="off" />` +
                  '<div class="conflict-actions">' +
                    `<button type="button" class="btn btn-sm btn-primary" data-app-action="conflict-accept" data-id="${escapeHtml(r.id)}">Accept</button>` +
                    `<button type="button" class="btn btn-sm btn-danger" data-app-action="conflict-reject" data-id="${escapeHtml(r.id)}">Reject</button>` +
                    (canKeepBoth
                      ? `<button type="button" class="btn btn-sm" data-app-action="conflict-keep-both" data-id="${escapeHtml(r.id)}">Keep Both</button>`
                      : '') +
                  '</div>'
                : canWithdraw
                  ? `<div class="conflict-actions"><button type="button" class="btn btn-sm" data-app-action="conflict-withdraw" data-id="${escapeHtml(r.id)}">Withdraw Proposal</button></div>`
                  : '') +
            '</div>'
          );
        })
        .join('');
    }

    if (historyCard && historyList) {
      if (resolved.length) {
        historyCard.classList.remove('is-hidden');
        historyList.innerHTML = resolved
          .slice(0, 20)
          .map((r) => {
            const label =
              r.status === 'accepted' ? 'Accepted' : r.status === 'kept_both' ? 'Kept Both' : 'Rejected';
            return (
              '<div class="conflict-card is-resolved">' +
                '<div class="invite-meta-col">' +
                  `<span class="invite-hint-line">${escapeHtml(r.summary)}</span>` +
                  `<span class="invite-sub-line"><span class="invite-status-pill">${label}</span><span>by ${escapeHtml(r.proposedByName)}${r.resolutionNote ? ` · ${escapeHtml(r.resolutionNote)}` : ''}</span></span>` +
                '</div>' +
              '</div>'
            );
          })
          .join('');
      } else {
        historyCard.classList.add('is-hidden');
        historyList.innerHTML = '';
      }
    }
  }

  function renderOfflineSyncUI(status: CloudSyncStatus | null): void {
    const summaryEl = document.getElementById('offline-queue-summary');
    const outboxListEl = document.getElementById('cloud-outbox-list');
    const exportBtn = document.getElementById('btn-export-offline-updates') as HTMLButtonElement | null;
    const syncBtn = document.getElementById('btn-sync-now') as HTMLButtonElement | null;
    const previewBox = document.getElementById('offline-import-preview');
    const previewMeta = document.getElementById('offline-import-preview-meta');
    const previewList = document.getElementById('offline-import-preview-list');

    const ops = status?.outboxOps || [];
    const failedSet = new Set(status?.failedOutboxOpIds || []);
    const isOfflineNow = typeof navigator !== 'undefined' && navigator.onLine === false;
    const labelLookup = buildTripLabelLookup(activeTrip, progress);

    if (exportBtn) exportBtn.disabled = !ops.length || !status?.tripCode;
    if (syncBtn) syncBtn.disabled = !status?.signedIn || !status.tripCode || isOfflineNow;

    if (summaryEl) {
      if (!status?.signedIn || !status.tripCode) {
        summaryEl.textContent = 'Open a synced trip to queue offline edits and auto-merge on reconnect.';
      } else if (ops.length > 0) {
        summaryEl.textContent = `${ops.length} queued change${ops.length === 1 ? '' : 's'} waiting to sync${isOfflineNow ? ' (currently offline)' : ''}.`;
      } else {
        summaryEl.textContent = isOfflineNow
          ? 'Offline — no queued changes yet. Edits you make now will queue automatically.'
          : 'All changes are synced live.';
      }
    }

    if (outboxListEl) {
      outboxListEl.innerHTML = ops
        .map((op) => {
          const when = new Date(op.updatedAtMs).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
          const niceSummary = humanizeActivitySummary(op.summary, labelLookup);
          const niceSub = humanizeOutboxSubLabel(op.opType, op.targetCollection);
          const isFailed = failedSet.has(op.opId);
          return (
            '<div class="member-row">' +
              '<div class="invite-meta-col">' +
                `<span class="invite-hint-line">${escapeHtml(niceSummary)}${isFailed ? ' <span class="invite-status-pill is-pending">Failed</span>' : ''}</span>` +
                `<span class="invite-sub-line"><span>${escapeHtml(niceSub)} · ${escapeHtml(when)}</span></span>` +
              '</div>' +
              (isFailed
                ? `<div class="outbox-row-actions"><button type="button" class="btn btn-sm btn-danger-outline" data-app-action="discard-outbox-op" data-op-id="${escapeHtml(op.opId)}">Discard</button></div>`
                : '') +
            '</div>'
          );
        })
        .join('');
    }

    if (previewBox && previewMeta && previewList) {
      if (pendingOfflineImportBundle) {
        const b = pendingOfflineImportBundle;
        previewMeta.textContent = `From ${b.exportedByName} · Trip ${b.tripCode} · ${b.ops.length} update${b.ops.length === 1 ? '' : 's'}. Non-conflicting updates merge automatically; conflicts go to Group → Conflicts.`;
        previewList.innerHTML = b.ops
          .slice(0, 25)
          .map((op) => {
            const niceSummary = humanizeActivitySummary(op.summary, labelLookup);
            const niceSub = humanizeOutboxSubLabel(op.opType, op.targetCollection);
            return `<li><strong>${escapeHtml(niceSub)}</strong>: ${escapeHtml(niceSummary)}</li>`;
          })
          .join('');
        previewBox.classList.remove('is-hidden');
      } else {
        previewBox.classList.add('is-hidden');
        previewList.innerHTML = '';
      }
    }

    refreshShareExportModalState();
  }

  async function refreshQrDisplay(): Promise<void> {
    const qrSection = document.getElementById('trip-qr-section');
    const qrBox = document.getElementById('sync-qr-svg-box');
    const qrCaption = document.getElementById('sync-qr-caption');
    if (!qrBox || !qrCaption) return;
    const code = cloudSync?.getCurrentTripCode() || '';
    if (!code) {
      qrSection?.classList.add('is-hidden');
      qrBox.innerHTML = '';
      qrCaption.textContent = '';
      return;
    }
    qrSection?.classList.remove('is-hidden');
    const { generateQrSvg } = await import('./qrSync.ts');
    const inviteUrl = `${window.location.origin}${window.location.pathname}?join=${encodeURIComponent(code)}`;
    const res = await generateQrSvg(
      inviteUrl,
      `Invite-only QR for "${activeTrip?.title || 'this trip'}" (${code}) — only allowlisted Google emails can join.`
    );
    qrBox.innerHTML = res.ok ? res.svg : `<div class="qr-placeholder-note">${escapeHtml(res.caption)}</div>`;
    qrCaption.textContent = res.caption;
  }

  /* ---------- Quick Expense Submit (Offline Regex + Optional AI) ---------- */
  async function handleQuickExpenseSubmit(): Promise<void> {
    if (!activeTrip) return;
    const noteEl = document.getElementById('ai-expense-note') as HTMLInputElement | null;
    const statusEl = document.getElementById('ai-expense-status');
    const note = noteEl?.value.trim() || '';
    if (!note && !pendingReceiptFile) {
      showToast('Type an expense (e.g., Dinner 2400 UPI) or attach a receipt.');
      return;
    }

    const modeIds = activeTrip.paymentBuckets.map((b) => b.id);
    const defaultPayerId = getDefaultPayerId();

    if (pendingReceiptFile && navigator.onLine !== false) {
      if (statusEl) statusEl.textContent = 'Reading receipt…';
      try {
        const idToken = cloudSync ? await cloudSync.getIdToken() : '';
        if (!idToken) {
          if (statusEl) statusEl.textContent = 'Sign in with Google to scan receipts — saved offline.';
          return;
        }
        const image = await compressImageForAi(pendingReceiptFile);
        const res = await fetch('./api/ai', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            mode: 'expense',
            note,
            image,
            tripSummary: activeTrip.title,
            totalDays: activeTrip.totalDays,
            activeDay: progress?.activeDay || 1,
            travelers: activeTrip.travelers
              .filter((t) => !t.isFormer)
              .map((t) => ({ id: t.id, name: t.name })),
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
          pendingReceiptFile = null;
          document.getElementById('ai-receipt-meta')?.classList.remove('is-visible');
          if (noteEl) noteEl.value = '';
          if (statusEl) statusEl.textContent = '';
          const activeTravelers = activeTrip.travelers.filter((t) => !t.isFormer);
          const pool = activeTravelers.length ? activeTravelers : activeTrip.travelers;
          const activeIds = new Set(pool.map((t) => t.id));
          const safeParticipants = json.expense.participantIds.filter((id) => activeIds.has(id));
          const safePayer = activeIds.has(json.expense.paidByTravelerId)
            ? json.expense.paidByTravelerId
            : defaultPayerId;
          balancesView.openExpenseEditor({
            title: json.expense.title,
            amount: json.expense.amount,
            day: json.expense.suggestedDay,
            category: json.expense.category,
            paymentMode: json.expense.paymentMode,
            payers: [{ travelerId: safePayer, amount: json.expense.amount }],
            splitMode: json.expense.splitMode,
            participants: safeParticipants.length
              ? safeParticipants.map((id) => ({ travelerId: id }))
              : pool.map((t) => ({ travelerId: t.id })),
            note: json.expense.note,
          });
          return;
        }
      } catch {
        /* fallback to offline parser below */
      }
      if (statusEl) statusEl.textContent = '';
    }

    const parsed = parseQuickExpenseOffline(note, activeTrip.travelers, defaultPayerId, modeIds);
    if (parsed.amount <= 0) {
      balancesView.openExpenseEditor({ title: parsed.title, paymentMode: parsed.paymentMode, category: parsed.category });
      return;
    }

    const exp: ExpenseEntry = {
      id: makeSafeId('ex'),
      title: parsed.title,
      day: progress?.activeDay || 1,
      category: parsed.category,
      paymentMode: parsed.paymentMode,
      amount: parsed.amount,
      payers: [{ travelerId: parsed.paidByTravelerId || defaultPayerId, amount: parsed.amount }],
      splitMode: parsed.splitMode,
      participants: parsed.participantIds.map((id) => ({ travelerId: id })),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    saveExpense(exp);
    if (noteEl) noteEl.value = '';
    showToast(`Added ${exp.title} (${formatINR(exp.amount)})`);
  }

  /* ---------- Theme & Full Render ---------- */
  let themeTransitionSeq = 0;
  let activeThemeTransition: { skipTransition?: () => void } | null = null;

  function applyTheme(theme: 'light' | 'dark'): void {
    document.documentElement.setAttribute('data-theme', theme);
    storage.set(THEME_KEY, theme);
    const meta = document.getElementById('meta-theme-color');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#141311' : '#0a7c73');
    const lbl = document.getElementById('theme-toggle-label');
    if (lbl) lbl.textContent = theme === 'dark' ? 'Switch to Day' : 'Switch to Night';
    const btn = document.getElementById('btn-theme-toggle');
    if (btn) btn.setAttribute('aria-label', theme === 'dark' ? 'Switch to day appearance' : 'Switch to night appearance');
  }

  function applyThemeWithTransition(theme: 'light' | 'dark', triggerEl?: HTMLElement | null): void {
    const root = document.documentElement;
    const reduceMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (reduceMotion) {
      applyTheme(theme);
      return;
    }

    const docWithVT = document as Document & {
      startViewTransition?: (cb: () => void) => {
        finished: Promise<void>;
        ready: Promise<void>;
        skipTransition?: () => void;
      };
    };

    if (typeof docWithVT.startViewTransition !== 'function') {
      const seq = ++themeTransitionSeq;
      root.classList.add('is-theme-fading');
      applyTheme(theme);
      window.setTimeout(() => {
        if (seq === themeTransitionSeq) root.classList.remove('is-theme-fading');
      }, 360);
      return;
    }

    const rect = triggerEl?.getBoundingClientRect();
    const x = rect && (rect.width > 0 || rect.height > 0) ? rect.left + rect.width / 2 : window.innerWidth - 36;
    const y = rect && (rect.width > 0 || rect.height > 0) ? rect.top + rect.height / 2 : 36;
    const maxRadius = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));

    if (activeThemeTransition?.skipTransition) {
      try {
        activeThemeTransition.skipTransition();
      } catch {
        /* ignore */
      }
    }

    const seq = ++themeTransitionSeq;
    root.style.setProperty('--theme-vt-x', `${Math.round(x)}px`);
    root.style.setProperty('--theme-vt-y', `${Math.round(y)}px`);
    root.style.setProperty('--theme-vt-r', `${Math.ceil(maxRadius)}px`);
    root.classList.add('is-theme-transitioning');

    const transition = docWithVT.startViewTransition(() => {
      applyTheme(theme);
    });
    activeThemeTransition = transition;

    void transition.finished.finally(() => {
      if (seq === themeTransitionSeq) {
        activeThemeTransition = null;
        root.classList.remove('is-theme-transitioning');
        root.style.removeProperty('--theme-vt-x');
        root.style.removeProperty('--theme-vt-y');
        root.style.removeProperty('--theme-vt-r');
      }
    });
  }

  function renderHelperBox(query = ''): void {
    const resultsEl = document.getElementById('helper-jump-results');
    const tipsEl = document.getElementById('helper-tips-card');
    const actionsEl = document.getElementById('helper-quick-actions');
    if (!resultsEl || !tipsEl || !actionsEl) return;

    const q = query.trim().toLowerCase();
    const results: Array<{ title: string; sub: string; badge: string; action: string; payload: string }> = [];

    if (activeTrip && progress && q) {
      for (const day of activeTrip.days) {
        const dayText = `day ${day.day} ${day.title} ${day.region}`.toLowerCase();
        if (dayText.includes(q)) {
          results.push({
            title: `Day ${day.day}: ${day.title}`,
            sub: day.region || day.date || '',
            badge: 'Day',
            action: 'day',
            payload: String(day.day),
          });
        }
        for (const stop of getStopsForDay(day.day)) {
          if (`${stop.title} ${stop.desc} ${stop.mapQuery}`.toLowerCase().includes(q)) {
            results.push({
              title: stop.title,
              sub: `Day ${day.day} · ${stop.time}`,
              badge: 'Stop',
              action: 'day',
              payload: String(day.day),
            });
          }
        }
      }
      for (const b of activeTrip.bookings) {
        if (`${b.label} ${b.from || ''} ${b.to || ''} ${b.pnr || ''}`.toLowerCase().includes(q)) {
          results.push({
            title: b.from && b.to ? `${b.from} → ${b.to}` : b.label,
            sub: `${b.date}${b.pnr ? ` · ${b.pnr}` : ''}`,
            badge: 'Booking',
            action: 'tab',
            payload: 'logistics',
          });
        }
      }
      for (const ex of Object.values(expensesMap)) {
        if (`${ex.title} ${ex.category}`.toLowerCase().includes(q)) {
          results.push({
            title: ex.title,
            sub: `Day ${ex.day} · ${formatINR(ex.amount)}`,
            badge: 'Expense',
            action: 'tab',
            payload: 'budget',
          });
        }
      }
    }

    if (q) {
      resultsEl.innerHTML = results.length
        ? results
            .slice(0, 10)
            .map(
              (r) =>
                `<button type="button" class="helper-result-row" data-app-action="helper-jump-go" data-jump-type="${escapeHtml(r.action)}" data-jump-val="${escapeHtml(r.payload)}">` +
                  `<span class="helper-result-main"><span class="helper-result-title">${escapeHtml(r.title)}</span><span class="helper-result-sub">${escapeHtml(r.sub)}</span></span>` +
                  `<span class="helper-result-badge">${escapeHtml(r.badge)}</span>` +
                '</button>'
            )
            .join('')
        : '<p class="muted-note-sm m-0">No matching days, stops, bookings, or expenses in this trip.</p>';
    } else {
      resultsEl.innerHTML = '';
    }

    const tab = activeTrip && progress ? progress.activeTab : 'home';
    const tipMap: Record<string, { title: string; items: string[] }> = {
      itinerary: {
        title: 'Trip Tab Tips',
        items: [
          'Tap any stop to edit timings, map links, or notes — changes sync automatically when online.',
          'Check off stops as you finish them to track day progress.',
          'Use "More details" inside Add/Edit Stop to log opening hours or transit reminders.',
        ],
      },
      logistics: {
        title: 'Bookings Tab Tips',
        items: [
          'Tap Copy PNR on boarding passes for quick check-in at airports and stations.',
          'Boarding passes and IDs stay privately on this device inside Tickets & Documents.',
          'Switch to Checklist for Pre-Trip, Mid-Trip, and Return tasks.',
        ],
      },
      budget: {
        title: 'Budget & UPI Tips',
        items: [
          'Use Quick Add to log expenses offline (e.g., "Lunch 1200 UPI paid by me").',
          'Open Balances → UPI Pay to save a friend’s UPI ID locally and launch GPay/PhonePe/Paytm in one tap.',
          'Mark settled once paid to keep Who Paid What up to date.',
        ],
      },
      group: {
        title: 'Group & Sync Tips',
        items: [
          'Invite collaborators using their verified Google email — invite links alone never grant access.',
          'Overlapping edits appear under Conflicts so the trip owner can Accept, Reject, or Keep Both.',
          'Use Sync Now under Offline whenever reconnecting after low-signal travel.',
        ],
      },
      home: {
        title: 'Getting Started',
        items: [
          'Start with New Trip to plan from bookings or pasted notes — works offline too.',
          'Join a friend’s trip via Manage Members or an incoming invitation banner.',
          'Install Trip Pocket Guide to your home screen for fast offline access.',
        ],
      },
    };
    const tip = tipMap[tab] || tipMap.home;
    tipsEl.innerHTML =
      `<p class="helper-tips-title">${escapeHtml(tip.title)}</p>` +
      `<ul class="helper-tips-list">${tip.items.map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</ul>`;

    const actionButtons: Array<{ label: string; action: string; primary?: boolean }> = activeTrip
      ? [
          { label: '+ Add Stop', action: 'helper-add-stop', primary: true },
          { label: '+ Log Expense', action: 'helper-log-expense' },
          { label: 'Share Summary', action: 'helper-share-summary' },
          { label: 'Edit Trip', action: 'helper-adapt-trip' },
        ]
      : [
          { label: '+ New Trip', action: 'open-wizard', primary: true },
          { label: 'Your Trips', action: 'open-trip-switcher' },
        ];
    actionsEl.innerHTML = actionButtons
      .map(
        (b) =>
          `<button type="button" class="btn btn-sm${b.primary ? ' btn-primary' : ''}" data-app-action="${escapeHtml(b.action)}">${escapeHtml(b.label)}</button>`
      )
      .join('');
  }

  function renderAll(): void {
    renderHeader();
    if (!activeTrip || !progress) return;
    renderItinerary();
    renderBookingsTab();
    renderBudgetTab();
    renderGroupUI();
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('is-active'));
    document.getElementById(`panel-${progress.activeTab}`)?.classList.add('is-active');
    document.querySelectorAll('[data-app-action="switch-tab"]').forEach((btn) => {
      const act = btn.getAttribute('data-tab') === progress!.activeTab;
      btn.classList.toggle('is-active', act);
      btn.setAttribute('aria-selected', act ? 'true' : 'false');
    });
  }

  /* ---------- Event Wiring ---------- */
  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
    const btn = target?.closest('[data-app-action]') as HTMLElement | null;
    if (!btn) return;
    const action = btn.getAttribute('data-app-action');

    const closeToolsMenu = () => {
      document.getElementById('header-tools-popover')?.classList.remove('is-open');
      document.getElementById('tools-sheet-backdrop')?.classList.remove('is-open');
      document.getElementById('btn-tools-menu')?.setAttribute('aria-expanded', 'false');
    };

    if (action === 'home-scroll-top') {
      closeToolsMenu();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    if (action === 'open-helper-box') {
      closeToolsMenu();
      const input = document.getElementById('helper-jump-input') as HTMLInputElement | null;
      if (input) input.value = '';
      renderHelperBox('');
      openManagedModal(document.getElementById('helper-box-modal'));
      setTimeout(() => input?.focus(), 20);
      return;
    }
    if (action === 'close-helper-box') {
      closeManagedModal(document.getElementById('helper-box-modal'));
      return;
    }
    if (action === 'helper-jump-go' && activeTrip && progress) {
      const jumpType = btn.getAttribute('data-jump-type') || '';
      const jumpVal = btn.getAttribute('data-jump-val') || '';
      closeManagedModal(document.getElementById('helper-box-modal'));
      if (jumpType === 'day') {
        const d = Number(jumpVal) || 1;
        progress.activeTab = 'itinerary';
        progress.activeDay = Math.max(1, Math.min(activeTrip.totalDays, d));
        progress.showAllDays = false;
        persistProgress(false);
        renderAll();
      } else if (jumpType === 'tab' && (jumpVal === 'logistics' || jumpVal === 'budget' || jumpVal === 'group' || jumpVal === 'itinerary')) {
        progress.activeTab = jumpVal;
        persistProgress(false);
        renderAll();
      }
      return;
    }
    if (action === 'helper-add-stop' && activeTrip && progress) {
      closeManagedModal(document.getElementById('helper-box-modal'));
      stopEditorView.openNew(progress.activeDay || 1);
      return;
    }
    if (action === 'helper-log-expense' && activeTrip && progress) {
      closeManagedModal(document.getElementById('helper-box-modal'));
      balancesView.openExpenseEditor();
      return;
    }
    if (action === 'helper-share-summary' && activeTrip) {
      closeManagedModal(document.getElementById('helper-box-modal'));
      const summary = [
        `${activeTrip.title} (${activeTrip.dateLabel})`,
        `Route: ${activeTrip.legs.map((l) => l.name).join(' → ')}`,
        ...activeTrip.bookings.map((b) => `• ${buildBookingIconLabel(b.type)}: ${b.from && b.to ? `${b.from} → ${b.to}` : b.label} (${b.date})${b.pnr ? ` · ${b.pnr}` : ''}`),
      ].join('\n');
      void shareOrCopyText(activeTrip.title, summary, copyToClipboard).then((result) => {
        if (result === 'copied') showToast('Trip summary copied!');
        else if (result === 'failed') showToast('Could not share or copy summary.');
      });
      return;
    }
    if (action === 'helper-adapt-trip' && activeTrip) {
      closeManagedModal(document.getElementById('helper-box-modal'));
      void ensureCloudSync();
      wizard.openAdapt(activeTrip);
      return;
    }
    if (action === 'open-wizard') {
      collapseMobileFab('welcome-home-fab-btn');
      closeToolsMenu();
      closeManagedModal(document.getElementById('trip-switcher-modal'));
      void ensureCloudSync();
      wizard.openNew(false);
      return;
    }
    if (action === 'open-wizard-text') {
      closeToolsMenu();
      closeManagedModal(document.getElementById('trip-switcher-modal'));
      void ensureCloudSync();
      wizard.openNew(false, 'text');
      return;
    }
    if (action === 'close-wizard') {
      wizard.close();
      return;
    }
    if (action === 'open-trip-switcher') {
      closeToolsMenu();
      pendingDeleteTripId = '';
      renderTripSwitcher();
      openManagedModal(document.getElementById('trip-switcher-modal'));
      return;
    }
    if (action === 'close-trip-switcher') {
      pendingDeleteTripId = '';
      closeManagedModal(document.getElementById('trip-switcher-modal'));
      return;
    }
    if (action === 'select-trip') {
      const id = btn.getAttribute('data-trip-id') || '';
      if (id && id !== deletingTripId) selectTrip(id);
      return;
    }
    if (action === 'adapt-trip') {
      closeToolsMenu();
      const id = btn.getAttribute('data-trip-id') || activeTrip?.id || '';
      if (id && id === deletingTripId) return;
      const plan = id ? loadTripPlan(storage, id) : null;
      if (plan) {
        closeManagedModal(document.getElementById('trip-switcher-modal'));
        void ensureCloudSync();
        wizard.openAdapt(plan);
      }
      return;
    }
    if (action === 'delete-trip') {
      const id = btn.getAttribute('data-trip-id') || '';
      if (id && !deletingTripId && !deletingCloudCode) {
        pendingDeleteTripId = id;
        pendingDeleteCloudCode = '';
        renderTripSwitcher();
      }
      return;
    }
    if (action === 'cancel-delete-trip') {
      pendingDeleteTripId = '';
      renderTripSwitcher();
      return;
    }
    if (action === 'delete-cloud-trip') {
      const code = btn.getAttribute('data-code') || '';
      if (code && !deletingTripId && !deletingCloudCode) {
        pendingDeleteCloudCode = code;
        pendingDeleteTripId = '';
        renderTripSwitcher();
      }
      return;
    }
    if (action === 'cancel-delete-cloud-trip') {
      pendingDeleteCloudCode = '';
      renderTripSwitcher();
      return;
    }
    if (action === 'confirm-delete-cloud-trip') {
      const code = btn.getAttribute('data-code') || '';
      if (!code || deletingTripId || deletingCloudCode) return;
      const summary = cloudTripSummaries.find((c) => c.code === code);
      const isSoloDelete = Boolean(summary && summary.isOwner && summary.memberCount <= 1);
      pendingDeleteCloudCode = '';
      deletingCloudCode = code;
      deletingTripPhase = isSoloDelete ? 'Deleting trip from cloud…' : 'Leaving shared trip…';
      renderTripSwitcher();
      void (async () => {
        try {
          const sync = await ensureCloudSync();
          if (!sync) {
            deletingCloudCode = '';
            deletingTripPhase = '';
            showToast('Could not connect to cloud sync.');
            renderTripSwitcher();
            return;
          }
          const uid = latestCloudStatus?.uid || '';
          const knownHashes = uid
            ? Object.values(loadSentInviteDrafts(storage, uid, code))
                .map((d) => d.inboxHash)
                .filter(Boolean)
            : [];
          const res = await sync.deleteOrLeaveCloudTripByCode(code, knownHashes);
          if (!res.ok) {
            deletingCloudCode = '';
            deletingTripPhase = '';
            showToast(res.error || 'Could not remove that cloud trip.');
            renderTripSwitcher();
            return;
          }
          if (res.action === 'deleted' && uid) {
            clearTripSentInviteDrafts(storage, uid, code);
          }
          cloudTripSummaries = cloudTripSummaries.filter((c) => c.code !== code);
          deletingCloudCode = '';
          deletingTripPhase = '';
          renderTripSwitcher();
          renderAll();
          void refreshCloudTripSummaries();
          showToast(res.action === 'deleted' ? `Permanently deleted trip ${code}.` : `Left shared trip ${code}.`);
        } catch {
          deletingCloudCode = '';
          deletingTripPhase = '';
          renderTripSwitcher();
          showToast('Could not remove that cloud trip.');
        }
      })();
      return;
    }
    if (action === 'confirm-delete-trip-both') {
      const id = btn.getAttribute('data-trip-id') || '';
      const code = btn.getAttribute('data-code') || '';
      if (!id || !code || deletingTripId || deletingCloudCode) return;
      const summary = cloudTripSummaries.find((c) => c.code === code);
      const isSoloDelete = !summary || (summary.isOwner && summary.memberCount <= 1);
      pendingDeleteTripId = '';
      deletingTripId = id;
      deletingTripPhase = isSoloDelete ? 'Deleting trip from cloud…' : 'Leaving shared trip…';
      renderTripSwitcher();
      void (async () => {
        try {
          const sync = await ensureCloudSync();
          if (!sync) {
            deletingTripId = '';
            deletingTripPhase = '';
            showToast('Could not connect to cloud sync.');
            renderTripSwitcher();
            return;
          }
          const uid = latestCloudStatus?.uid || '';
          const knownHashes = uid
            ? Object.values(loadSentInviteDrafts(storage, uid, code))
                .map((d) => d.inboxHash)
                .filter(Boolean)
            : [];
          const res = await sync.deleteOrLeaveCloudTripByCode(code, knownHashes);
          if (!res.ok) {
            deletingTripId = '';
            deletingTripPhase = '';
            showToast(res.error || 'Could not delete cloud trip space.');
            renderTripSwitcher();
            return;
          }
          if (res.action === 'deleted' && uid) {
            clearTripSentInviteDrafts(storage, uid, code);
          }
          deletingTripPhase = 'Removing from this device…';
          renderTripSwitcher();
          await deleteVaultDocumentsForTrip(id).catch(() => undefined);
          const idx = deleteTripData(storage, id);
          hubIndex = idx;
          cloudTripSummaries = cloudTripSummaries.filter((c) => c.code !== code);
          if (activeTrip?.id === id) {
            activeTrip = idx.activeTripId ? loadTripPlan(storage, idx.activeTripId) : null;
            progress = activeTrip ? loadTripProgress(storage, activeTrip) : null;
            expensesMap = activeTrip ? loadTripExpenses(storage, activeTrip.id, activeTrip.totalDays) : {};
            settlementsMap = activeTrip ? loadTripSettlements(storage, activeTrip.id) : {};
          }
          deletingTripId = '';
          deletingTripPhase = '';
          renderTripSwitcher();
          renderAll();
          void refreshVaultList();
          void refreshCloudTripSummaries();
          showToast(
            res.action === 'deleted'
              ? 'Trip permanently deleted from this device and the cloud.'
              : 'Left shared trip and removed local copy.'
          );
        } catch {
          deletingTripId = '';
          deletingTripPhase = '';
          renderTripSwitcher();
          showToast('Could not delete cloud trip space.');
        }
      })();
      return;
    }
    if (action === 'claim-device-session') {
      void (async () => {
        const sync = await ensureCloudSync();
        if (!sync) return;
        const res = await sync.claimDeviceSession();
        if (!res.ok) {
          showToast(res.error || 'Could not switch active syncing to this device.');
        } else {
          showToast('Syncing is now active on this device.');
        }
      })();
      return;
    }
    if (action === 'confirm-delete-trip') {
      const id = btn.getAttribute('data-trip-id') || '';
      if (!id || deletingTripId || deletingCloudCode) return;
      const meta = hubIndex.trips.find((t) => t.id === id);
      if (meta?.cloudCode && cloudSync && cloudSync.getCurrentTripCode() === meta.cloudCode) {
        cloudSync.detachLocalActiveTrip();
      }
      pendingDeleteTripId = '';
      deletingTripId = id;
      deletingTripPhase = 'Removing from this device…';
      renderTripSwitcher();
      void (async () => {
        try {
          await deleteVaultDocumentsForTrip(id).catch(() => undefined);
          const idx = deleteTripData(storage, id);
          hubIndex = idx;
          if (activeTrip?.id === id) {
            activeTrip = idx.activeTripId ? loadTripPlan(storage, idx.activeTripId) : null;
            progress = activeTrip ? loadTripProgress(storage, activeTrip) : null;
            expensesMap = activeTrip ? loadTripExpenses(storage, activeTrip.id, activeTrip.totalDays) : {};
            settlementsMap = activeTrip ? loadTripSettlements(storage, activeTrip.id) : {};
          }
          deletingTripId = '';
          deletingTripPhase = '';
          renderTripSwitcher();
          renderAll();
          void refreshVaultList();
          showToast('Trip removed from this device.');
        } catch {
          deletingTripId = '';
          deletingTripPhase = '';
          renderTripSwitcher();
          showToast('Could not remove that trip.');
        }
      })();
      return;
    }
    if (action === 'clear-filters' && progress) {
      searchQuery = '';
      progress.activeFilter = 'all';
      const searchEl = document.getElementById('itinerary-search-input') as HTMLInputElement | null;
      if (searchEl) searchEl.value = '';
      renderItinerary();
      return;
    }
    if (action === 'mobile-fab' && activeTrip) {
      collapseMobileFab('mobile-fab-btn');
      const tab = progress?.activeTab || 'itinerary';
      if (tab === 'itinerary') {
        stopEditorView.openNew(Number(progress?.activeDay) || 1);
      } else if (tab === 'logistics') {
        void ensureCloudSync();
        wizard.openAdapt(activeTrip);
      } else if (tab === 'budget') {
        balancesView.openExpenseEditor();
      } else if (tab === 'group') {
        switchGroupSubTab('members');
        const invitesSec = document.getElementById('cloud-invites-section');
        const signedOutPane = document.getElementById('cloud-signed-out-pane');
        const publishBtn = document.getElementById('btn-cloud-publish') as HTMLButtonElement | null;
        const input = document.getElementById('cloud-invite-email-input') as HTMLInputElement | null;
        const pulseHighlight = (el: HTMLElement | null) => {
          if (!el) return;
          el.classList.remove('is-fab-focused');
          void el.offsetWidth;
          el.classList.add('is-fab-focused');
          window.setTimeout(() => el.classList.remove('is-fab-focused'), 1100);
        };
        if (invitesSec && !invitesSec.classList.contains('is-hidden') && input) {
          input.focus({ preventScroll: true });
          window.requestAnimationFrame(() => {
            input.scrollIntoView({ behavior: 'smooth', block: 'center' });
          });
          pulseHighlight(invitesSec);
        } else if (signedOutPane && !signedOutPane.classList.contains('is-hidden')) {
          const signInBtn = document.getElementById('btn-cloud-sign-in') as HTMLButtonElement | null;
          signInBtn?.focus({ preventScroll: true });
          window.requestAnimationFrame(() => {
            (signInBtn || signedOutPane).scrollIntoView({ behavior: 'smooth', block: 'center' });
          });
          showToast('Sign in with Google to invite members');
        } else if (publishBtn && !publishBtn.classList.contains('is-hidden')) {
          publishBtn.focus({ preventScroll: true });
          window.requestAnimationFrame(() => {
            publishBtn.scrollIntoView({ behavior: 'smooth', block: 'center' });
          });
          pulseHighlight(publishBtn);
          showToast('Share this trip live first to invite members');
        } else {
          const membersList = document.getElementById('cloud-members-list');
          window.requestAnimationFrame(() => {
            membersList?.scrollIntoView({ behavior: 'smooth', block: 'center' });
          });
          showToast('Only the trip owner can send invites');
        }
      }
      return;
    }
    if (action === 'switch-tab') {
      const tab = btn.getAttribute('data-tab') as 'itinerary' | 'logistics' | 'budget' | 'group';
      if (tab) switchTab(tab);
      return;
    }
    if (action === 'switch-bookings-subtab') {
      const sub = btn.getAttribute('data-subtab') as 'passes' | 'checklist' | 'rules' | null;
      if (sub) switchBookingsSubTab(sub);
      return;
    }
    if (action === 'switch-budget-subtab') {
      const sub = btn.getAttribute('data-subtab') as 'expenses' | 'balances' | 'insights' | null;
      if (sub) switchBudgetSubTab(sub);
      return;
    }
    if (action === 'filter-expenses') {
      const f = (btn.getAttribute('data-expense-filter') || 'all') as ExpenseListFilter;
      expenseListFilter = f;
      document.querySelectorAll('[data-app-action="filter-expenses"]').forEach((el) => {
        el.classList.toggle('is-active', (el.getAttribute('data-expense-filter') || 'all') === f);
      });
      balancesView.renderExpensesFeed();
      return;
    }
    if (action === 'switch-group-subtab') {
      const sub = btn.getAttribute('data-subtab') as 'members' | 'conflicts' | 'history' | 'offline' | null;
      if (sub) switchGroupSubTab(sub);
      return;
    }
    if (action === 'filter-history') {
      const cat = (btn.getAttribute('data-category') || 'all') as 'all' | ActivityCategory;
      historyFilter = cat;
      renderHistoryUI(latestCloudStatus);
      return;
    }
    if (action === 'toggle-climate' && activeTrip && progress) {
      const idx = activeTrip.legs.findIndex((l) => l.id === progress!.climateLegId);
      const nextLeg = activeTrip.legs[(idx + 1) % activeTrip.legs.length];
      if (nextLeg) {
        progress.climateLegId = nextLeg.id;
        persistProgress(false);
        renderHeaderWeather();
        void fetchLegWeather(nextLeg.id);
      }
      return;
    }
    if (action === 'select-day' && progress) {
      progress.activeDay = Number(btn.getAttribute('data-day')) || 1;
      progress.showAllDays = false;
      persistProgress(false);
      renderItinerary();
      return;
    }
    if (action === 'toggle-all-days' && progress) {
      progress.showAllDays = !progress.showAllDays;
      persistProgress(false);
      renderItinerary();
      return;
    }
    if (action === 'set-filter' && progress) {
      progress.activeFilter = btn.getAttribute('data-filter') || 'all';
      renderItinerary();
      return;
    }
    if (action === 'toggle-filter-drawer') {
      const drawer = document.getElementById('itinerary-filter-drawer');
      const open = !drawer?.classList.contains('is-open');
      drawer?.classList.toggle('is-open', open);
      drawer?.setAttribute('aria-hidden', open ? 'false' : 'true');
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      return;
    }
    if (action === 'set-itinerary-view') {
      mapViewActive = btn.getAttribute('data-view') === 'map';
      document.getElementById('itinerary-route-map-panel')?.classList.toggle('is-active', mapViewActive);
      const root = document.getElementById('itinerary-days-root');
      if (root) root.style.display = mapViewActive ? 'none' : '';
      document.getElementById('btn-view-schedule')?.classList.toggle('is-hidden', !mapViewActive);
      if (mapViewActive) renderRouteDirectory();
      return;
    }
    if (action === 'map-scope') {
      currentMapScope = btn.getAttribute('data-scope') || 'all';
      renderItinerary();
      return;
    }
    if (action === 'toggle-stop' && progress) {
      const sid = btn.getAttribute('data-stop-id') || '';
      if (sid) {
        progress.checkedStops[sid] = !progress.checkedStops[sid];
        if (!progress.checkedStops[sid]) delete progress.checkedStops[sid];
        persistProgress();
        renderItinerary();
      }
      return;
    }
    if (action === 'toggle-stop-expand') {
      const key = btn.getAttribute('data-expand-key') || btn.getAttribute('data-stop-id') || '';
      if (key) {
        if (openStopIds.has(key)) openStopIds.delete(key);
        else openStopIds.add(key);
        renderItinerary();
      }
      return;
    }
    if (action === 'toggle-add-stop' && activeTrip) {
      const day = Number(btn.getAttribute('data-day')) || 1;
      stopEditorView.openNew(day);
      return;
    }
    if (action === 'edit-stop' && activeTrip) {
      const day = Number(btn.getAttribute('data-day')) || 1;
      const sid = btn.getAttribute('data-stop-id') || '';
      const st = getStopsForDay(day).find((s) => s.id === sid);
      if (st) stopEditorView.openEdit(st, day);
      return;
    }
    if (action === 'skip-stop' && progress) {
      const sid = btn.getAttribute('data-stop-id') || '';
      if (sid) {
        if (progress.skippedStops[sid]) delete progress.skippedStops[sid];
        else progress.skippedStops[sid] = true;
        persistProgress();
        renderItinerary();
        renderBudgetTab();
      }
      return;
    }
    if ((action === 'remove-stop' || action === 'delete-custom-stop') && progress) {
      const sid = btn.getAttribute('data-stop-id') || '';
      const day = Number(btn.getAttribute('data-day')) || undefined;
      removeStopById(sid, day);
      return;
    }
    if (action === 'log-stop-spend' && activeTrip) {
      const sid = btn.getAttribute('data-stop-id') || '';
      const day = Number(btn.getAttribute('data-day')) || 1;
      const st = getStopsForDay(day).find((s) => s.id === sid);
      balancesView.openExpenseEditor({
        linkedItemId: sid,
        title: st?.title || 'Stop Expense',
        day,
        amount: st?.est || 0,
        category: st?.tags?.includes('cafes') ? 'dining' : 'activities',
      });
      return;
    }
    if (action === 'open-expense-modal') {
      const modeAttr = btn.getAttribute('data-split-mode');
      const splitMode: SplitMode | undefined =
        modeAttr === 'equal' || modeAttr === 'exact' || modeAttr === 'shares' ? modeAttr : undefined;
      balancesView.openExpenseEditor(splitMode ? { splitMode } : undefined);
      return;
    }
    if (action === 'set-checklist-phase') {
      const p = btn.getAttribute('data-phase') as 'pre' | 'mid' | 'end';
      if (p) {
        activeChecklistPhase = p;
        renderPhaseChecklist();
      }
      return;
    }
    if (action === 'remove-custom-pack' && progress) {
      const id = btn.getAttribute('data-id') || '';
      progress.customPacking = progress.customPacking.filter((c) => c.id !== id);
      persistProgress();
      renderPhaseChecklist();
      return;
    }
    if (action === 'toggle-wallet-edit') {
      const d = document.getElementById('wallet-manual-drawer');
      const open = !d?.classList.contains('is-open');
      d?.classList.toggle('is-open', open);
      d?.setAttribute('aria-hidden', open ? 'false' : 'true');
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      return;
    }
    if (action === 'apply-ai-wallet-scan' && pendingWalletScan && progress) {
      for (const f of pendingWalletScan.fields) {
        progress.wallet[f.key] = f.value;
      }
      if (pendingWalletScan.suggestedMasterCheckId) {
        progress.checkedMaster[pendingWalletScan.suggestedMasterCheckId] = true;
      }
      pendingWalletScan = null;
      document.getElementById('ai-wallet-scan-review')?.classList.remove('is-visible');
      persistProgress();
      renderBookingsTab();
      showToast('Booking details saved & synced!');
      return;
    }
    if (action === 'dismiss-ai-wallet-scan') {
      pendingWalletScan = null;
      document.getElementById('ai-wallet-scan-review')?.classList.remove('is-visible');
      return;
    }
    if (action === 'vault-view') {
      const id = btn.getAttribute('data-doc-id') || '';
      if (id) void openVaultViewer(id);
      return;
    }
    if (action === 'vault-extract') {
      const id = btn.getAttribute('data-doc-id') || '';
      if (id) void getVaultDocument(id).then((d) => (d ? extractWalletFromDoc(d) : undefined));
      return;
    }
    if (action === 'vault-delete') {
      const id = btn.getAttribute('data-doc-id') || '';
      if (id) void deleteVaultDocument(id).then(() => refreshVaultList()).then(() => showToast('File removed.'));
      return;
    }
    if (action === 'close-vault-viewer') {
      closeVaultViewer();
      return;
    }
    if (action === 'toggle-accordion') {
      const targetId = btn.getAttribute('data-target') || '';
      const panel = document.getElementById(targetId);
      const open = !panel?.classList.contains('is-open');
      panel?.classList.toggle('is-open', open);
      panel?.setAttribute('aria-hidden', open ? 'false' : 'true');
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      return;
    }
    if (action === 'toggle-edit-cap') {
      const d = document.getElementById('cap-edit-drawer');
      const open = !d?.classList.contains('is-open');
      d?.classList.toggle('is-open', open);
      d?.setAttribute('aria-hidden', open ? 'false' : 'true');
      return;
    }
    if (action === 'save-budget-cap' && progress) {
      const inp = document.getElementById('budget-cap-input') as HTMLInputElement | null;
      const val = Math.max(1000, Math.round(Number(String(inp?.value || '').replace(/[^0-9]/g, '')) || 50000));
      progress.budgetCap = val;
      persistProgress();
      document.getElementById('cap-edit-drawer')?.classList.remove('is-open');
      renderBudgetTab();
      showToast(`Budget cap updated to ${formatINR(val)}.`);
      return;
    }
    if (action === 'export-csv') {
      exportCsv();
      return;
    }
    if (action === 'open-share-export') {
      closeToolsMenu();
      refreshShareExportModalState();
      renderOfflineSyncUI(latestCloudStatus);
      openManagedModal(document.getElementById('share-export-modal'));
      return;
    }
    if (action === 'close-share-export') {
      closeManagedModal(document.getElementById('share-export-modal'));
      return;
    }
    if (action === 'discard-outbox-op') {
      const opId = btn.getAttribute('data-op-id') || '';
      if (opId && cloudSync?.removeOutboxOp(opId)) {
        balancesView.renderExpensesFeed();
        showToast('Discarded failed queued change.');
      }
      return;
    }
    if (action === 'scroll-top') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    if (action === 'copy-text') {
      const text = btn.getAttribute('data-copy-text') || '';
      const label = btn.getAttribute('data-copy-label') || 'Text';
      if (!text) return;
      void copyToClipboard(text).then((ok) =>
        showToast(ok ? `${label} copied: ${text}` : `Could not copy ${label.toLowerCase()}.`)
      );
      return;
    }
    if ((action === 'copy-summary' || action === 'share-balances') && activeTrip) {
      const balances = computeTravelerBalances(Object.values(expensesMap), Object.values(settlementsMap), activeTrip.travelers);
      const settlements = computeSimplifiedSettlements(balances);
      const total = Object.values(expensesMap).reduce((s, ex) => s + (ex.amount || 0), 0);
      const text = formatBalancesShareText(activeTrip.title, balances, settlements, total);
      void shareOrCopyText(`${activeTrip.title} — Who Paid What`, text, copyToClipboard).then((result) => {
        if (result === 'copied') showToast('Copied Who Paid What summary!');
        else if (result === 'failed') showToast('Could not share or copy.');
      });
      return;
    }
    if (action === 'share-trip-summary' && activeTrip) {
      const summary = [
        `${activeTrip.title} (${activeTrip.dateLabel})`,
        `Route: ${activeTrip.legs.map((l) => l.name).join(' → ')}`,
        ...activeTrip.bookings.map((b) => `• ${buildBookingIconLabel(b.type)}: ${b.from && b.to ? `${b.from} → ${b.to}` : b.label} (${b.date})${b.pnr ? ` · ${b.pnr}` : ''}`),
      ].join('\n');
      void shareOrCopyText(activeTrip.title, summary, copyToClipboard).then((result) => {
        if (result === 'copied') showToast('Trip summary copied!');
        else if (result === 'failed') showToast('Could not share or copy.');
      });
      return;
    }
    if (action === 'open-calendar-modal' && activeTrip) {
      closeManagedModal(document.getElementById('share-export-modal'));
      const specs = buildCalendarSpecs();
      const preview = document.getElementById('cal-preview-list');
      if (preview) {
        preview.innerHTML = specs
          .map(
            (ev) =>
              '<div class="cal-preview-row">' +
                `<span>${escapeHtml(ev.summary)}</span>` +
                `<a href="${escapeHtml(buildGoogleCalendarUrl(ev))}" target="_blank" rel="noopener noreferrer" class="btn btn-sm">Google</a>` +
              '</div>'
          )
          .join('');
      }
      openManagedModal(document.getElementById('calendar-export-modal'));
      return;
    }
    if (action === 'close-calendar-modal') {
      closeManagedModal(document.getElementById('calendar-export-modal'));
      return;
    }
    if (action === 'download-ics' && activeTrip) {
      const specs = buildCalendarSpecs();
      const ics = buildIcsCalendarText(specs, {
        calendarName: activeTrip.calendarName,
        prodId: activeTrip.calendarProdId,
        uidPrefix: activeTrip.calendarUidPrefix,
      });
      downloadFile(ics, `${activeTrip.id}.ics`, 'text/calendar;charset=utf-8');
      closeManagedModal(document.getElementById('calendar-export-modal'));
      showToast('Downloaded .ics calendar file.');
      return;
    }
    if (action === 'open-manage-members') {
      openManageMembersModal();
      return;
    }
    if (action === 'open-conflicts') {
      openGroupTab('conflicts');
      return;
    }
    if (action === 'open-incoming-invites') {
      openGroupTab('members');
      window.setTimeout(() => {
        document.getElementById('cloud-incoming-invites-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 60);
      return;
    }
    if (action === 'open-sync-sheet') {
      openGroupTab('members');
      return;
    }
    if (action === 'close-sync-sheet') {
      const errEl = document.getElementById('cloud-invite-error');
      if (errEl) {
        errEl.textContent = '';
        errEl.classList.add('is-hidden');
      }
      const joinErrEl = document.getElementById('cloud-join-error');
      if (joinErrEl) {
        joinErrEl.textContent = '';
        joinErrEl.classList.add('is-hidden');
      }
      groupPanelOpenWithoutTrip = false;
      renderHeader();
      return;
    }
    if (action === 'cloud-sync-now') {
      if (!cloudSync) return;
      void cloudSync.flushOutboxNow().then((res) => {
        if (res.merged === 0 && res.queuedForReview === 0 && res.remaining === 0) {
          showToast('Everything is already synced.');
        } else {
          const parts: string[] = [];
          if (res.merged > 0) parts.push(`${res.merged} merged`);
          if (res.queuedForReview > 0) parts.push(`${res.queuedForReview} sent for review`);
          if (res.remaining > 0) parts.push(`${res.remaining} still queued`);
          showToast(`Sync: ${parts.join(' · ')}`);
        }
        renderGroupUI();
      });
      return;
    }
    if (action === 'conflict-accept' || action === 'conflict-reject' || action === 'conflict-keep-both') {
      const reqId = btn.getAttribute('data-id') || '';
      if (!reqId || !cloudSync) return;
      const noteEl = document.getElementById(`conflict-note-${reqId}`) as HTMLInputElement | null;
      const note = noteEl?.value || '';
      const run =
        action === 'conflict-accept'
          ? cloudSync.acceptChangeRequest(reqId, note)
          : action === 'conflict-reject'
            ? cloudSync.rejectChangeRequest(reqId, note)
            : cloudSync.resolveConflictKeepBoth(reqId, note);
      void run.then((res) => {
        if (res.ok) {
          showToast(
            action === 'conflict-accept'
              ? 'Change accepted and applied.'
              : action === 'conflict-reject'
                ? 'Change rejected.'
                : 'Kept both versions.'
          );
        } else {
          showToast(res.error || 'Could not resolve conflict.');
        }
      });
      return;
    }
    if (action === 'conflict-withdraw') {
      const reqId = btn.getAttribute('data-id') || '';
      if (!reqId || !cloudSync) return;
      void cloudSync.cancelChangeRequest(reqId).then((res) => {
        showToast(res.ok ? 'Proposal withdrawn.' : res.error || 'Could not withdraw proposal.');
      });
      return;
    }
    if (action === 'export-offline-updates') {
      const bundle = cloudSync?.exportOfflineUpdatesBundle();
      if (!bundle) {
        showToast('No queued offline updates to export.');
        return;
      }
      downloadFile(
        JSON.stringify(bundle, null, 2),
        `${bundle.tripCode.toLowerCase()}-updates.tpg-updates.json`,
        'application/json;charset=utf-8'
      );
      showToast(`Exported ${bundle.ops.length} offline update${bundle.ops.length === 1 ? '' : 's'}. Send to the trip owner.`);
      return;
    }
    if (action === 'confirm-offline-import') {
      if (!pendingOfflineImportBundle || !cloudSync) return;
      const bundle = pendingOfflineImportBundle;
      pendingOfflineImportBundle = null;
      renderOfflineSyncUI(latestCloudStatus);
      void cloudSync
        .importOfflineUpdatesBundle(bundle)
        .then((res) => {
          showToast(
            `Imported: ${res.merged} merged · ${res.conflicts} awaiting review${res.skippedDuplicates ? ` · ${res.skippedDuplicates} duplicates skipped` : ''}`
          );
          renderGroupUI();
          if (res.conflicts > 0) switchGroupSubTab('conflicts');
        })
        .catch((err: unknown) => {
          const errEl = document.getElementById('offline-import-error');
          if (errEl) {
            errEl.textContent = err instanceof Error ? err.message : 'Failed to import updates.';
            errEl.classList.remove('is-hidden');
          }
        });
      return;
    }
    if (action === 'cancel-offline-import') {
      pendingOfflineImportBundle = null;
      renderOfflineSyncUI(latestCloudStatus);
      return;
    }
    if (action === 'cloud-sign-in' || action === 'cloud-switch-account') {
      closeToolsMenu();
      if (cloudSignInBusy) return;
      void triggerGoogleSignIn(false);
      return;
    }
    if (action === 'cloud-sign-in-redirect') {
      if (cloudSignInBusy) return;
      void triggerGoogleSignIn(true);
      return;
    }
    if (action === 'cloud-sign-out') {
      closeToolsMenu();
      lockLocalStateForSignOut();
      void cloudSync?.signOutUser().then(() => {
        showToast('Signed out — your trips are locked on this device.');
      });
      return;
    }
    if (action === 'cloud-publish-trip') {
      const trip = activeTrip;
      if (!trip) return;
      if (navigator.onLine === false) {
        showToast('Connect to the internet to sync this trip.');
        return;
      }
      const ownMeta = hubIndex.trips.find((t) => t.id === trip.id);
      if (ownMeta?.cloudCode) {
        showToast(`"${trip.title}" is already synced (${ownMeta.cloudCode}).`);
        return;
      }
      void (async () => {
        setTripSetupOverlay(
          true,
          `Syncing "${trip.title}"`,
          'Connecting to cloud sync…',
          'Please wait a moment while your trip finishes syncing before making changes.'
        );
        try {
          const s = await ensureCloudSync();
          const u = s?.getCurrentUser();
          if (!s || !u?.isGoogleVerified) {
            showToast('Sign in with Google to sync this trip to the cloud.');
            return;
          }
          setTripSetupOverlay(
            true,
            `Syncing "${trip.title}"`,
            'Syncing trip to cloud…',
            'Please wait a moment while your itinerary and checklist sync before making changes.'
          );
          try {
            const code = await s.createTripSpace(trip);
            updateTripCloudCode(storage, trip.id, code);
            updateTripOwnerUid(storage, trip.id, u.uid);
            hubIndex = loadHubIndex(storage);
            renderGroupUI();
            showToast(`Synced "${trip.title}" (${code})!`);
          } catch (err: unknown) {
            s.detachActiveTrip();
            renderGroupUI();
            const reason = err instanceof Error && err.message ? err.message.slice(0, 120) : '';
            showToast(
              `Could not sync "${trip.title}"${reason ? `: ${reason}` : ''}.`,
              { duration: 6000 }
            );
          }
        } finally {
          setTripSetupOverlay(false);
        }
      })();
      return;
    }
    if (action === 'cloud-leave-space') {
      const uid = latestCloudStatus?.uid || '';
      const code = latestCloudStatus?.tripCode || '';
      const knownHashes = Object.values(getInviteDrafts())
        .map((d) => d.inboxHash)
        .filter(Boolean);
      const isSoloDelete = Boolean(latestCloudStatus?.isOwner && (latestCloudStatus.memberCount || 0) <= 1);
      if (isSoloDelete && uid && code) {
        clearTripSentInviteDrafts(storage, uid, code);
      }
      void cloudSync?.leaveTripSpace(isSoloDelete ? knownHashes : []);
      return;
    }
    if (action === 'open-cloud-trip') {
      const code = btn.getAttribute('data-code') || '';
      if (!code) return;
      pendingAutoOpenTripOnLoad = true;
      closeManagedModal(document.getElementById('trip-switcher-modal'));
      void ensureCloudSync().then((s) => s?.switchToTripSpace(code));
      showToast(`Opening synced trip ${code}…`);
      return;
    }
    if (action === 'accept-inbox-invite') {
      const code = btn.getAttribute('data-code') || '';
      const inviteId = btn.getAttribute('data-invite-id') || undefined;
      if (!code) return;
      pendingAutoOpenTripOnLoad = true;
      (btn as HTMLButtonElement).disabled = true;
      void ensureCloudSync()
        .then((s) => s?.acceptInboxInvite(code, inviteId))
        .then((res) => {
          if (res?.ok) {
            closeManagedModal(document.getElementById('trip-switcher-modal'));
            showToast(`Joined trip ${code}!`);
          } else if (res?.error) {
            pendingAutoOpenTripOnLoad = false;
            showToast(res.error);
          } else if (!res?.ok) {
            pendingAutoOpenTripOnLoad = false;
          }
        })
        .finally(() => {
          (btn as HTMLButtonElement).disabled = false;
        });
      return;
    }
    if (action === 'decline-inbox-invite') {
      const code = btn.getAttribute('data-code') || '';
      const inviteId = btn.getAttribute('data-invite-id') || '';
      if (!code || !inviteId) return;
      (btn as HTMLButtonElement).disabled = true;
      void ensureCloudSync()
        .then((s) => s?.declineInboxInvite(code, inviteId))
        .then((res) => {
          if (res?.ok) {
            showToast(res.stale ? 'Removed expired or revoked invitation.' : 'Invitation declined.');
          } else if (res?.error) {
            showToast(res.error);
          }
        })
        .finally(() => {
          (btn as HTMLButtonElement).disabled = false;
        });
      return;
    }
    if (action === 'dismiss-inbox-invite') {
      const code = btn.getAttribute('data-code') || '';
      if (!code) return;
      void ensureCloudSync()
        .then((s) => s?.dismissInboxInvite(code))
        .then(() => showToast('Invitation dismissed.'));
      return;
    }
    if (action === 'cloud-copy-code') {
      const code = cloudSync?.getCurrentTripCode() || '';
      if (code) void copyToClipboard(code).then(() => showToast(`Copied code ${code}`));
      return;
    }
    if (action === 'cloud-copy-invite') {
      const code = cloudSync?.getCurrentTripCode() || '';
      if (code) {
        const url = `${window.location.origin}${window.location.pathname}?join=${encodeURIComponent(code)}`;
        void copyToClipboard(url).then(() =>
          showToast('Invite link copied — invite their Google email so they can confirm and join.')
        );
      }
      return;
    }
    if (action === 'copy-email-invite-link') {
      const code = btn.getAttribute('data-code') || '';
      if (code) {
        const shareUrl = buildEmailInviteUrl(window.location.origin, window.location.pathname, code);
        void copyToClipboard(shareUrl).then(() => showToast('Invite link copied — recipient confirms with Google.'));
      }
      return;
    }
    if (action === 'use-suggested-invite-email') {
      const em = normalizeInviteEmail(btn.getAttribute('data-email') || '');
      const inp = document.getElementById('cloud-invite-email-input') as HTMLInputElement | null;
      if (em && inp) {
        inp.value = em;
        inp.focus();
      }
      return;
    }
    if (action === 'resend-invite') {
      const id = btn.getAttribute('data-id') || '';
      const draft = getInviteDrafts()[id];
      if (!draft?.email) {
        showToast('Use Link to share this invite (email address only lives on the device that sent it).');
        return;
      }
      (btn as HTMLButtonElement).disabled = true;
      void ensureCloudSync()
        .then((s) => s?.resendEmailInvite(draft.email))
        .then((res) => {
          const uid = latestCloudStatus?.uid || '';
          const code = latestCloudStatus?.tripCode || '';
          if (res?.sent && uid && code) {
            saveSentInviteDraft(storage, uid, code, id, {
              ...draft,
              emailSent: true,
              emailReason: undefined,
              savedAtMs: Date.now(),
            });
            renderGroupUI();
            showToast('Invite email resent!');
          } else {
            if (uid && code && res?.reason) {
              saveSentInviteDraft(storage, uid, code, id, {
                ...draft,
                emailSent: false,
                emailReason: res.reason,
                savedAtMs: Date.now(),
              });
              renderGroupUI();
            }
            const msg = describeInviteEmailReason(res?.reason);
            showToast(msg || 'Could not resend email right now — tap Email or Link to share.', { duration: 6500 });
          }
        })
        .finally(() => {
          (btn as HTMLButtonElement).disabled = false;
        });
      return;
    }
    if (action === 'reinvite-email') {
      const id = btn.getAttribute('data-id') || '';
      const draft = getInviteDrafts()[id];
      if (!draft?.email) {
        showToast('Re-enter their email above to send a fresh invite.');
        return;
      }
      (btn as HTMLButtonElement).disabled = true;
      void ensureCloudSync()
        .then((s) => s?.createEmailInvite(draft.email))
        .then((res) => {
          const uid = latestCloudStatus?.uid || '';
          const code = latestCloudStatus?.tripCode || '';
          if (res && uid && code) {
            saveSentInviteDraft(storage, uid, code, res.inviteId, {
              email: draft.email,
              inboxHash: res.inboxHash,
              emailSent: res.emailSent === true,
              emailReason: res.emailSent ? undefined : res.emailReason,
              savedAtMs: Date.now(),
            });
            renderGroupUI();
            const warn = !res.emailSent ? describeInviteEmailReason(res.emailReason) : '';
            showToast(
              res.emailSent
                ? `Re-invited ${res.displayHint} — email sent!`
                : warn
                  ? `Re-invited ${res.displayHint} — ${warn}`
                  : `Re-invited ${res.displayHint} — added to their in-app inbox.`,
              { duration: warn ? 6500 : 4000 }
            );
          }
        })
        .catch((err: unknown) => showToast(err instanceof Error ? err.message : 'Could not re-invite.'))
        .finally(() => {
          (btn as HTMLButtonElement).disabled = false;
        });
      return;
    }
    if (action === 'revoke-invite') {
      const id = btn.getAttribute('data-id') || '';
      const draft = getInviteDrafts()[id];
      if (id) {
        void cloudSync?.revokeInvite(id, draft?.inboxHash).then(() => showToast('Invite revoked.'));
      }
      return;
    }
    if (action === 'delete-invite') {
      const id = btn.getAttribute('data-id') || '';
      const uid = latestCloudStatus?.uid || '';
      const code = latestCloudStatus?.tripCode || '';
      const draft = getInviteDrafts()[id];
      if (id) {
        if (uid && code) removeSentInviteDraft(storage, uid, code, id);
        void cloudSync?.deleteInvite(id, draft?.inboxHash).then(() => showToast('Invite removed.'));
      }
      return;
    }
    if (action === 'remove-member') {
      pendingRemoveMemberUid = btn.getAttribute('data-uid') || '';
      pendingTransferOwnerUid = '';
      renderGroupUI();
      return;
    }
    if (action === 'cancel-remove-member') {
      pendingRemoveMemberUid = '';
      renderGroupUI();
      return;
    }
    if (action === 'confirm-remove-member') {
      const uid = btn.getAttribute('data-uid') || '';
      pendingRemoveMemberUid = '';
      if (uid) {
        void cloudSync?.removeMember(uid).then(() => {
          renderGroupUI();
          renderBudgetTab();
          showToast('Member removed (history preserved as Former).');
        });
      }
      return;
    }
    if (action === 'transfer-owner') {
      pendingTransferOwnerUid = btn.getAttribute('data-uid') || '';
      pendingRemoveMemberUid = '';
      renderGroupUI();
      return;
    }
    if (action === 'cancel-transfer-owner') {
      pendingTransferOwnerUid = '';
      renderGroupUI();
      return;
    }
    if (action === 'confirm-transfer-owner') {
      const uid = btn.getAttribute('data-uid') || '';
      pendingTransferOwnerUid = '';
      if (uid) {
        const target = latestCloudStatus?.members.find((m) => m.uid === uid);
        void cloudSync?.transferOwnership(uid).then((res) => {
          if (res?.ok) {
            renderGroupUI();
            showToast(`Transferred ownership to ${target?.displayName || 'selected member'}.`);
          } else if (res?.error) {
            showToast(res.error);
          }
        });
      }
      return;
    }
    if (action === 'claim-traveler' && activeTrip) {
      const tid = btn.getAttribute('data-id') || '';
      const uid = latestCloudStatus?.uid || '';
      if (tid && uid) {
        activeTrip.travelers = activeTrip.travelers.map((t) => {
          if (t.id === tid) return { ...t, uid, isGuest: false };
          if (t.uid === uid) return { ...t, uid: undefined, isGuest: true };
          return t;
        });
        persistPlan(false);
        if (isCloudBoundToActiveTrip()) void cloudSync!.claimTraveler(tid);
        renderGroupUI();
        renderBudgetTab();
        showToast('Linked your Google account to that traveler.');
      } else {
        showToast('Sign in with Google first to claim a traveler.');
      }
      return;
    }
    if (action === 'remove-trip-traveler' && activeTrip) {
      const tid = btn.getAttribute('data-id') || '';
      const inExpenses = Object.values(expensesMap).some(
        (ex) => ex.payers.some((p) => p.travelerId === tid) || ex.participants.some((p) => p.travelerId === tid)
      );
      const inSettlements = Object.values(settlementsMap).some(
        (st) => st.fromTravelerId === tid || st.toTravelerId === tid
      );
      if (inExpenses || inSettlements) {
        showToast('Cannot remove a traveler referenced in logged expenses or settlements.');
        return;
      }
      activeTrip.travelers = activeTrip.travelers.filter((t) => t.id !== tid);
      persistPlan();
      if (isCloudBoundToActiveTrip()) void cloudSync!.pushTravelers(activeTrip.travelers);
      renderGroupUI();
      renderBudgetTab();
      return;
    }
    if (action === 'export-json-backup' && activeTrip && progress) {
      const bundle = createBackupBundle(activeTrip, progress, expensesMap, settlementsMap);
      downloadFile(JSON.stringify(bundle, null, 2), `${activeTrip.id}-backup.json`, 'application/json');
      showToast('Downloaded JSON backup.');
      return;
    }
    if (action === 'clone-trip-template' && activeTrip) {
      const currentUid = latestCloudStatus?.signedIn && latestCloudStatus?.isGoogleVerified ? latestCloudStatus.uid : '';
      const cloned = cloneTripAsTemplate(activeTrip);
      saveTripPlan(storage, cloned, undefined, currentUid || undefined);
      setActiveTripId(storage, cloned.id);
      hubIndex = loadHubIndex(storage);
      activeTrip = cloned;
      progress = loadTripProgress(storage, cloned);
      expensesMap = {};
      settlementsMap = {};
      saveTripProgress(storage, cloned.id, progress);
      closeManagedModal(document.getElementById('share-export-modal'));
      renderAll();
      showToast(`Cloned "${cloned.title}" starting ${cloned.startDate}. Use Edit Trip to adjust dates.`);
      return;
    }
    if (action === 'export-vault-enc' && activeTrip) {
      const pwInput = document.getElementById('vault-enc-passphrase') as HTMLInputElement | null;
      const passphrase = pwInput?.value || '';
      void exportTripVaultEncrypted(activeTrip.id, passphrase)
        .then((encText) => {
          downloadFile(encText, `${activeTrip!.id}.tpg-vault.enc`, 'application/json');
          if (pwInput) pwInput.value = '';
          showToast('Encrypted vault backup downloaded.');
        })
        .catch((err: unknown) => {
          showToast(err instanceof Error ? err.message : 'Could not export vault backup.');
        });
      return;
    }
    if (action === 'toggle-tools-menu') {
      const pop = document.getElementById('header-tools-popover');
      const open = !pop?.classList.contains('is-open');
      pop?.classList.toggle('is-open', open);
      document.getElementById('tools-sheet-backdrop')?.classList.toggle('is-open', open);
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      return;
    }
    if (action === 'close-tools-menu') {
      document.getElementById('header-tools-popover')?.classList.remove('is-open');
      document.getElementById('tools-sheet-backdrop')?.classList.remove('is-open');
      document.getElementById('btn-tools-menu')?.setAttribute('aria-expanded', 'false');
      return;
    }
    if (action === 'toggle-theme') {
      const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      applyThemeWithTransition(cur, btn);
      return;
    }
    if (action === 'install-pwa') {
      if (deferredInstallPrompt) {
        void deferredInstallPrompt.prompt();
        deferredInstallPrompt = null;
      } else {
        openManagedModal(document.getElementById('ios-install-modal'));
      }
      return;
    }
    if (action === 'close-ios-install') {
      closeManagedModal(document.getElementById('ios-install-modal'));
      return;
    }
    if (action === 'copy-diagnostics') {
      closeToolsMenu();
      const report = buildDiagnosticReportText({
        authSignedIn: Boolean(latestCloudStatus?.signedIn),
        syncState: latestCloudStatus?.syncState || 'idle',
        hasActiveTrip: Boolean(activeTrip),
      });
      void copyToClipboard(report)
        .then(() => showToast('Copied diagnostic log (emails, phone numbers & invite tokens scrubbed).'))
        .catch(() => showToast('Could not copy diagnostic log.'));
      return;
    }
    if (action === 'open-print-modal') {
      closeToolsMenu();
      closeManagedModal(document.getElementById('share-export-modal'));
      openManagedModal(document.getElementById('print-keepsake-modal'));
      return;
    }
    if (action === 'close-print-modal') {
      closeManagedModal(document.getElementById('print-keepsake-modal'));
      return;
    }
    if (action === 'run-keepsake-print') {
      const cheat = (document.getElementById('print-opt-cheatsheet') as HTMLInputElement | null)?.checked;
      document.body.classList.toggle('print-cheatsheet-mode', Boolean(cheat));
      document.body.classList.add('print-keepsake-active');
      closeManagedModal(document.getElementById('print-keepsake-modal'));
      setTimeout(() => window.print(), 80);
      return;
    }
    if (action === 'open-reset-modal') {
      closeToolsMenu();
      const errEl = document.getElementById('reset-data-error');
      if (errEl) {
        errEl.textContent = '';
        errEl.classList.add('is-hidden');
      }
      openManagedModal(document.getElementById('reset-data-modal'));
      return;
    }
    if (action === 'close-reset-modal') {
      const errEl = document.getElementById('reset-data-error');
      if (errEl) {
        errEl.textContent = '';
        errEl.classList.add('is-hidden');
      }
      closeManagedModal(document.getElementById('reset-data-modal'));
      return;
    }
    if (action === 'apply-reset-selection' && progress && activeTrip) {
      const checks = (document.getElementById('reset-opt-checks') as HTMLInputElement | null)?.checked;
      const amounts = (document.getElementById('reset-opt-amounts') as HTMLInputElement | null)?.checked;
      const notes = (document.getElementById('reset-opt-notes') as HTMLInputElement | null)?.checked;
      const errEl = document.getElementById('reset-data-error');
      if (!checks && !amounts && !notes) {
        if (errEl) {
          errEl.textContent = 'Select at least one item to reset.';
          errEl.classList.remove('is-hidden');
        }
        return;
      }
      if (errEl) {
        errEl.textContent = '';
        errEl.classList.add('is-hidden');
      }
      pushUndo('reset');
      if (checks) {
        progress.checkedStops = {};
        progress.checkedDayItems = {};
        progress.checkedMaster = {};
        progress.checkedPacking = {};
      }
      if (amounts) {
        expensesMap = {};
        settlementsMap = {};
        saveTripExpenses(storage, activeTrip.id, expensesMap);
        saveTripSettlements(storage, activeTrip.id, settlementsMap);
        if (isCloudBoundToActiveTrip()) {
          void cloudSync!.clearTripExpensesAndSettlements();
        }
      }
      if (notes) {
        progress.stopNotes = {};
        progress.skippedStops = {};
        progress.stopOrder = {};
      }
      persistProgress();
      closeManagedModal(document.getElementById('reset-data-modal'));
      renderAll();
      showToast('Selected data cleared.', { undoable: true });
      return;
    }
    if (action === 'undo-last') {
      performUndo();
      return;
    }
  });

  document.addEventListener('change', (e) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement | null;
    if (!el) return;

    if (el.id === 'route-map-day-select') {
      currentMapScope = el.value || 'all';
      renderRouteDirectory();
      return;
    }
    if (el.hasAttribute('data-check-type') && progress) {
      const type = el.getAttribute('data-check-type');
      const id = el.getAttribute('data-check-id') || '';
      const checked = (el as HTMLInputElement).checked;
      if (type === 'master') {
        if (checked) progress.checkedMaster[id] = true;
        else delete progress.checkedMaster[id];
      } else if (type === 'day-item') {
        if (checked) progress.checkedDayItems[id] = true;
        else delete progress.checkedDayItems[id];
      } else {
        if (checked) progress.checkedPacking[id] = true;
        else delete progress.checkedPacking[id];
      }
      persistProgress();
      renderPhaseChecklist();
      return;
    }
    if (el.id === 'vault-file-input' && activeTrip) {
      const file = (el as HTMLInputElement).files?.[0];
      if (!file) return;
      const preCheck = validateVaultInput({
        name: file.name,
        mimeType: file.type || 'application/octet-stream',
        sizeBytes: file.size,
      });
      if (preCheck) {
        showToast(preCheck);
        (el as HTMLInputElement).value = '';
        return;
      }
      void (async () => {
        try {
          const dataUrl = await fileToDataUrl(file);
          const docObj: VaultDocument = {
            id: makeSafeId('doc'),
            tripId: activeTrip!.id,
            name: file.name,
            category: inferVaultCategoryFromFilename(file.name),
            mimeType: file.type || 'application/octet-stream',
            sizeBytes: file.size,
            dataUrl,
            addedAt: Date.now(),
          };
          await saveVaultDocument(docObj);
          await refreshVaultList();
          showToast(`Saved "${file.name}" offline on this device.`);
          await extractWalletFromDoc(docObj);
          if (pendingWalletScan) {
            const refined = inferVaultCategoryFromScan(pendingWalletScan, docObj.category);
            if (refined !== docObj.category) {
              docObj.category = refined;
              await saveVaultDocument(docObj);
              await refreshVaultList();
            }
          }
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Could not save document offline.');
        }
      })();
      (el as HTMLInputElement).value = '';
      return;
    }
    if (el.id === 'ai-receipt-input') {
      const file = (el as HTMLInputElement).files?.[0];
      if (file) {
        pendingReceiptFile = file;
        const nameEl = document.getElementById('ai-receipt-name');
        if (nameEl) nameEl.textContent = file.name;
        document.getElementById('ai-receipt-meta')?.classList.add('is-visible');
      }
      return;
    }
    if (el.id === 'offline-updates-import-input') {
      const file = (el as HTMLInputElement).files?.[0];
      if (!file) return;
      const errEl = document.getElementById('offline-import-error');
      if (errEl) {
        errEl.textContent = '';
        errEl.classList.add('is-hidden');
      }
      const currentCode = latestCloudStatus?.tripCode || '';
      void file.text().then((raw) => {
        const res = parseOfflineUpdateBundle(raw, currentCode);
        if (!res.ok) {
          pendingOfflineImportBundle = null;
          if (errEl) {
            errEl.textContent = res.error;
            errEl.classList.remove('is-hidden');
          }
          renderOfflineSyncUI(latestCloudStatus);
          return;
        }
        pendingOfflineImportBundle = res.bundle;
        renderOfflineSyncUI(latestCloudStatus);
        showToast(`Loaded ${res.bundle.ops.length} update${res.bundle.ops.length === 1 ? '' : 's'} — review before applying.`);
      });
      (el as HTMLInputElement).value = '';
      return;
    }
    if (el.id === 'vault-enc-import-input') {
      const file = (el as HTMLInputElement).files?.[0];
      if (!file) return;
      if (!activeTrip) {
        showToast('Open a trip first to restore its document vault.');
        (el as HTMLInputElement).value = '';
        return;
      }
      const pwInput = document.getElementById('vault-enc-passphrase') as HTMLInputElement | null;
      const passphrase = pwInput?.value || '';
      const targetTripId = activeTrip.id;
      void file
        .text()
        .then((raw) => importTripVaultEncrypted(raw, passphrase, targetTripId))
        .then((count) => {
          if (pwInput) pwInput.value = '';
          void refreshVaultList();
          showToast(`Restored ${count} document${count === 1 ? '' : 's'} into Tickets & Documents.`);
        })
        .catch((err: unknown) => {
          showToast(err instanceof Error ? err.message : 'Could not restore encrypted vault backup.');
        })
        .finally(() => {
          (el as HTMLInputElement).value = '';
        });
      return;
    }
    if (el.id === 'json-backup-input') {
      const file = (el as HTMLInputElement).files?.[0];
      if (!file) return;
      const currentUid = latestCloudStatus?.signedIn && latestCloudStatus?.isGoogleVerified ? latestCloudStatus.uid : '';
      if (!currentUid) {
        showToast('Sign in with Google first before restoring a backup.');
        (el as HTMLInputElement).value = '';
        return;
      }
      void file.text().then((raw) => {
        const bundle = parseBackupBundle(raw);
        if (!bundle) {
          showToast('Invalid backup JSON file.');
          return;
        }
        const pruned = pruneUnreferencedGuestTravelers(
          bundle.plan.travelers,
          bundle.expenses,
          bundle.settlements
        );
        bundle.plan.travelers = pruned.travelers;
        activeTrip = bundle.plan;
        progress = bundle.progress;
        expensesMap = bundle.expenses;
        settlementsMap = bundle.settlements;
        unlockedForUid = currentUid;
        saveTripPlan(storage, activeTrip, undefined, currentUid);
        saveTripProgress(storage, activeTrip.id, progress);
        saveTripExpenses(storage, activeTrip.id, expensesMap);
        saveTripSettlements(storage, activeTrip.id, settlementsMap);
        setActiveTripId(storage, activeTrip.id);
        hubIndex = loadHubIndex(storage);
        groupPanelOpenWithoutTrip = false;
        renderAll();
        void refreshVaultList();
        showToast(
          pruned.droppedCount > 0
            ? `Restored "${activeTrip.title}" (${pruned.droppedCount} unverified guest${pruned.droppedCount === 1 ? '' : 's'} removed; referenced entries kept read-only).`
            : `Restored "${activeTrip.title}".`
        );
      });
      (el as HTMLInputElement).value = '';
      return;
    }
  });

  document.addEventListener('input', (e) => {
    const el = e.target as HTMLInputElement | null;
    if (!el) return;
    if (el.id === 'itinerary-search-input') {
      searchQuery = el.value;
      renderItinerary();
      return;
    }
    if (el.id === 'helper-jump-input') {
      renderHelperBox(el.value);
      return;
    }
    if (el.hasAttribute('data-wallet-key') && progress) {
      const key = el.getAttribute('data-wallet-key') || '';
      progress.wallet[key] = el.value.trim();
      persistProgress();
      return;
    }
    if (el.hasAttribute('data-stop-note-id') && progress) {
      const sid = el.getAttribute('data-stop-note-id') || '';
      progress.stopNotes[sid] = el.value;
      persistProgress();
      return;
    }
    if (el.id === 'island-cash-buffer' && progress) {
      progress.cashBuffer = el.value.replace(/[^0-9]/g, '');
      persistProgress();
      renderBudgetTab();
    }
  });

  document.addEventListener('submit', (e) => {
    const form = e.target as HTMLFormElement | null;
    if (!form) return;

    if (form.hasAttribute('data-ai-expense-form')) {
      e.preventDefault();
      void handleQuickExpenseSubmit();
      return;
    }
    if (form.hasAttribute('data-add-packing-form') && progress && activeTrip) {
      e.preventDefault();
      const inp = document.getElementById('packing-add-input') as HTMLInputElement | null;
      const errEl = document.getElementById('packing-add-error');
      const setErr = (msg: string) => {
        if (errEl) {
          errEl.textContent = msg;
          errEl.classList.toggle('is-hidden', !msg);
        }
        inp?.classList.toggle('is-invalid', Boolean(msg));
      };
      const text = inp?.value.trim() || '';
      if (!text) {
        setErr('Enter a checklist item before adding.');
        inp?.focus();
        return;
      }
      const dupInCustom = progress.customPacking.some(
        (c) => (c.phase || 'pre') === activeChecklistPhase && c.text.trim().toLowerCase() === text.toLowerCase()
      );
      if (dupInCustom) {
        setErr(`"${text}" is already in this phase.`);
        inp?.focus();
        return;
      }
      setErr('');
      progress.customPacking.push({ id: makeSafeId('cp'), text, phase: activeChecklistPhase });
      if (inp) inp.value = '';
      persistProgress();
      renderPhaseChecklist();
      return;
    }
    if (form.hasAttribute('data-cloud-invite-email-form')) {
      e.preventDefault();
      const emailInp = document.getElementById('cloud-invite-email-input') as HTMLInputElement | null;
      const labelInp = document.getElementById('cloud-invite-email-label') as HTMLInputElement | null;
      const submitBtn = document.getElementById('btn-cloud-invite-email') as HTMLButtonElement | null;
      const errEl = document.getElementById('cloud-invite-error');
      const setErr = (msg: string) => {
        if (errEl) {
          errEl.textContent = msg;
          errEl.classList.toggle('is-hidden', !msg);
        }
        emailInp?.setAttribute('aria-invalid', msg ? 'true' : 'false');
      };
      setErr('');
      const rawEmail = emailInp?.value.trim() || '';
      const norm = normalizeInviteEmail(rawEmail);
      const label = labelInp?.value.trim() || '';
      if (!norm) {
        setErr('Enter a valid Google email address (e.g., friend@gmail.com). Names alone cannot be verified.');
        emailInp?.focus();
        return;
      }
      const myEmail = latestCloudStatus?.email ? normalizeInviteEmail(latestCloudStatus.email) : null;
      if (myEmail && norm === myEmail) {
        setErr('You are already on this trip as a verified member.');
        emailInp?.focus();
        return;
      }
      if ((latestCloudStatus?.memberCount || 1) >= MAX_GROUP_MEMBERS) {
        setErr(`Maximum ${MAX_GROUP_MEMBERS} verified Google accounts allowed per trip.`);
        return;
      }
      if (submitBtn) submitBtn.disabled = true;
      void ensureCloudSync()
        .then((s) => {
          if (!s) throw new Error(cloudLoadErrorMsg || 'Cloud sync unavailable right now.');
          return s.createEmailInvite(norm, label);
        })
        .then((res) => {
          if (!res) return;
          const uid = latestCloudStatus?.uid || '';
          const code = latestCloudStatus?.tripCode || '';
          if (uid && code) {
            saveSentInviteDraft(storage, uid, code, res.inviteId, {
              email: norm,
              inboxHash: res.inboxHash,
              emailSent: res.emailSent === true,
              emailReason: res.emailSent ? undefined : res.emailReason,
              savedAtMs: Date.now(),
            });
            saveSuggestedEmail(storage, uid, norm);
          }
          if (emailInp) emailInp.value = '';
          if (labelInp) labelInp.value = '';
          renderGroupUI();
          const warn = !res.emailSent ? describeInviteEmailReason(res.emailReason) : '';
          showToast(
            res.emailSent
              ? `Invite email sent to ${res.displayHint} (Pending confirmation).`
              : warn
                ? `Invite pending for ${res.displayHint} — ${warn}`
                : `Invite pending for ${res.displayHint} — added to their in-app inbox. Tap Email or Link to share.`,
            { duration: warn ? 6500 : 4000 }
          );
        })
        .catch((err: unknown) => {
          setErr(err instanceof Error ? err.message : 'Could not send invite.');
          emailInp?.focus();
        })
        .finally(() => {
          if (submitBtn) submitBtn.disabled = false;
        });
      return;
    }
    if (form.hasAttribute('data-cloud-join-form')) {
      e.preventDefault();
      const inp = document.getElementById('cloud-join-input') as HTMLInputElement | null;
      const submitBtn = document.getElementById('btn-cloud-join') as HTMLButtonElement | null;
      const errEl = document.getElementById('cloud-join-error');
      const setErr = (msg: string) => {
        if (errEl) {
          errEl.textContent = msg;
          errEl.classList.toggle('is-hidden', !msg);
        }
        inp?.setAttribute('aria-invalid', msg ? 'true' : 'false');
      };
      setErr('');
      const raw = inp?.value.trim() || '';
      if (!raw) {
        setErr('Enter a trip code or paste your ?join= email invite link.');
        inp?.focus();
        return;
      }
      const prevBtnHtml = submitBtn?.innerHTML || 'Join';
      pendingAutoOpenTripOnLoad = true;
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.classList.add('is-busy');
        submitBtn.innerHTML = '<progress class="m3-spinner" aria-hidden="true"></progress><span>Joining…</span>';
      }
      void ensureCloudSync()
        .then((s) => {
          if (!s) return { ok: false, error: cloudLoadErrorMsg || 'Cloud sync unavailable right now.' };
          return s.joinTripSpace(raw);
        })
        .then((res) => {
          if (res.ok) {
            if (inp) inp.value = '';
            setErr('');
            showToast('Joined trip — opening space…');
          } else {
            pendingAutoOpenTripOnLoad = false;
            setErr(res.error || 'Could not join that trip.');
            inp?.focus();
          }
        })
        .catch(() => {
          pendingAutoOpenTripOnLoad = false;
          setErr('Could not join that trip.');
          inp?.focus();
        })
        .finally(() => {
          if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.classList.remove('is-busy');
            submitBtn.innerHTML = prevBtnHtml;
          }
        });
      return;
    }
  });

  window.addEventListener('afterprint', () => {
    document.body.classList.remove('print-keepsake-active', 'print-cheatsheet-mode');
  });

  window.addEventListener('online', () => {
    document.getElementById('offline-status-bar')?.classList.remove('is-visible');
    renderGroupUI();
    cloudSync?.flushPendingSync();
    void fetchAllLegWeather();
  });
  window.addEventListener('offline', () => {
    document.getElementById('offline-status-bar')?.classList.add('is-visible');
    renderGroupUI();
  });

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e as unknown as { prompt: () => Promise<void> };
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (tripSetupBusy) {
        e.preventDefault();
        return;
      }
      document.getElementById('header-tools-popover')?.classList.remove('is-open');
      document.getElementById('tools-sheet-backdrop')?.classList.remove('is-open');
      document.getElementById('btn-tools-menu')?.setAttribute('aria-expanded', 'false');
      ['trip-switcher-modal', 'trip-wizard-modal', 'expense-editor-modal', 'print-keepsake-modal', 'calendar-export-modal', 'share-export-modal', 'reset-data-modal', 'vault-viewer-modal', 'helper-box-modal', 'ios-install-modal'].forEach((id) => {
        const el = document.getElementById(id);
        if (el?.classList.contains('is-open')) {
          if (id === 'trip-wizard-modal') {
            wizard.close();
            return;
          }
          if (id === 'vault-viewer-modal') closeVaultViewer();
          else closeManagedModal(el);
        }
      });
      return;
    }
  });

  /* ---------- Init ---------- */
  loadWeatherCache();
  const savedTheme = storage.get(THEME_KEY) === 'dark' ? 'dark' : 'light';
  applyTheme(savedTheme);
  wireRovingTablist(document.getElementById('main-tabs-nav'));
  wireRovingTablist(document.getElementById('mobile-bottom-nav'));
  wireRovingTablist(document.querySelector('.bookings-subtabs-bar') as HTMLElement | null);
  wireRovingTablist(document.querySelector('.budget-subtabs-bar') as HTMLElement | null);
  wireRovingTablist(document.querySelector('.group-subtabs') as HTMLElement | null);

  const desktopMq = window.matchMedia('(min-width: 1024px)');
  const syncDesktopFilterDrawerAria = (): void => {
    const drawer = document.getElementById('itinerary-filter-drawer');
    if (!drawer) return;
    if (desktopMq.matches) {
      drawer.setAttribute('aria-hidden', 'false');
    } else if (!drawer.classList.contains('is-open')) {
      drawer.setAttribute('aria-hidden', 'true');
    }
  };
  syncDesktopFilterDrawerAria();
  desktopMq.addEventListener?.('change', syncDesktopFilterDrawerAria);

  // Swipe-down-to-dismiss on Options (⋯) popover and every mobile bottom sheet modal
  wireSheetSwipeDismiss(
    document.getElementById('header-tools-popover'),
    () => {
      document.getElementById('header-tools-popover')?.classList.remove('is-open');
      document.getElementById('tools-sheet-backdrop')?.classList.remove('is-open');
      document.getElementById('btn-tools-menu')?.setAttribute('aria-expanded', 'false');
    },
    { backdropEl: document.getElementById('tools-sheet-backdrop') }
  );
  [
    'trip-switcher-modal',
    'trip-wizard-modal',
    'expense-editor-modal',
    'stop-editor-modal',
    'print-keepsake-modal',
    'calendar-export-modal',
    'share-export-modal',
    'reset-data-modal',
    'vault-viewer-modal',
    'ios-install-modal',
  ].forEach((id) => {
    const backdrop = document.getElementById(id);
    const sheet = backdrop?.querySelector('.ios-install-sheet') as HTMLElement | null;
    if (!backdrop || !sheet) return;
    wireSheetSwipeDismiss(
      sheet,
      () => {
        if (id === 'trip-wizard-modal') {
          wizard.close();
          return;
        }
        if (id === 'vault-viewer-modal') {
          closeVaultViewer();
          return;
        }
        closeManagedModal(backdrop);
      },
      { backdropEl: backdrop }
    );
  });
  initSheetScrollHints();

  renderAll();
  void refreshVaultList();
  void fetchAllLegWeather();

  const params = new URLSearchParams(window.location.search);
  let redirectResume: ReturnType<typeof parseRedirectInProgress> = null;
  try {
    redirectResume = parseRedirectInProgress(window.sessionStorage.getItem(REDIRECT_IN_PROGRESS_KEY));
  } catch {
    redirectResume = null;
  }

  if (redirectResume) {
    returningFromRedirect = true;
    cloudSignInBusy = true;
    renderGroupUI();
    if (redirectResume.target === 'wizard') {
      wizard.openNew(false);
    } else {
      openGroupTab('members');
    }
    void ensureCloudSync();
  } else if (params.get('join')) {
    openGroupTab('members');
  } else if (storage.get(CLOUD_HINT_KEY) === '1') {
    void ensureCloudSync();
  } else if (navigator.onLine !== false) {
    // Preload Firebase Auth/Sync chunk in background so first-time Google Sign-In clicks fire popups synchronously
    const warmCloud = () => {
      void ensureCloudSync();
    };
    const w = window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number };
    if (typeof w.requestIdleCallback === 'function') {
      w.requestIdleCallback(warmCloud, { timeout: 1500 });
    } else {
      window.setTimeout(warmCloud, 250);
    }
  }

  if (navigator.onLine === false) {
    document.getElementById('offline-status-bar')?.classList.add('is-visible');
  }

  if ('serviceWorker' in navigator && import.meta.env.PROD) {
    navigator.serviceWorker.register('./sw.js').catch((err: unknown) => {
      recordClientError('sw_error', err instanceof Error ? err.message : String(err || 'SW register failed'), {
        code: 'sw_register_failed',
        source: 'sw.js',
      });
    });
  }
})();
