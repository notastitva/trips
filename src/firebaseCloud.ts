import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  browserLocalPersistence,
  getAuth,
  getRedirectResult,
  GoogleAuthProvider,
  onAuthStateChanged,
  setPersistence,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  type User,
} from 'firebase/auth';
import {
  Timestamp,
  arrayRemove,
  arrayUnion,
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getFirestore,
  initializeFirestore,
  limit,
  onSnapshot,
  orderBy,
  persistentLocalCache,
  persistentMultipleTabManager,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
  type Firestore,
  type Unsubscribe,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';
import {
  REDIRECT_IN_PROGRESS_KEY,
  classifyAuthError,
  createRedirectSessionDroppedError,
  parseRedirectInProgress,
  resolveFirebaseAuthDomain,
  type AuthErrorInfo,
  type AuthSignInResult,
  type RedirectResumeTarget,
} from './shared/authHelpers.ts';
import {
  buildDeviceLabel,
  evaluateDeviceLease,
  getOrCreateDeviceId,
} from './shared/deviceSession.ts';
import { recordClientError } from './shared/telemetry.ts';
import {
  INVITE_DEFAULT_TTL_MS,
  INVITE_ID_RE,
  INVITE_TOKEN_RE,
  MAX_PENDING_INVITES,
  buildEmailInviteUrl,
  computeEmailInviteId,
  computeEmailInviteTargetHash,
  computeInboxEmailHash,
  isInviteAlreadyActiveMember,
  maskEmail,
  normalizeInviteEmail,
  parseJoinInput,
  parseJoinSearch,
  sanitizeInboxInviteDoc,
  sanitizeInviteDoc,
  sanitizeInviteLabel,
  type InboxInviteRecord,
  type PendingInvitePayload,
  type TripInviteRecord,
} from './shared/invites.ts';
import {
  TRIP_CODE_RE,
  generateTripCode,
  normalizeTripCode,
  sanitizeExpenseForFirestore,
  sanitizeProgressForFirestore,
  sanitizeSettlementForFirestore,
  serializeExpenseForFirestore,
} from './shared/stateSchema.ts';
import {
  TRIP_DATA_SUBCOLLECTIONS,
  diffRecordMap,
  reassemblePlanFromSubcollections,
  reassembleProgressFromSubcollections,
  splitPlanForSubcollections,
  splitProgressForSubcollections,
  toSafeDocId,
  type CustomPackingDoc,
  type CustomStopDoc,
  type PlanEntryDoc,
  type PlanStopDoc,
  type ProgressCoreDoc,
  type ProgressFlagDoc,
  type StopNoteDoc,
  type WalletEntryDoc,
} from './shared/firestoreSubcollections.ts';
import {
  TRAVELER_COLORS,
  sanitizeTripDefinition,
  slugifyPrefix,
  type ExpenseEntry,
  type SettlementEntry,
  type Traveler,
  type TripDefinition,
  type TripProgress,
} from './shared/tripModel.ts';
import {
  buildChangeRequestId,
  clampJsonPayload,
  classifyMutation,
  safeParseJsonRecord,
  sanitizeChangeRequestDoc,
  threeWayMergeRecord,
  type ChangeRequestKind,
  type ChangeRequestRecord,
  type SyncTargetCollection,
} from './shared/syncMerge.ts';
import {
  appliedOpsStorageKey,
  buildOfflineUpdateBundle,
  clearOutbox,
  dequeueOutboxOp,
  enqueueOutboxOp,
  hasAppliedOpId,
  loadOutbox,
  makeOutboxOpId,
  recordAppliedOpId,
  type OfflineUpdateBundle,
  type OutboxOp,
} from './shared/syncOutbox.ts';
import {
  buildTripLabelLookup,
  describeProgressActivity,
  makeActivityEventId,
  sanitizeActivityEventDoc,
  scrubActivityText,
  type ActivityCategory,
  type ActivityEvent,
} from './shared/activityLog.ts';
import { CLOUD_HINT_KEY, createBrowserStorageAdapter } from './shared/tripStore.ts';

export { normalizeTripCode, sanitizeProgressForFirestore };
export type { ActivityCategory, ActivityEvent, AuthErrorInfo, AuthSignInResult, ChangeRequestRecord, OfflineUpdateBundle, OutboxOp };

const PENDING_INVITE_SESSION_KEY = 'tpg_pending_invite_redirect_v1';
const PENDING_INVITE_SESSION_TTL_MS = 10 * 60 * 1000;

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
  };
}

const effectiveAuthDomain =
  typeof window !== 'undefined'
    ? resolveFirebaseAuthDomain(
        window.location.hostname,
        window.location.protocol,
        firebaseConfig.authDomain,
        import.meta.env.VITE_SAME_ORIGIN_AUTH === 'true'
      )
    : firebaseConfig.authDomain;

const app = getApps().length
  ? getApp()
  : initializeApp({ ...firebaseConfig, authDomain: effectiveAuthDomain });

function createDb(): Firestore {
  try {
    return initializeFirestore(
      app,
      {
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager(),
        }),
      },
      firebaseConfig.firestoreDatabaseId
    );
  } catch {
    return getFirestore(app, firebaseConfig.firestoreDatabaseId);
  }
}

export const db = createDb();
export const auth = getAuth(app);
if (typeof window !== 'undefined') {
  void setPersistence(auth, browserLocalPersistence).catch(() => {
    /* Fall back to default SDK persistence if local storage is blocked */
  });
}
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
    },
    operationType,
    path,
  };
  console.error('Firestore Error:', errInfo.operationType, errInfo.path, errInfo.error);
  const redactedPath = errInfo.path
    ? errInfo.path.replace(/\/invites\/[ep]_[a-f0-9]{64}/gi, '/invites/[REDACTED]')
    : '';
  recordClientError('firestore_error', errInfo.error, {
    code: errInfo.operationType,
    source: redactedPath,
  });
  throw new Error(JSON.stringify(errInfo));
}

export interface MemberProfile {
  uid: string;
  displayName: string;
  color: string;
}

export interface AuthenticatedUserInfo {
  uid: string;
  displayName: string;
  email: string;
  photoURL: string;
  isGoogleVerified: boolean;
}

export interface CloudTripSummary {
  code: string;
  title: string;
  dateLabel: string;
  legsSummary: string;
  totalDays: number;
  travelerCount: number;
  memberCount: number;
  isOwner: boolean;
}

export interface InviteEmailDeliveryResult {
  sent: boolean;
  reason?:
    | 'not_configured'
    | 'provider_error'
    | 'sender_unverified'
    | 'ip_not_authorized'
    | 'api_key_invalid'
    | 'rate_limited'
    | 'offline'
    | 'error';
  provider?: string;
}

export interface CloudSyncStatus {
  authResolved: boolean;
  signedIn: boolean;
  uid: string;
  displayName: string;
  email: string;
  photoURL: string;
  isGoogleVerified: boolean;
  tripCode: string;
  memberCount: number;
  members: MemberProfile[];
  invites: TripInviteRecord[];
  incomingInvites: InboxInviteRecord[];
  changeRequests: ChangeRequestRecord[];
  activityEvents: ActivityEvent[];
  pendingChangeRequestCount: number;
  pendingSyncCount: number;
  outboxOps: OutboxOp[];
  failedOutboxOpIds: string[];
  hasPendingInviteLink: boolean;
  pendingInviteKind: '' | 'email';
  pendingInviteCode: string;
  tripIds: string[];
  isOwner: boolean;
  syncState: 'idle' | 'connecting' | 'synced' | 'saving' | 'offline' | 'error';
  message: string;
  authError: AuthErrorInfo | null;
  deviceSessionPaused: boolean;
  pausedByDeviceLabel: string;
  localDeviceId: string;
}

export interface CreatedEmailInvite {
  inviteId: string;
  shareUrl: string;
  displayHint: string;
  inboxHash: string;
  emailSent?: boolean;
  emailReason?: InviteEmailDeliveryResult['reason'];
}

export interface GroupCloudCallbacks {
  getLocalPlan: () => TripDefinition | null;
  getLocalProgress: () => Record<string, unknown> | null;
  getLocalExpenses: () => Record<string, ExpenseEntry>;
  getLocalSettlements: () => Record<string, SettlementEntry>;
  applyRemotePlan: (plan: TripDefinition, tripCode: string) => void;
  applyRemoteProgress: (progress: Record<string, unknown>) => void;
  applyRemoteExpenses: (expenses: Record<string, ExpenseEntry>) => void;
  applyRemoteSettlements: (settlements: Record<string, SettlementEntry>) => void;
  applyRemoteTravelers: (travelers: Traveler[]) => void;
  onStatus: (status: CloudSyncStatus) => void;
  onNotice?: (message: string) => void;
  onTripDeletedRemotely?: (tripCode: string) => void;
}

export class GroupCloudSync {
  private cb: GroupCloudCallbacks;
  private user: User | null = null;
  private activeTripCode = '';
  private creatingTripCodes = new Set<string>();
  private ownerUid = '';
  private memberUids: string[] = [];
  private memberProfiles: Record<string, { displayName: string; color: string }> = {};
  private memberProfilesLoaded = false;
  private invites: TripInviteRecord[] = [];
  private invitesLoaded = false;
  private invitesUnsub: Unsubscribe | null = null;
  private incomingInvites: InboxInviteRecord[] = [];
  private inboxLoaded = false;
  private inboxUnsub: Unsubscribe | null = null;
  private changeRequests: ChangeRequestRecord[] = [];
  private changeRequestsLoaded = false;
  private changeRequestsUnsub: Unsubscribe | null = null;
  private activityEvents: ActivityEvent[] = [];
  private activityUnsub: Unsubscribe | null = null;
  private outboxStorage = createBrowserStorageAdapter();
  private flushingOutbox = false;
  private localDeviceId = getOrCreateDeviceId();
  private localDeviceLabel = buildDeviceLabel();
  private userLeaseUnsub: Unsubscribe | null = null;
  private deviceSessionPaused = false;
  private pausedByDeviceLabel = '';
  private tripIds: string[] = [];
  private unsubs: Unsubscribe[] = [];
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastProgressDigest = '';
  private lastProgressCore: ProgressCoreDoc | null = null;
  private lastStopNotes: Record<string, StopNoteDoc> = {};
  private lastWallet: Record<string, WalletEntryDoc> = {};
  private lastCustomStops: Record<string, CustomStopDoc> = {};
  private lastCustomPacking: Record<string, CustomPackingDoc> = {};
  private lastProgressFlags: Record<string, ProgressFlagDoc> = {};
  private lastPlanDigest = '';
  private lastPlanCore: Record<string, unknown> | null = null;
  private lastPlanEntries: Record<string, PlanEntryDoc> = {};
  private lastPlanStops: Record<string, PlanStopDoc> = {};
  private knownExpenseUpdatedAt = new Map<string, number>();
  private knownExpenseDocs = new Map<string, Record<string, unknown>>();
  private knownSettlementIds = new Set<string>();
  private knownSettlementDocs = new Map<string, Record<string, unknown>>();
  private failedOutboxOpIds = new Set<string>();
  private hasSubcollectionPlan = false;
  private applyingRemote = false;
  private pendingInvite: PendingInvitePayload | null = null;
  private authResolved = false;
  private lastAuthError: AuthErrorInfo | null = null;

  private resetSubcollectionCaches(): void {
    this.lastProgressDigest = '';
    this.lastProgressCore = null;
    this.lastStopNotes = {};
    this.lastWallet = {};
    this.lastCustomStops = {};
    this.lastCustomPacking = {};
    this.lastProgressFlags = {};
    this.lastPlanDigest = '';
    this.lastPlanCore = null;
    this.lastPlanEntries = {};
    this.lastPlanStops = {};
    this.knownExpenseUpdatedAt.clear();
    this.knownExpenseDocs.clear();
    this.knownSettlementIds.clear();
    this.knownSettlementDocs.clear();
    this.failedOutboxOpIds.clear();
    this.hasSubcollectionPlan = false;
  }

  constructor(callbacks: GroupCloudCallbacks) {
    this.cb = callbacks;
    this.detectPendingJoinFromUrl();

    const redirectState = this.consumeRedirectInProgressFlag();
    let redirectSettled = !redirectState;
    if (redirectState) {
      this.emit('connecting', 'Completing Google Sign-In…');
    }

    // Properly await getRedirectResult so we never flash signed-out before token exchange finishes,
    // and surface a clear error when third-party storage partitioning silently returns null.
    void getRedirectResult(auth)
      .then((cred) => {
        redirectSettled = true;
        if (cred?.user) {
          this.authResolved = true;
          this.lastAuthError = null;
          if (this.user?.uid !== cred.user.uid) {
            void this.handleAuthChanged(cred.user);
          }
          return;
        }
        if (redirectState && !auth.currentUser) {
          const info = createRedirectSessionDroppedError();
          this.lastAuthError = info;
          this.authResolved = true;
          this.clearRedirectPendingInvite();
          recordClientError('auth_error', info.message, {
            code: info.code,
            source: 'redirect_return',
          });
          this.emit('error', info.message);
        }
      })
      .catch((err: unknown) => {
        redirectSettled = true;
        const info = classifyAuthError(err, this.getCurrentHost());
        this.lastAuthError = info;
        this.authResolved = true;
        this.clearRedirectPendingInvite();
        if (!info.isCancellation) {
          recordClientError('auth_error', info.message, { code: info.code, source: 'redirect' });
        }
        this.emit(info.isCancellation ? 'idle' : 'error', info.message);
      });

    onAuthStateChanged(auth, (u) => {
      // On redirect return, defer signed-out emission until getRedirectResult settles
      if (!u && !redirectSettled) {
        return;
      }
      this.authResolved = true;
      if (u && this.user?.uid === u.uid) return;
      void this.handleAuthChanged(u);
    });

    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') this.flushPendingSync();
      });
      window.addEventListener('pagehide', () => this.flushPendingSync());
      window.addEventListener('online', () => this.flushPendingSync());
    }
  }

  private getCurrentHost(): string {
    try {
      return typeof window !== 'undefined' ? window.location.hostname || window.location.host : '';
    } catch {
      return '';
    }
  }

  private setCloudHint(signedIn: boolean): void {
    try {
      if (signedIn) window.localStorage.setItem(CLOUD_HINT_KEY, '1');
      else window.localStorage.removeItem(CLOUD_HINT_KEY);
    } catch {
      /* ignore */
    }
  }

  private saveRedirectPendingInvite(invite: PendingInvitePayload | null): void {
    if (!invite || !TRIP_CODE_RE.test(invite.tripCode)) return;
    try {
      window.sessionStorage.setItem(
        PENDING_INVITE_SESSION_KEY,
        JSON.stringify({
          tripCode: invite.tripCode,
          savedAt: Date.now(),
        })
      );
    } catch {
      /* ignore */
    }
  }

  private consumeRedirectPendingInvite(): PendingInvitePayload | null {
    try {
      const raw = window.sessionStorage.getItem(PENDING_INVITE_SESSION_KEY);
      if (!raw) return null;
      window.sessionStorage.removeItem(PENDING_INVITE_SESSION_KEY);
      const parsed = JSON.parse(raw) as { tripCode?: unknown; savedAt?: unknown };
      const savedAt = typeof parsed.savedAt === 'number' ? parsed.savedAt : 0;
      if (!savedAt || Date.now() - savedAt > PENDING_INVITE_SESSION_TTL_MS) return null;
      const tripCode = typeof parsed.tripCode === 'string' ? normalizeTripCode(parsed.tripCode) : '';
      if (!TRIP_CODE_RE.test(tripCode)) return null;
      return { tripCode };
    } catch {
      this.clearRedirectPendingInvite();
      return null;
    }
  }

  private clearRedirectPendingInvite(): void {
    try {
      window.sessionStorage.removeItem(PENDING_INVITE_SESSION_KEY);
    } catch {
      /* ignore */
    }
  }

  private saveRedirectInProgressFlag(target: RedirectResumeTarget): void {
    try {
      window.sessionStorage.setItem(
        REDIRECT_IN_PROGRESS_KEY,
        JSON.stringify({ target, savedAt: Date.now() })
      );
    } catch {
      /* ignore */
    }
  }

  private consumeRedirectInProgressFlag() {
    try {
      const raw = window.sessionStorage.getItem(REDIRECT_IN_PROGRESS_KEY);
      if (!raw) return null;
      window.sessionStorage.removeItem(REDIRECT_IN_PROGRESS_KEY);
      return parseRedirectInProgress(raw);
    } catch {
      this.clearRedirectInProgressFlag();
      return null;
    }
  }

  private clearRedirectInProgressFlag(): void {
    try {
      window.sessionStorage.removeItem(REDIRECT_IN_PROGRESS_KEY);
    } catch {
      /* ignore */
    }
  }

  private detectPendingJoinFromUrl(): void {
    try {
      const fromQuery = parseJoinSearch(window.location.search || '');
      if (fromQuery) {
        this.pendingInvite = fromQuery;
        return;
      }
      const fromRedirect = this.consumeRedirectPendingInvite();
      if (fromRedirect) {
        this.pendingInvite = fromRedirect;
      }
    } catch {
      /* ignore */
    }
  }

  private isGoogleVerifiedUser(u: User | null): boolean {
    if (!u || !u.email || !u.emailVerified) return false;
    return u.providerData.some((p) => p.providerId === 'google.com');
  }

  public isAuthResolved(): boolean {
    return this.authResolved;
  }

  public getPendingJoinCode(): string {
    return this.pendingInvite?.tripCode || '';
  }

  public getCurrentTripCode(): string {
    return this.activeTripCode;
  }

  public getCurrentUser(): AuthenticatedUserInfo | null {
    if (!this.user) return null;
    return {
      uid: this.user.uid,
      displayName: (this.user.displayName || this.user.email || 'Traveler').slice(0, 80),
      email: this.user.email || '',
      photoURL: this.user.photoURL || '',
      isGoogleVerified: this.isGoogleVerifiedUser(this.user),
    };
  }

  public async getIdToken(): Promise<string> {
    if (!this.user) return '';
    try {
      return await this.user.getIdToken();
    } catch {
      return '';
    }
  }

  private emit(syncState: CloudSyncStatus['syncState'], message: string): void {
    const members: MemberProfile[] = this.memberUids.map((uid, idx) => ({
      uid,
      displayName: this.memberProfiles[uid]?.displayName || 'Traveler',
      color: this.memberProfiles[uid]?.color || TRAVELER_COLORS[idx % TRAVELER_COLORS.length],
    }));

    const outboxOps =
      this.user && this.activeTripCode
        ? loadOutbox(this.outboxStorage, this.user.uid, this.activeTripCode)
        : [];
    const pendingChangeRequestCount = this.changeRequests.filter((r) => r.status === 'pending').length;

    this.cb.onStatus({
      authResolved: this.authResolved,
      signedIn: Boolean(this.user),
      uid: this.user?.uid || '',
      displayName: (this.user?.displayName || this.user?.email || '').slice(0, 80),
      email: this.user?.email || '',
      photoURL: this.user?.photoURL || '',
      isGoogleVerified: this.isGoogleVerifiedUser(this.user),
      tripCode: this.activeTripCode,
      memberCount: this.memberUids.length,
      members,
      invites: this.invites,
      incomingInvites: this.incomingInvites,
      changeRequests: this.changeRequests,
      activityEvents: this.activityEvents,
      pendingChangeRequestCount,
      pendingSyncCount: outboxOps.length,
      outboxOps,
      failedOutboxOpIds: Array.from(this.failedOutboxOpIds),
      hasPendingInviteLink: Boolean(this.pendingInvite?.tripCode),
      pendingInviteKind: this.pendingInvite ? 'email' : '',
      pendingInviteCode: this.pendingInvite?.tripCode || '',
      tripIds: this.tripIds,
      isOwner: Boolean(this.user && this.ownerUid && this.ownerUid === this.user.uid),
      syncState,
      message,
      authError: this.lastAuthError,
      deviceSessionPaused: this.deviceSessionPaused,
      pausedByDeviceLabel: this.pausedByDeviceLabel,
      localDeviceId: this.localDeviceId,
    });
  }

  private cleanupUserLeaseListener(): void {
    if (this.userLeaseUnsub) {
      try {
        this.userLeaseUnsub();
      } catch {
        /* ignore */
      }
      this.userLeaseUnsub = null;
    }
  }

  private isPermissionOrNotFound(err: unknown): boolean {
    const code =
      err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
        ? (err as { code: string }).code
        : '';
    if (code === 'permission-denied' || code === 'not-found') return true;
    const msg = err instanceof Error ? err.message : String(err || '');
    return /permission[-_\s]?denied|missing or insufficient permissions|not[-_\s]?found|no document to update/i.test(msg);
  }

  /**
   * Returns 'exists' with snapshot if accessible, 'missing' if confirmed deleted or access revoked
   * (remember: firestore.rules denies `get` on tombstoned deletedTrips, surfacing permission-denied),
   * or 'unknown' on offline/transient failures so callers never falsely prune local data.
   */
  private async checkTripDocOnServer(
    code: string
  ): Promise<{ state: 'exists'; data: Record<string, unknown> } | { state: 'missing' } | { state: 'unknown' }> {
    if (!code || !TRIP_CODE_RE.test(code)) return { state: 'missing' };
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return { state: 'unknown' };
    try {
      const snap = await getDocFromServer(doc(db, 'trips', code));
      if (!snap.exists()) return { state: 'missing' };
      return { state: 'exists', data: snap.data() as Record<string, unknown> };
    } catch (err) {
      if (this.isPermissionOrNotFound(err)) return { state: 'missing' };
      return { state: 'unknown' };
    }
  }

  private async handleUnavailableTrip(code: string, message: string, updateUserDoc = true): Promise<void> {
    if (!code || !TRIP_CODE_RE.test(code) || this.creatingTripCodes.has(code)) return;
    const uid = this.user?.uid || '';
    const wasActive = this.activeTripCode === code;
    if (wasActive) {
      this.cleanupListeners();
      this.activeTripCode = '';
      this.ownerUid = '';
      this.memberUids = [];
      this.memberProfiles = {};
      this.resetSubcollectionCaches();
    }
    if (uid) {
      clearOutbox(this.outboxStorage, uid, code);
      this.outboxStorage.remove?.(appliedOpsStorageKey(code));
    }
    this.tripIds = this.tripIds.filter((c) => c !== code);
    if (updateUserDoc && uid && this.user && !this.deviceSessionPaused) {
      const isOnline = typeof navigator === 'undefined' || navigator.onLine !== false;
      if (isOnline) {
        await this.upsertUserProfile(this.activeTripCode, undefined, code).catch(() => undefined);
      }
    }
    this.cb.onTripDeletedRemotely?.(code);
    if (wasActive) {
      this.emit('idle', message);
    }
  }

  private async reconcileActiveTripBeforeResume(serverTripIds: string[] | null): Promise<string> {
    const candidate = this.activeTripCode;
    if (!candidate) return '';
    if (serverTripIds && !serverTripIds.includes(candidate)) {
      await this.handleUnavailableTrip(
        candidate,
        'This trip was deleted on another device.',
        false
      );
      return '';
    }
    const check = await this.checkTripDocOnServer(candidate);
    if (check.state === 'missing') {
      await this.handleUnavailableTrip(
        candidate,
        'This trip was deleted or is no longer accessible.',
        false
      );
      return '';
    }
    return candidate;
  }

  private attachUserLeaseListener(uid: string): void {
    this.cleanupUserLeaseListener();
    this.userLeaseUnsub = onSnapshot(
      doc(db, 'users', uid),
      (snap) => {
        if (!this.user || this.user.uid !== uid || !snap.exists()) return;
        const data = snap.data();
        const serverTripIds =
          !snap.metadata.fromCache && Array.isArray(data.tripIds)
            ? data.tripIds.filter((c): c is string => typeof c === 'string' && TRIP_CODE_RE.test(c))
            : null;
        if (serverTripIds && this.creatingTripCodes.size === 0) {
          this.tripIds = serverTripIds;
        }
        const check = evaluateDeviceLease(this.localDeviceId, {
          activeDeviceId: typeof data.activeDeviceId === 'string' ? data.activeDeviceId : '',
          activeDeviceLabel: typeof data.activeDeviceLabel === 'string' ? data.activeDeviceLabel : '',
        });
        if (check.status === 'paused_by_other') {
          if (!this.deviceSessionPaused) {
            this.deviceSessionPaused = true;
            this.pausedByDeviceLabel = check.otherDeviceLabel;
            this.cleanupListeners();
            this.emit(
              'offline',
              `Syncing paused — your account is active on ${check.otherDeviceLabel}.`
            );
            this.cb.onNotice?.(
              `Syncing paused on this device because you signed in on ${check.otherDeviceLabel}.`
            );
          }
          return;
        }
        if (this.deviceSessionPaused && check.status === 'owned') {
          this.deviceSessionPaused = false;
          this.pausedByDeviceLabel = '';
          void (async () => {
            const nextCode = await this.reconcileActiveTripBeforeResume(serverTripIds);
            if (!this.user || this.user.uid !== uid || this.deviceSessionPaused) return;
            if (nextCode) {
              this.attachTripListeners(nextCode);
              void this.flushOutboxNow();
            } else {
              this.emit('idle', 'Active on this device.');
            }
          })();
        }
      },
      () => {
        /* Transient listener errors should not interrupt offline local access */
      }
    );
  }

  public async claimDeviceSession(): Promise<{ ok: boolean; error?: string }> {
    if (!this.user || !this.isGoogleVerifiedUser(this.user)) {
      return { ok: false, error: 'Sign in with Google first.' };
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return { ok: false, error: 'Connect to the internet to switch active syncing to this device.' };
    }
    const uid = this.user.uid;
    try {
      // Pull authoritative tripIds from server BEFORE writing back so deleted trips are never resurrected
      let serverTripIds: string[] | null = null;
      try {
        const userSnap = await getDocFromServer(doc(db, 'users', uid));
        const rawTripIds = userSnap.exists() ? userSnap.data().tripIds : null;
        if (Array.isArray(rawTripIds)) {
          const fetchedTripIds = rawTripIds.filter(
            (c: unknown): c is string => typeof c === 'string' && TRIP_CODE_RE.test(c)
          );
          serverTripIds = fetchedTripIds;
          if (this.creatingTripCodes.size === 0) {
            this.tripIds = fetchedTripIds;
          }
        }
      } catch {
        /* Proceed with best available check below */
      }

      const staleCode = this.activeTripCode;
      const verifiedCode = await this.reconcileActiveTripBeforeResume(serverTripIds);
      const removedCode = staleCode && !verifiedCode ? staleCode : undefined;

      await this.upsertUserProfile(verifiedCode, undefined, removedCode, { claimDevice: true });
      this.deviceSessionPaused = false;
      this.pausedByDeviceLabel = '';
      if (verifiedCode) {
        this.attachTripListeners(verifiedCode);
        await this.flushOutboxNow();
      } else {
        this.emit('idle', removedCode ? 'Syncing resumed. Deleted trip was removed from this device.' : 'Syncing is now active on this device.');
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: this.friendlyError(err) };
    }
  }

  private cleanupInboxListener(): void {
    if (this.inboxUnsub) {
      try {
        this.inboxUnsub();
      } catch {
        /* ignore */
      }
      this.inboxUnsub = null;
    }
    this.incomingInvites = [];
    this.inboxLoaded = false;
  }

  private async attachInboxListener(): Promise<void> {
    this.cleanupInboxListener();
    if (!this.user?.email || !this.isGoogleVerifiedUser(this.user)) return;
    let inboxHash = '';
    try {
      inboxHash = await computeInboxEmailHash(this.user.email);
    } catch {
      return;
    }
    const uidAtStart = this.user.uid;
    this.inboxUnsub = onSnapshot(
      query(collection(db, 'emailInboxes', inboxHash, 'invites'), limit(25)),
      (snap) => {
        if (!this.user || this.user.uid !== uidAtStart) return;
        const prevPendingCodes = new Set(
          this.incomingInvites.filter((i) => i.status === 'pending').map((i) => i.tripCode)
        );
        const list: InboxInviteRecord[] = [];
        snap.forEach((d) => {
          const clean = sanitizeInboxInviteDoc(d.id, d.data());
          if (clean) list.push(clean);
        });
        list.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
        this.incomingInvites = list;
        if (this.inboxLoaded) {
          const newlyAdded = list.find(
            (i) => i.status === 'pending' && i.expiresAtMs > Date.now() && !prevPendingCodes.has(i.tripCode)
          );
          if (newlyAdded) {
            this.cb.onNotice?.(`${newlyAdded.ownerDisplayName} invited you to "${newlyAdded.tripTitle}"!`);
          }
        }
        this.inboxLoaded = true;
        this.emit(
          this.activeTripCode ? 'synced' : 'idle',
          this.activeTripCode
            ? `Live synced · ${this.memberUids.length || 1} ${(this.memberUids.length || 1) === 1 ? 'person' : 'people'} connected`
            : 'Signed in — check Invitations for You or start a trip.'
        );
      },
      () => {
        /* Silently detach if auth changes */
        this.cleanupInboxListener();
      }
    );
  }

  private cleanupInvitesListener(): void {
    if (this.invitesUnsub) {
      try {
        this.invitesUnsub();
      } catch {
        /* ignore */
      }
      this.invitesUnsub = null;
    }
    this.invites = [];
    this.invitesLoaded = false;
  }

  private cleanupChangeRequestsListener(): void {
    if (this.changeRequestsUnsub) {
      try {
        this.changeRequestsUnsub();
      } catch {
        /* ignore */
      }
      this.changeRequestsUnsub = null;
    }
    this.changeRequests = [];
    this.changeRequestsLoaded = false;
  }

  private cleanupActivityListener(): void {
    if (this.activityUnsub) {
      try {
        this.activityUnsub();
      } catch {
        /* ignore */
      }
      this.activityUnsub = null;
    }
    this.activityEvents = [];
  }

  private cleanupListeners(): void {
    this.cleanupInvitesListener();
    this.cleanupChangeRequestsListener();
    this.cleanupActivityListener();
    for (const unsub of this.unsubs) {
      try {
        unsub();
      } catch {
        /* ignore */
      }
    }
    this.unsubs = [];
    this.memberProfilesLoaded = false;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  /**
   * Cleanly detaches the currently active trip space without signing out or
   * interrupting the user's global /emailInboxes listener. Prevents cross-trip
   * leaks when switching to an unsynced local trip.
   */
  public detachActiveTrip(): void {
    if (!this.activeTripCode && !this.unsubs.length) return;
    this.cleanupListeners();
    this.activeTripCode = '';
    this.ownerUid = '';
    this.memberUids = [];
    this.memberProfiles = {};
    this.resetSubcollectionCaches();
    this.emit(
      'idle',
      this.user ? 'Not synced to the cloud yet. Tap Sync Trip Live to enable live sync.' : 'Signed out.'
    );
  }

  private async logActivity(
    tripCode: string,
    category: ActivityCategory,
    action: string,
    summary: string,
    detail = '',
    actorNameOverride?: string
  ): Promise<void> {
    if (!this.user || !tripCode || !TRIP_CODE_RE.test(tripCode)) return;
    if (!this.isGoogleVerifiedUser(this.user)) return;
    if (this.deviceSessionPaused) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    const cleanSummary = scrubActivityText(summary, 160);
    if (!cleanSummary) return;
    const cleanDetail = scrubActivityText(detail, 180);
    const actorName = (
      actorNameOverride ||
      this.memberProfiles[this.user.uid]?.displayName ||
      this.user.displayName ||
      this.user.email ||
      'Member'
    ).slice(0, 80);
    const eventId = makeActivityEventId();
    try {
      await setDoc(doc(db, 'trips', tripCode, 'activityLog', eventId), {
        id: eventId,
        category,
        action: action.replace(/[^a-z0-9_]/g, '_').slice(0, 48) || 'update',
        summary: cleanSummary,
        detail: cleanDetail,
        actorUid: this.user.uid,
        actorName,
        createdAt: serverTimestamp(),
      });
    } catch {
      /* History logging is best-effort and must never block the primary user action */
    }
  }

  private async handleAuthChanged(u: User | null): Promise<void> {
    this.cleanupListeners();
    this.cleanupInboxListener();
    this.cleanupUserLeaseListener();
    this.deviceSessionPaused = false;
    this.pausedByDeviceLabel = '';
    this.user = u;
    this.activeTripCode = '';
    this.ownerUid = '';
    this.memberUids = [];
    this.memberProfiles = {};
    this.resetSubcollectionCaches();
    this.setCloudHint(Boolean(u));

    if (!u) {
      this.tripIds = [];
      if (this.lastAuthError) {
        this.emit(this.lastAuthError.isCancellation ? 'idle' : 'error', this.lastAuthError.message);
        return;
      }
      this.emit(
        'idle',
        this.pendingInvite
          ? 'Sign in with your verified Google account to accept this trip invite.'
          : 'Sign in with Google to sync trips live. Only invited Google emails can join.'
      );
      return;
    }

    if (!this.isGoogleVerifiedUser(u)) {
      this.lastAuthError = {
        code: 'auth/unverified-google-required',
        message: 'Only verified Google Sign-In accounts can collaborate on Trip Spaces.',
        canRetryWithRedirect: false,
      };
      this.emit('error', this.lastAuthError.message);
      await signOut(auth);
      return;
    }

    this.lastAuthError = null;
    this.clearRedirectPendingInvite();
    this.emit('connecting', 'Connecting to your Trip Spaces…');
    void this.attachInboxListener();

    try {
      const snap = await getDoc(doc(db, 'users', u.uid));
      let savedCode = '';
      if (snap.exists()) {
        const data = snap.data();
        if (typeof data.activeTripCode === 'string' && TRIP_CODE_RE.test(data.activeTripCode)) {
          savedCode = data.activeTripCode;
        }
        if (Array.isArray(data.tripIds)) {
          this.tripIds = data.tripIds.filter((c): c is string => typeof c === 'string' && TRIP_CODE_RE.test(c));
        }
      }

      // Claim single-active-device lease when online on sign-in so any previously active device stops syncing
      const isOnline = typeof navigator === 'undefined' || navigator.onLine !== false;
      if (isOnline) {
        await this.upsertUserProfile(savedCode, undefined, undefined, { claimDevice: true });
      }
      this.attachUserLeaseListener(u.uid);

      if (this.pendingInvite) {
        const pending = this.pendingInvite;
        this.pendingInvite = null;
        await this.joinTripSpace(pending.tripCode);
        try {
          const url = new URL(window.location.href);
          url.searchParams.delete('join');
          url.hash = '';
          window.history.replaceState(null, '', url.toString());
        } catch {
          /* ignore */
        }
        return;
      }

      if (savedCode) {
        this.attachTripListeners(savedCode);
      } else {
        this.emit('idle', 'Signed in — share your trip and invite people by verified Google email.');
      }
    } catch (err) {
      this.emit('error', this.friendlyError(err));
    }
  }

  private async upsertUserProfile(
    activeTripCode: string,
    addTripCode?: string,
    removeTripCode?: string,
    opts?: { claimDevice?: boolean }
  ): Promise<void> {
    if (!this.user) return;
    const uid = this.user.uid;
    const userRef = doc(db, 'users', uid);
    const displayName = (this.user.displayName || this.user.email || 'Traveler').trim().slice(0, 80) || 'Traveler';

    try {
      const isOnline = typeof navigator === 'undefined' || navigator.onLine !== false;
      const existing = isOnline
        ? await getDocFromServer(userRef).catch(() => getDoc(userRef))
        : await getDoc(userRef);
      const nextTripIds = new Set<string>(
        existing.exists() && Array.isArray(existing.data().tripIds)
          ? existing
              .data()
              .tripIds.filter((c: unknown): c is string => typeof c === 'string' && TRIP_CODE_RE.test(c))
          : this.tripIds
      );
      if (addTripCode && TRIP_CODE_RE.test(addTripCode)) nextTripIds.add(addTripCode);
      if (removeTripCode) nextTripIds.delete(removeTripCode);
      const tripIdsArr = Array.from(nextTripIds).slice(0, 20);
      this.tripIds = tripIdsArr;

      const devicePatch = opts?.claimDevice
        ? {
            activeDeviceId: this.localDeviceId,
            activeDeviceLabel: this.localDeviceLabel,
            activeDeviceUpdatedAt: serverTimestamp(),
          }
        : {};

      if (existing.exists()) {
        await updateDoc(userRef, {
          activeTripCode,
          displayName,
          tripIds: tripIdsArr,
          ...devicePatch,
          updatedAt: serverTimestamp(),
        });
      } else {
        await setDoc(userRef, {
          uid,
          activeTripCode,
          displayName,
          tripIds: tripIdsArr,
          ...devicePatch,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `users/${uid}`);
    }
  }

  public async signIn(): Promise<AuthSignInResult> {
    try {
      this.lastAuthError = null;
      this.clearRedirectInProgressFlag();
      this.emit('connecting', 'Opening Google Sign-In…');
      // Call signInWithPopup immediately without awaiting anything prior so user activation is preserved
      const cred = await signInWithPopup(auth, googleProvider);
      if (cred?.user && this.isGoogleVerifiedUser(cred.user)) {
        this.lastAuthError = null;
        this.authResolved = true;
        if (this.user?.uid !== cred.user.uid) {
          void this.handleAuthChanged(cred.user);
        }
        return { ok: true };
      }
      const info: AuthErrorInfo = {
        code: 'auth/unverified-google-required',
        message: 'Only verified Google Sign-In accounts can plan or sync trips.',
        canRetryWithRedirect: false,
      };
      this.lastAuthError = info;
      this.emit('error', info.message);
      return { ok: false, error: info };
    } catch (err: unknown) {
      const info = classifyAuthError(err, this.getCurrentHost());
      this.lastAuthError = info;
      if (!info.isCancellation) {
        recordClientError('auth_error', info.message, { code: info.code, source: 'popup' });
      }
      this.emit(info.isCancellation ? 'idle' : 'error', info.message);
      return { ok: false, error: info };
    }
  }

  public async signInWithRedirectFlow(target: RedirectResumeTarget = 'sync'): Promise<AuthSignInResult> {
    try {
      this.lastAuthError = null;
      // Preserve single-use pending invite & resume target across the redirect reload in short-lived sessionStorage
      if (this.pendingInvite) {
        this.saveRedirectPendingInvite(this.pendingInvite);
      }
      this.saveRedirectInProgressFlag(target);
      this.emit('connecting', 'Redirecting to Google Sign-In…');
      await signInWithRedirect(auth, googleProvider);
      return { ok: true, redirected: true };
    } catch (err: unknown) {
      this.clearRedirectPendingInvite();
      this.clearRedirectInProgressFlag();
      const info = classifyAuthError(err, this.getCurrentHost());
      this.lastAuthError = info;
      if (!info.isCancellation) {
        recordClientError('auth_error', info.message, { code: info.code, source: 'redirect_start' });
      }
      this.emit(info.isCancellation ? 'idle' : 'error', info.message);
      return { ok: false, error: info };
    }
  }

  public async signOutUser(): Promise<void> {
    this.cleanupListeners();
    this.clearRedirectPendingInvite();
    this.clearRedirectInProgressFlag();
    this.tripIds = [];
    this.lastAuthError = null;
    await signOut(auth);
    this.emit('idle', 'Signed out — your trips are locked safely on this device. Sign in with Google to unlock.');
  }

  public async createTripSpace(planOverride?: TripDefinition): Promise<string> {
    if (!this.user || !this.isGoogleVerifiedUser(this.user)) {
      throw new Error('Sign in with a verified Google account first to share a trip.');
    }
    const plan = planOverride || this.cb.getLocalPlan();
    if (!plan) throw new Error('Create a trip first before starting live sync.');

    const uid = this.user.uid;
    const displayName = (this.user.displayName || this.user.email || 'Organizer').trim().slice(0, 60) || 'Organizer';
    const code = generateTripCode(slugifyPrefix(plan.title));
    this.creatingTripCodes.add(code);
    const legsSummary = plan.legs.map((l) => l.name).join(' → ').slice(0, 160);
    const myColor = TRAVELER_COLORS[0];

    this.emit('saving', 'Syncing trip to cloud…');

    try {
      const splitPlan = splitPlanForSubcollections(plan);
      const progressRaw = (this.cb.getLocalProgress() || {}) as unknown as TripProgress;
      const splitProg = splitProgressForSubcollections(progressRaw);

      // Atomic initial batch: trip meta + scalar plan core + scalar progress core
      const initBatch = writeBatch(db);
      initBatch.set(doc(db, 'trips', code), {
        ownerUid: uid,
        memberUids: [uid],
        memberProfiles: {
          [uid]: { displayName, color: myColor },
        },
        inviteCode: code,
        lastInviteId: '',
        title: plan.title.trim().slice(0, 100) || 'My Trip',
        dateLabel: plan.dateLabel.slice(0, 80),
        legsSummary,
        totalDays: plan.totalDays,
        travelerCount: Math.max(1, Math.min(20, plan.travelers.length || 1)),
        updatedBy: uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      initBatch.set(doc(db, 'trips', code, 'meta', 'plan'), {
        ...splitPlan.core,
        updatedBy: uid,
        updatedAtServer: serverTimestamp(),
      });

      initBatch.set(doc(db, 'trips', code, 'meta', 'progress'), {
        ...splitProg.core,
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });

      await initBatch.commit();

      const ops: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
      const entriesMap: Record<string, PlanEntryDoc> = {};
      for (const entry of splitPlan.entries) {
        entriesMap[entry.id] = entry;
        ops.push((b) =>
          b.set(doc(db, 'trips', code, 'planEntries', entry.id), {
            ...entry,
            updatedBy: uid,
            updatedAt: serverTimestamp(),
          })
        );
      }

      const stopsMap: Record<string, PlanStopDoc> = {};
      for (const st of splitPlan.stops) {
        stopsMap[st.id] = st;
        ops.push((b) =>
          b.set(doc(db, 'trips', code, 'planStops', st.id), {
            ...st,
            updatedBy: uid,
            updatedAt: serverTimestamp(),
          })
        );
      }

      for (const [id, note] of Object.entries(splitProg.stopNotes)) {
        ops.push((b) =>
          b.set(doc(db, 'trips', code, 'stopNotes', id), { ...note, updatedBy: uid, updatedAt: serverTimestamp() })
        );
      }
      for (const [id, entry] of Object.entries(splitProg.wallet)) {
        ops.push((b) =>
          b.set(doc(db, 'trips', code, 'wallet', id), { ...entry, updatedBy: uid, updatedAt: serverTimestamp() })
        );
      }
      for (const [id, cs] of Object.entries(splitProg.customStops)) {
        ops.push((b) =>
          b.set(doc(db, 'trips', code, 'customStops', id), { ...cs, updatedBy: uid, updatedAt: serverTimestamp() })
        );
      }
      for (const [id, cp] of Object.entries(splitProg.customPacking)) {
        ops.push((b) =>
          b.set(doc(db, 'trips', code, 'customPacking', id), { ...cp, updatedBy: uid, updatedAt: serverTimestamp() })
        );
      }
      for (const [id, fl] of Object.entries(splitProg.flags)) {
        ops.push((b) =>
          b.set(doc(db, 'trips', code, 'progressFlags', id), { ...fl, updatedBy: uid, updatedAt: serverTimestamp() })
        );
      }

      const expMap = new Map<string, number>();
      for (const exp of Object.values(this.cb.getLocalExpenses())) {
        const clean = sanitizeExpenseForFirestore(exp, plan.totalDays);
        if (!clean) continue;
        expMap.set(clean.id, clean.updatedAt);
        ops.push((b) =>
          b.set(doc(db, 'trips', code, 'expenses', clean.id), {
            ...serializeExpenseForFirestore(clean),
            createdByUid: uid,
            updatedByUid: uid,
            serverCreatedAt: serverTimestamp(),
            serverUpdatedAt: serverTimestamp(),
          })
        );
      }

      const stIds = new Set<string>();
      for (const st of Object.values(this.cb.getLocalSettlements())) {
        const clean = sanitizeSettlementForFirestore(st);
        if (!clean) continue;
        stIds.add(clean.id);
        ops.push((b) =>
          b.set(doc(db, 'trips', code, 'settlements', clean.id), {
            ...clean,
            createdByUid: uid,
            updatedByUid: uid,
            serverCreatedAt: serverTimestamp(),
            serverUpdatedAt: serverTimestamp(),
          })
        );
      }

      for (let i = 0; i < ops.length; i += 400) {
        const batch = writeBatch(db);
        for (const fn of ops.slice(i, i + 400)) fn(batch);
        await batch.commit();
      }
      this.memberProfiles[uid] = { displayName, color: myColor };
      void this.logActivity(
        code,
        'plan',
        'trip_created',
        `Created trip "${plan.title.trim().slice(0, 80) || code}"`,
        code,
        displayName
      );

      this.lastPlanCore = splitPlan.core as unknown as Record<string, unknown>;
      this.lastPlanEntries = entriesMap;
      this.lastPlanStops = stopsMap;
      this.lastPlanDigest = JSON.stringify(plan);
      this.hasSubcollectionPlan = true;
      this.lastProgressCore = splitProg.core;
      this.lastStopNotes = splitProg.stopNotes;
      this.lastWallet = splitProg.wallet;
      this.lastCustomStops = splitProg.customStops;
      this.lastCustomPacking = splitProg.customPacking;
      this.lastProgressFlags = splitProg.flags;
      this.lastProgressDigest = JSON.stringify(splitProg);
      this.knownExpenseUpdatedAt = expMap;
      this.knownSettlementIds = stIds;
    } catch (err) {
      this.creatingTripCodes.delete(code);
      handleFirestoreError(err, OperationType.CREATE, `trips/${code}`);
    }

    try {
      await this.upsertUserProfile(code, code);
      this.attachTripListeners(code);
      return code;
    } finally {
      this.creatingTripCodes.delete(code);
    }
  }

  public async sendInviteEmailViaApi(
    tripCode: string,
    toEmail: string,
    joinUrl: string
  ): Promise<InviteEmailDeliveryResult> {
    if (!this.user) return { sent: false, reason: 'error' };
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return { sent: false, reason: 'offline' };
    }
    const token = await this.getIdToken();
    if (!token) return { sent: false, reason: 'error' };
    const ownerDisplayName = (this.user.displayName || this.user.email || 'Trip Organizer').trim().slice(0, 80);
    try {
      const resp = await fetch('/api/invite-email', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          tripCode,
          toEmail,
          joinUrl,
          ownerDisplayName,
        }),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        sent?: boolean;
        reason?: InviteEmailDeliveryResult['reason'];
        provider?: string;
      };
      if (resp.ok && data.sent === true) {
        return { sent: true, ...(data.provider ? { provider: data.provider } : {}) };
      }
      return { sent: false, reason: data.reason || 'provider_error' };
    } catch {
      return { sent: false, reason: 'error' };
    }
  }

  public async createEmailInvite(
    rawEmail: string,
    rawLabel = '',
    opts?: { sendEmail?: boolean }
  ): Promise<CreatedEmailInvite> {
    if (!this.user || !this.activeTripCode || this.ownerUid !== this.user.uid) {
      throw new Error('Only the trip owner can invite collaborators.');
    }
    const email = normalizeInviteEmail(rawEmail);
    if (!email) {
      throw new Error('Enter a valid Google email address.');
    }
    if (this.user.email && email === this.user.email.trim().toLowerCase()) {
      throw new Error('You are already the owner of this trip.');
    }
    const nowMs = Date.now();
    const activePendingCount = this.invites.filter((i) => i.status === 'pending' && i.expiresAtMs > nowMs).length;
    if (activePendingCount >= MAX_PENDING_INVITES) {
      throw new Error(`Maximum of ${MAX_PENDING_INVITES} pending invites reached. Revoke an old invite first.`);
    }

    const code = this.activeTripCode;
    const targetHash = await computeEmailInviteTargetHash(code, email);
    const inviteId = `e_${targetHash}`;
    const inboxHash = await computeInboxEmailHash(email);
    const displayHint = maskEmail(email);
    const label = sanitizeInviteLabel(rawLabel);
    const expiresAt = Timestamp.fromMillis(nowMs + INVITE_DEFAULT_TTL_MS);
    const existingInvite = this.invites.find((i) => i.id === inviteId);

    if (isInviteAlreadyActiveMember(existingInvite, this.memberUids)) {
      throw new Error(`${displayHint} is already an active member of this trip.`);
    }

    let tripTitle = (this.cb.getLocalPlan()?.title || 'Trip').trim().slice(0, 100) || 'Trip';
    let dateLabel = (this.cb.getLocalPlan()?.dateLabel || '').trim().slice(0, 80);
    let ownerDisplayName =
      this.memberProfiles[this.user.uid]?.displayName?.trim().slice(0, 80) ||
      (this.user.displayName || this.user.email || 'Trip Organizer').trim().slice(0, 80) ||
      'Trip Organizer';

    try {
      const tripSnap = await getDoc(doc(db, 'trips', code));
      if (tripSnap.exists()) {
        const td = tripSnap.data();
        if (typeof td.title === 'string' && td.title.trim()) tripTitle = td.title;
        if (typeof td.dateLabel === 'string') dateLabel = td.dateLabel;
        const profs = td.memberProfiles && typeof td.memberProfiles === 'object'
          ? (td.memberProfiles as Record<string, { displayName?: string }>)
          : null;
        const profName = profs?.[this.user.uid]?.displayName;
        if (typeof profName === 'string' && profName.trim()) ownerDisplayName = profName;
      }
      const inviteRef = doc(db, 'trips', code, 'invites', inviteId);
      const inboxRef = doc(db, 'emailInboxes', inboxHash, 'invites', code);
      let remoteInvite = existingInvite || null;
      if (!remoteInvite) {
        const remoteSnap = await getDoc(inviteRef);
        if (remoteSnap.exists()) {
          remoteInvite = sanitizeInviteDoc(inviteId, remoteSnap.data());
        }
      }
      if (remoteInvite && isInviteAlreadyActiveMember(remoteInvite, this.memberUids)) {
        throw new Error(`${displayHint} is already an active member of this trip.`);
      }
      if (remoteInvite && remoteInvite.status === 'pending' && remoteInvite.expiresAtMs > nowMs) {
        throw new Error(`${displayHint} already has an active pending invite.`);
      }

      const inboxSnap = await getDoc(inboxRef).catch(() => null);
      const batch = writeBatch(db);

      if (
        remoteInvite &&
        (remoteInvite.status === 'declined' ||
          remoteInvite.status === 'revoked' ||
          (remoteInvite.status === 'pending' && remoteInvite.expiresAtMs <= nowMs))
      ) {
        batch.update(inviteRef, {
          status: 'pending',
          label: label || remoteInvite.label,
          acceptedByUid: '',
          expiresAt,
          updatedAt: serverTimestamp(),
        });
      } else {
        if (remoteInvite) {
          // Previously accepted by a removed member — delete first so rules allow a fresh create
          await deleteDoc(inviteRef);
        }
        batch.set(inviteRef, {
          id: inviteId,
          kind: 'email',
          targetHash,
          displayHint,
          label,
          status: 'pending',
          createdByUid: this.user.uid,
          acceptedByUid: '',
          createdAt: serverTimestamp(),
          expiresAt,
          updatedAt: serverTimestamp(),
        });
      }

      if (inboxSnap?.exists()) {
        const inboxStatus = String(inboxSnap.data().status || '');
        const inboxExp = inboxSnap.data().expiresAt;
        const inboxExpMs = inboxExp && typeof inboxExp.toMillis === 'function' ? inboxExp.toMillis() : 0;
        if (inboxStatus === 'declined' || inboxStatus === 'revoked' || (inboxStatus === 'pending' && inboxExpMs <= nowMs)) {
          batch.update(inboxRef, {
            status: 'pending',
            tripTitle,
            ownerDisplayName,
            dateLabel,
            expiresAt,
            updatedAt: serverTimestamp(),
          });
        } else {
          await deleteDoc(inboxRef).catch(() => undefined);
          batch.set(inboxRef, {
            tripCode: code,
            inviteId,
            tripTitle,
            ownerDisplayName,
            dateLabel,
            status: 'pending',
            createdAt: serverTimestamp(),
            expiresAt,
            updatedAt: serverTimestamp(),
          });
        }
      } else {
        batch.set(inboxRef, {
          tripCode: code,
          inviteId,
          tripTitle,
          ownerDisplayName,
          dateLabel,
          status: 'pending',
          createdAt: serverTimestamp(),
          expiresAt,
          updatedAt: serverTimestamp(),
        });
      }

      await batch.commit();
    } catch (err) {
      if (
        err instanceof Error &&
        (err.message.includes('already has an active pending invite') ||
          err.message.includes('already an active member'))
      ) {
        throw err;
      }
      handleFirestoreError(err, OperationType.CREATE, `trips/${code}/invites/[REDACTED]`);
    }

    const shareUrl =
      typeof window !== 'undefined'
        ? buildEmailInviteUrl(window.location.origin, window.location.pathname, code)
        : `?join=${encodeURIComponent(code)}`;

    let emailSent: boolean | undefined;
    let emailReason: InviteEmailDeliveryResult['reason'];
    if (opts?.sendEmail !== false) {
      const delivery = await this.sendInviteEmailViaApi(code, email, shareUrl);
      emailSent = delivery.sent;
      emailReason = delivery.reason;
    }

    void this.logActivity(
      code,
      'people',
      'invite_sent',
      `Invited ${label || displayHint}`,
      emailSent ? 'Invite email sent' : emailReason ? `In-app inbox (${emailReason})` : 'Added to in-app inbox'
    );

    return { inviteId, shareUrl, displayHint, inboxHash, emailSent, emailReason };
  }

  public async resendEmailInvite(rawEmail: string): Promise<InviteEmailDeliveryResult> {
    if (!this.user || !this.activeTripCode || this.ownerUid !== this.user.uid) {
      return { sent: false, reason: 'error' };
    }
    const email = normalizeInviteEmail(rawEmail);
    if (!email) return { sent: false, reason: 'error' };
    const code = this.activeTripCode;
    const shareUrl =
      typeof window !== 'undefined'
        ? buildEmailInviteUrl(window.location.origin, window.location.pathname, code)
        : `?join=${encodeURIComponent(code)}`;
    const delivery = await this.sendInviteEmailViaApi(code, email, shareUrl);
    void this.logActivity(
      code,
      'people',
      'invite_resent',
      `Resent invite to ${maskEmail(email)}`,
      delivery.sent ? 'Email delivered' : `Fallback: ${delivery.reason || 'failed'}`
    );
    return delivery;
  }

  public async revokeInvite(inviteId: string, inboxHash?: string): Promise<void> {
    if (!this.user || !this.activeTripCode || this.ownerUid !== this.user.uid) return;
    if (!INVITE_ID_RE.test(inviteId)) return;
    const code = this.activeTripCode;
    const hint = this.invites.find((i) => i.id === inviteId)?.displayHint || 'invitee';
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'trips', code, 'invites', inviteId), {
        status: 'revoked',
        updatedAt: serverTimestamp(),
      });
      if (inboxHash && INVITE_TOKEN_RE.test(inboxHash)) {
        const inboxRef = doc(db, 'emailInboxes', inboxHash, 'invites', code);
        const inboxSnap = await getDoc(inboxRef).catch(() => null);
        if (inboxSnap?.exists() && inboxSnap.data().status === 'pending') {
          batch.update(inboxRef, {
            status: 'revoked',
            updatedAt: serverTimestamp(),
          });
        }
      }
      await batch.commit();
      void this.logActivity(code, 'people', 'invite_revoked', `Revoked invite for ${hint}`);
    } catch (err) {
      this.emit('error', this.friendlyError(err));
    }
  }

  public async deleteInvite(inviteId: string, inboxHash?: string): Promise<void> {
    if (!this.user || !this.activeTripCode || this.ownerUid !== this.user.uid) return;
    if (!INVITE_ID_RE.test(inviteId)) return;
    const code = this.activeTripCode;
    const hint = this.invites.find((i) => i.id === inviteId)?.displayHint || 'invite';
    try {
      const batch = writeBatch(db);
      batch.delete(doc(db, 'trips', code, 'invites', inviteId));
      if (inboxHash && INVITE_TOKEN_RE.test(inboxHash)) {
        batch.delete(doc(db, 'emailInboxes', inboxHash, 'invites', code));
      }
      await batch.commit();
      void this.logActivity(code, 'people', 'invite_deleted', `Removed invite record (${hint})`);
    } catch (err) {
      this.emit('error', this.friendlyError(err));
    }
  }

  public async acceptInboxInvite(tripCode: string, expectedInviteId?: string): Promise<{ ok: boolean; error?: string }> {
    return this.joinTripSpace(tripCode, expectedInviteId);
  }

  public async declineInboxInvite(tripCode: string, inviteId: string): Promise<{ ok: boolean; stale?: boolean; error?: string }> {
    if (!this.user?.email || !this.isGoogleVerifiedUser(this.user)) {
      return { ok: false, error: 'Sign in with your verified Google account first.' };
    }
    const cleanCode = normalizeTripCode(tripCode);
    if (!TRIP_CODE_RE.test(cleanCode) || !/^e_[a-f0-9]{64}$/.test(inviteId)) {
      return { ok: false, error: 'Invalid invitation.' };
    }
    const inboxHash = await computeInboxEmailHash(this.user.email);
    const inboxRef = doc(db, 'emailInboxes', inboxHash, 'invites', cleanCode);
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'trips', cleanCode, 'invites', inviteId), {
        status: 'declined',
        updatedAt: serverTimestamp(),
      });
      batch.update(inboxRef, {
        status: 'declined',
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
      return { ok: true };
    } catch {
      // Trip invite was already revoked, expired, or deleted — remove the stale inbox card
      await deleteDoc(inboxRef).catch(() => undefined);
      return { ok: true, stale: true };
    }
  }

  public async dismissInboxInvite(tripCode: string): Promise<void> {
    if (!this.user?.email || !this.isGoogleVerifiedUser(this.user)) return;
    const cleanCode = normalizeTripCode(tripCode);
    if (!TRIP_CODE_RE.test(cleanCode)) return;
    const inboxHash = await computeInboxEmailHash(this.user.email);
    await deleteDoc(doc(db, 'emailInboxes', inboxHash, 'invites', cleanCode)).catch(() => undefined);
  }

  public async listCloudTripSummaries(extraLocalCodes: string[] = []): Promise<CloudTripSummary[]> {
    if (!this.user) return [];
    const uid = this.user.uid;
    const isOnline = typeof navigator === 'undefined' || navigator.onLine !== false;
    const knownCodes = this.tripIds.slice(0, 20);
    const knownSet = new Set(knownCodes);
    const extraClean = isOnline && !this.deviceSessionPaused
      ? Array.from(
          new Set(
            extraLocalCodes.filter(
              (c) => TRIP_CODE_RE.test(c) && !knownSet.has(c) && !this.creatingTripCodes.has(c)
            )
          )
        ).slice(0, 20)
      : [];

    if (!knownCodes.length && !extraClean.length) return [];

    const allCodes = [...knownCodes, ...extraClean];
    const results = await Promise.all(
      allCodes.map(async (code) => {
        if (this.creatingTripCodes.has(code)) return { code, state: 'unknown' as const };
        if (isOnline) {
          const check = await this.checkTripDocOnServer(code);
          return { code, ...check };
        }
        try {
          const snap = await getDoc(doc(db, 'trips', code));
          if (!snap.exists()) return { code, state: 'unknown' as const };
          return { code, state: 'exists' as const, data: snap.data() as Record<string, unknown> };
        } catch {
          return { code, state: 'unknown' as const };
        }
      })
    );

    const out: CloudTripSummary[] = [];
    const missingKnownCodes: string[] = [];
    const missingExtraCodes: string[] = [];
    for (const r of results) {
      if (r.state === 'exists') {
        if (knownSet.has(r.code)) {
          const d = r.data;
          const members = Array.isArray(d.memberUids) ? d.memberUids : [];
          out.push({
            code: r.code,
            title: typeof d.title === 'string' ? d.title : r.code,
            dateLabel: typeof d.dateLabel === 'string' ? d.dateLabel : '',
            legsSummary: typeof d.legsSummary === 'string' ? d.legsSummary : '',
            totalDays: typeof d.totalDays === 'number' ? d.totalDays : 1,
            travelerCount: typeof d.travelerCount === 'number' ? d.travelerCount : 1,
            memberCount: members.length || 1,
            isOwner: d.ownerUid === uid,
          });
        }
      } else if (r.state === 'missing' && isOnline && !this.deviceSessionPaused) {
        if (knownSet.has(r.code)) missingKnownCodes.push(r.code);
        else missingExtraCodes.push(r.code);
      }
    }

    if (missingKnownCodes.length) {
      const next = this.tripIds.filter((c) => !missingKnownCodes.includes(c));
      if (next.length !== this.tripIds.length) {
        this.tripIds = next;
        void updateDoc(doc(db, 'users', uid), {
          tripIds: next,
          updatedAt: serverTimestamp(),
        }).catch(() => undefined);
      }
    }

    for (const code of [...missingKnownCodes, ...missingExtraCodes]) {
      void this.handleUnavailableTrip(
        code,
        'This trip was deleted or is no longer accessible.',
        false
      );
    }
    return out;
  }

  public async joinTripSpace(rawInput: string, expectedInviteId?: string): Promise<{ ok: boolean; error?: string }> {
    const parsedInput = parseJoinInput(rawInput);
    const normalized = parsedInput ? parsedInput.tripCode : normalizeTripCode(rawInput);

    if (!this.user) {
      if (TRIP_CODE_RE.test(normalized)) {
        this.pendingInvite = { tripCode: normalized };
      }
      const res = await this.signIn();
      return res.ok ? { ok: true } : { ok: false, error: res.error?.message };
    }

    if (!this.isGoogleVerifiedUser(this.user)) {
      const msg = 'Only verified Google Sign-In accounts can join a Trip Space.';
      this.emit('error', msg);
      return { ok: false, error: msg };
    }

    if (!TRIP_CODE_RE.test(normalized)) {
      const msg = 'Enter a valid Trip Code (e.g., JPR-XXXXXXXXXXXX) or paste your ?join= invite link.';
      this.emit('error', msg);
      return { ok: false, error: msg };
    }

    const uid = this.user.uid;
    const userEmail = (this.user.email || '').trim().toLowerCase();
    const displayName = (this.user.displayName || userEmail || 'Traveler').trim().slice(0, 60) || 'Traveler';
    const tripRef = doc(db, 'trips', normalized);
    this.emit('connecting', `Verifying email invite for ${normalized}…`);

    let alreadyMember = false;
    try {
      const snap = await getDoc(tripRef);
      if (snap.exists()) {
        const members = snap.data().memberUids;
        if (Array.isArray(members) && members.includes(uid)) alreadyMember = true;
      }
    } catch {
      /* Expected when not yet a member — proceed to atomic invite acceptance */
    }

    let assignedColor: string = TRAVELER_COLORS[0];
    if (!alreadyMember) {
      let inviteId = '';
      let inboxHash = '';
      try {
        if (!userEmail) {
          const msg = 'A verified Google email invite is required to join this trip.';
          this.emit('error', msg);
          return { ok: false, error: msg };
        }
        inviteId = await computeEmailInviteId(normalized, userEmail);
        inboxHash = await computeInboxEmailHash(userEmail);
      } catch (err) {
        const msg = this.friendlyError(err);
        this.emit('error', msg);
        return { ok: false, error: msg };
      }

      if (expectedInviteId && expectedInviteId !== inviteId) {
        const msg = `This invitation card does not match your signed-in Google email (${maskEmail(userEmail)}) for trip ${normalized}.`;
        this.emit('error', msg);
        return { ok: false, error: msg };
      }

      const inviteRef = doc(db, 'trips', normalized, 'invites', inviteId);
      const inboxRef = doc(db, 'emailInboxes', inboxHash, 'invites', normalized);

      // Check whether the user has a matching pending inbox card so we can mark it accepted atomically
      let pendingInboxMatch = false;
      try {
        const inboxSnap = await getDoc(inboxRef);
        if (inboxSnap.exists()) {
          const idata = inboxSnap.data();
          const exp = idata.expiresAt;
          const expMs = exp && typeof exp.toMillis === 'function' ? exp.toMillis() : 0;
          if (idata.status === 'pending' && expMs > Date.now() && idata.inviteId === inviteId) {
            pendingInboxMatch = true;
          }
        }
      } catch {
        /* Proceed without inbox update — two-sided trip/invite check still protects join */
      }

      try {
        assignedColor = TRAVELER_COLORS[Math.floor(Math.random() * TRAVELER_COLORS.length)];
        // Atomic batch: Rules verify trip + invite (+ optional inbox card) together
        const batch = writeBatch(db);
        batch.update(inviteRef, {
          status: 'accepted',
          acceptedByUid: uid,
          updatedAt: serverTimestamp(),
        });
        batch.update(tripRef, {
          memberUids: arrayUnion(uid),
          [`memberProfiles.${uid}`]: {
            displayName,
            color: assignedColor,
          },
          lastInviteId: inviteId,
          updatedBy: uid,
          updatedAt: serverTimestamp(),
        });
        if (pendingInboxMatch) {
          batch.update(inboxRef, {
            status: 'accepted',
            updatedAt: serverTimestamp(),
          });
        }
        await batch.commit();
      } catch (err: unknown) {
        const rawCode =
          err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
            ? (err as { code: string }).code
            : 'unknown';
        const msg = err instanceof Error ? err.message : String(err);

        // Read-only diagnostic to surface an accurate message instead of swallowing permission errors
        let stage = 'join_batch_commit';
        let detailHint = '';
        if (/Missing or insufficient permissions/i.test(msg)) {
          try {
            const invSnap = await getDoc(inviteRef);
            if (!invSnap.exists()) {
              stage = 'invite_missing';
              detailHint = `No invite found for ${maskEmail(userEmail)} on ${normalized}.`;
            } else {
              const idata = invSnap.data();
              const st = String(idata.status || '');
              const exp = idata.expiresAt;
              const expMs = exp && typeof exp.toMillis === 'function' ? exp.toMillis() : 0;
              if (st === 'revoked') {
                stage = 'invite_revoked';
                detailHint = `This invite for ${normalized} was revoked by the owner.`;
              } else if (st === 'declined') {
                stage = 'invite_declined';
                detailHint = `This invite for ${normalized} was previously declined. Ask the owner to tap Re-invite.`;
              } else if (st === 'accepted') {
                stage = 'invite_already_accepted';
                detailHint = `This invite for ${normalized} was already accepted.`;
              } else if (expMs > 0 && expMs <= Date.now()) {
                stage = 'invite_expired';
                detailHint = `This invite for ${normalized} has expired. Ask the owner to tap Re-invite.`;
              } else {
                stage = 'trip_rule_rejected';
                detailHint = `Could not join ${normalized} (${pendingInboxMatch ? '3-way' : '2-way'} permission check failed). Share Options → Copy Diagnostic Log with the trip owner.`;
              }
            }
          } catch {
            stage = 'invite_read_denied';
            detailHint = `No active invite verified for ${maskEmail(userEmail)} on ${normalized} (expired, revoked, or different email).`;
          }
        }

        recordClientError('firestore_error', `Join failed on ${normalized} [${stage}]`, {
          code: rawCode,
          source: `joinTripSpace:${stage}`,
        });

        if (/not-found|No document to update/i.test(msg)) {
          const friendly = `No active email invite found for ${maskEmail(userEmail)} on ${normalized}. Ask the trip owner to invite your Google email.`;
          this.emit('error', friendly);
          return { ok: false, error: friendly };
        }
        if (detailHint) {
          this.emit('error', detailHint);
          return { ok: false, error: detailHint };
        }
        const friendly = this.friendlyError(err);
        this.emit('error', friendly);
        return { ok: false, error: friendly };
      }
    }

    // Verified member is already added to trips/{code}.memberUids & memberProfiles.
    // Because planEntries is owner-controlled, the owner client automatically adds the
    // verified traveler entry upon receiving the membership snapshot (or owner can run it now).
    if (!alreadyMember && this.ownerUid === uid) {
      void this.syncMissingMemberTravelers(normalized);
    }

    await this.upsertUserProfile(normalized, normalized);
    this.attachTripListeners(normalized);
    if (!alreadyMember) {
      this.memberProfiles[uid] = { displayName, color: assignedColor };
      void this.logActivity(
        normalized,
        'people',
        'member_joined',
        `${displayName} joined the trip`,
        maskEmail(userEmail),
        displayName
      );
    }
    return { ok: true };
  }

  private syncingMemberTravelers = false;

  private async syncMissingMemberTravelers(tripCode: string): Promise<void> {
    if (!this.user || this.ownerUid !== this.user.uid || this.syncingMemberTravelers) return;
    if (!this.hasSubcollectionPlan || !this.memberUids.length) return;

    const activeUidSet = new Set(this.memberUids.filter(Boolean));
    type ParsedTrDoc = { entry: PlanEntryDoc; data: Traveler };
    const byTravelerId = new Map<string, ParsedTrDoc[]>();
    const travelerDocs: ParsedTrDoc[] = [];

    for (const entry of Object.values(this.lastPlanEntries)) {
      if (entry.kind !== 'traveler') continue;
      try {
        const parsed = JSON.parse(entry.payloadJson) as Traveler;
        if (!parsed || typeof parsed !== 'object' || !parsed.name) continue;
        const tId = typeof parsed.id === 'string' && parsed.id.trim() ? parsed.id.trim() : entry.id;
        const rec: ParsedTrDoc = { entry, data: { ...parsed, id: tId } };
        travelerDocs.push(rec);
        const list = byTravelerId.get(tId) || [];
        list.push(rec);
        byTravelerId.set(tId, list);
      } catch {
        /* skip malformed legacy JSON */
      }
    }

    const batch = writeBatch(db);
    let mutations = 0;
    const nextLocalEntries: Record<string, PlanEntryDoc> = { ...this.lastPlanEntries };
    const activeMatchedUids = new Set<string>();

    // 1. Reconcile duplicates (e.g. legacy tr_<uid> vs double-prefixed tr_tr_<uid>) and stale removed UIDs
    for (const [tId, docs] of byTravelerId.entries()) {
      const sorted = docs.slice().sort((a, b) => a.entry.id.length - b.entry.id.length || (a.entry.sortOrder || 0) - (b.entry.sortOrder || 0));
      const keep = sorted[0];
      const extras = sorted.slice(1);
      const anyFormer = docs.some((d) => d.data.isFormer === true);
      const liveUid = docs.map((d) => d.data.uid).find((u) => typeof u === 'string' && activeUidSet.has(u)) || '';
      const staleRemovedUid = docs.some((d) => typeof d.data.uid === 'string' && d.data.uid && !activeUidSet.has(d.data.uid));

      let nextData: Traveler = { ...keep.data, id: tId };
      let shouldUpdate = false;

      if (liveUid) {
        activeMatchedUids.add(liveUid);
        if (nextData.isFormer || nextData.uid !== liveUid || nextData.isGuest) {
          nextData = { ...nextData, uid: liveUid, isGuest: false };
          delete nextData.isFormer;
          shouldUpdate = true;
        }
      } else if (anyFormer || staleRemovedUid) {
        if (!nextData.isFormer || nextData.uid) {
          nextData = { ...nextData, uid: undefined, isFormer: true };
          shouldUpdate = true;
        }
      }

      if (shouldUpdate) {
        const json = JSON.stringify(nextData);
        if (json.length <= 8000) {
          const updated: PlanEntryDoc = { ...keep.entry, payloadJson: json };
          batch.set(doc(db, 'trips', tripCode, 'planEntries', keep.entry.id), {
            ...updated,
            updatedBy: this.user.uid,
            updatedAt: serverTimestamp(),
          });
          nextLocalEntries[keep.entry.id] = updated;
          mutations += 1;
        }
      }

      for (const extra of extras) {
        batch.delete(doc(db, 'trips', tripCode, 'planEntries', extra.entry.id));
        delete nextLocalEntries[extra.entry.id];
        mutations += 1;
      }
    }

    // 2. Ensure every currently active memberUid has an active traveler entry (reactivating if previously Former)
    let travelerCount = byTravelerId.size;
    for (const mUid of activeUidSet) {
      if (activeMatchedUids.has(mUid)) continue;
      const canonicalId = toSafeDocId('tr', mUid);
      const existingList = byTravelerId.get(canonicalId);
      const prof = this.memberProfiles[mUid];
      if (existingList?.length) {
        const keep = existingList.slice().sort((a, b) => a.entry.id.length - b.entry.id.length)[0];
        const reactivated: Traveler = {
          ...keep.data,
          id: canonicalId,
          name: (prof?.displayName || keep.data.name || 'Traveler').trim().slice(0, 40) || 'Traveler',
          uid: mUid,
          color: prof?.color || keep.data.color || TRAVELER_COLORS[0],
          isGuest: false,
        };
        delete reactivated.isFormer;
        const json = JSON.stringify(reactivated);
        if (json.length <= 8000) {
          const entry: PlanEntryDoc = { ...keep.entry, payloadJson: json };
          batch.set(doc(db, 'trips', tripCode, 'planEntries', keep.entry.id), {
            ...entry,
            updatedBy: this.user.uid,
            updatedAt: serverTimestamp(),
          });
          nextLocalEntries[keep.entry.id] = entry;
          mutations += 1;
        }
        continue;
      }

      if (travelerCount >= 20) break;
      const traveler: Traveler = {
        id: canonicalId,
        name: (prof?.displayName || 'Traveler').trim().slice(0, 40) || 'Traveler',
        uid: mUid,
        color: prof?.color || TRAVELER_COLORS[travelerCount % TRAVELER_COLORS.length],
        isGuest: false,
      };
      const json = JSON.stringify(traveler);
      if (json.length > 8000) continue;
      const entry: PlanEntryDoc = {
        id: canonicalId,
        kind: 'traveler',
        sortOrder: travelerCount,
        payloadJson: json,
      };
      batch.set(doc(db, 'trips', tripCode, 'planEntries', canonicalId), {
        ...entry,
        updatedBy: this.user.uid,
        updatedAt: serverTimestamp(),
      });
      nextLocalEntries[canonicalId] = entry;
      travelerCount += 1;
      mutations += 1;
    }

    if (mutations === 0) return;

    this.syncingMemberTravelers = true;
    try {
      batch.update(doc(db, 'trips', tripCode), {
        travelerCount: Math.max(1, Math.min(20, travelerCount)),
        updatedBy: this.user.uid,
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
      this.lastPlanEntries = nextLocalEntries;
    } catch {
      /* Non-fatal: owner client will retry on next snapshot */
    } finally {
      this.syncingMemberTravelers = false;
    }
  }

  public async switchToTripSpace(code: string): Promise<void> {
    if (!this.user || !TRIP_CODE_RE.test(code)) return;
    await this.upsertUserProfile(code, code);
    this.attachTripListeners(code);
  }

  public async removeMember(memberUid: string): Promise<void> {
    if (!this.user || !this.activeTripCode || this.ownerUid !== this.user.uid) return;
    if (memberUid === this.ownerUid) return;
    const code = this.activeTripCode;
    const ownerUid = this.user.uid;
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'trips', code), {
        memberUids: arrayRemove(memberUid),
        [`memberProfiles.${memberUid}`]: deleteField(),
        updatedBy: ownerUid,
        updatedAt: serverTimestamp(),
      });

      const canonicalId = toSafeDocId('tr', memberUid);
      const matchedTravelerIds = new Set<string>([canonicalId]);
      const plan = this.cb.getLocalPlan();
      if (plan) {
        for (const t of plan.travelers) {
          if (t.uid === memberUid && t.id) matchedTravelerIds.add(t.id);
        }
      }

      // Update the exact existing planEntries doc(s) (never double-prefix tr_ -> tr_tr_)
      const matchingEntries: Array<{ entry: PlanEntryDoc; parsed: Traveler }> = [];
      for (const entry of Object.values(this.lastPlanEntries)) {
        if (entry.kind !== 'traveler') continue;
        try {
          const parsed = JSON.parse(entry.payloadJson) as Traveler;
          if (!parsed || typeof parsed !== 'object') continue;
          if (parsed.uid === memberUid || matchedTravelerIds.has(parsed.id) || entry.id === canonicalId) {
            matchingEntries.push({ entry, parsed });
          }
        } catch {
          /* ignore malformed entry */
        }
      }

      if (matchingEntries.length > 0) {
        matchingEntries.sort((a, b) => a.entry.id.length - b.entry.id.length);
        const keep = matchingEntries[0];
        const nextTraveler: Traveler = {
          ...keep.parsed,
          uid: undefined,
          isFormer: true,
        };
        const json = JSON.stringify(nextTraveler);
        if (json.length <= 8000) {
          batch.set(doc(db, 'trips', code, 'planEntries', keep.entry.id), {
            ...keep.entry,
            payloadJson: json,
            updatedBy: ownerUid,
            updatedAt: serverTimestamp(),
          });
        }
        for (const dup of matchingEntries.slice(1)) {
          batch.delete(doc(db, 'trips', code, 'planEntries', dup.entry.id));
        }
      } else if (plan) {
        plan.travelers.forEach((t, i) => {
          if (t.uid === memberUid) {
            const nextTraveler: Traveler = { ...t, uid: undefined, isFormer: true };
            const json = JSON.stringify(nextTraveler);
            if (json.length <= 8000) {
              const id = toSafeDocId('tr', t.id || String(i));
              batch.set(doc(db, 'trips', code, 'planEntries', id), {
                id,
                kind: 'traveler',
                sortOrder: i,
                payloadJson: json,
                updatedBy: ownerUid,
                updatedAt: serverTimestamp(),
              });
            }
          }
        });
      }

      await batch.commit();
      const removedName = this.memberProfiles[memberUid]?.displayName || 'a member';
      void this.logActivity(code, 'people', 'member_removed', `Removed ${removedName} from the trip`);
    } catch (err) {
      this.emit('error', this.friendlyError(err));
    }
  }

  public async transferOwnership(newOwnerUid: string): Promise<{ ok: boolean; error?: string }> {
    if (!this.user || !this.activeTripCode || this.ownerUid !== this.user.uid) {
      return { ok: false, error: 'Only the current trip owner can transfer ownership.' };
    }
    if (!newOwnerUid || newOwnerUid === this.ownerUid || !this.memberUids.includes(newOwnerUid)) {
      return { ok: false, error: 'Select a verified active member to transfer ownership to.' };
    }
    try {
      const code = this.activeTripCode;
      await updateDoc(doc(db, 'trips', code), {
        ownerUid: newOwnerUid,
        updatedBy: this.user.uid,
        updatedAt: serverTimestamp(),
      });
      this.ownerUid = newOwnerUid;
      const newName = this.memberProfiles[newOwnerUid]?.displayName || 'a member';
      void this.logActivity(code, 'people', 'owner_transferred', `Transferred trip ownership to ${newName}`);
      this.emit('synced', 'Trip ownership transferred.');
      return { ok: true };
    } catch (err) {
      const msg = this.friendlyError(err);
      this.emit('error', msg);
      return { ok: false, error: msg };
    }
  }

  public async leaveTripSpace(knownInboxHashes: string[] = []): Promise<void> {
    if (!this.user || !this.activeTripCode) return;
    const uid = this.user.uid;
    const code = this.activeTripCode;

    // Check server first so already-deleted/tombstoned trips never fail on missing doc or deletedTrips rule
    const serverCheck = await this.checkTripDocOnServer(code);
    if (serverCheck.state === 'missing') {
      this.cleanupListeners();
      clearOutbox(this.outboxStorage, uid, code);
      this.outboxStorage.remove?.(appliedOpsStorageKey(code));
      await this.upsertUserProfile('', undefined, code).catch(() => undefined);
      this.activeTripCode = '';
      this.ownerUid = '';
      this.memberUids = [];
      this.memberProfiles = {};
      this.resetSubcollectionCaches();
      this.emit('idle', `Trip Space ${code} was already deleted or removed.`);
      return;
    }

    const remoteOwnerUid =
      serverCheck.state === 'exists' && typeof serverCheck.data.ownerUid === 'string'
        ? serverCheck.data.ownerUid
        : this.ownerUid;
    const remoteMemberCount =
      serverCheck.state === 'exists' && Array.isArray(serverCheck.data.memberUids)
        ? serverCheck.data.memberUids.length
        : this.memberUids.length;

    if (remoteOwnerUid === uid && remoteMemberCount <= 1) {
      this.cleanupListeners();
      let alreadyGone = false;
      try {
        // Delete known emailInbox pointers BEFORE deleting the trip doc (while isTripOwner is still true)
        const cleanHashes = knownInboxHashes.filter((h) => INVITE_TOKEN_RE.test(h));
        for (let i = 0; i < cleanHashes.length; i += 400) {
          const batch = writeBatch(db);
          for (const h of cleanHashes.slice(i, i + 400)) {
            batch.delete(doc(db, 'emailInboxes', h, 'invites', code));
          }
          await batch.commit().catch(() => undefined);
        }
        // Delete all subcollections first so no private trip data is ever orphaned
        for (const sub of TRIP_DATA_SUBCOLLECTIONS) {
          const snap = await getDocs(collection(db, 'trips', code, sub));
          const refs = snap.docs.map((d) => d.ref);
          for (let i = 0; i < refs.length; i += 400) {
            const batch = writeBatch(db);
            for (const ref of refs.slice(i, i + 400)) batch.delete(ref);
            await batch.commit();
          }
        }
        const metaBatch = writeBatch(db);
        metaBatch.delete(doc(db, 'trips', code, 'meta', 'plan'));
        metaBatch.delete(doc(db, 'trips', code, 'meta', 'progress'));
        await metaBatch.commit();

        // Atomic delete + permanent tombstone so the trip code can never be recreated or hijacked
        const finalBatch = writeBatch(db);
        finalBatch.set(doc(db, 'deletedTrips', code), {
          deletedByUid: uid,
          deletedAt: serverTimestamp(),
        });
        finalBatch.delete(doc(db, 'trips', code));
        await finalBatch.commit();
      } catch (err) {
        if (this.isPermissionOrNotFound(err)) {
          const recheck = await this.checkTripDocOnServer(code);
          if (recheck.state === 'missing') {
            alreadyGone = true;
          } else {
            handleFirestoreError(err, OperationType.DELETE, `trips/${code}`);
          }
        } else {
          handleFirestoreError(err, OperationType.DELETE, `trips/${code}`);
        }
      }
      clearOutbox(this.outboxStorage, uid, code);
      this.outboxStorage.remove?.(appliedOpsStorageKey(code));
      await this.upsertUserProfile('', undefined, code).catch(() => undefined);
      this.activeTripCode = '';
      this.ownerUid = '';
      this.memberUids = [];
      this.memberProfiles = {};
      this.resetSubcollectionCaches();
      this.emit(
        'idle',
        alreadyGone
          ? `Trip Space ${code} was already deleted.`
          : `Permanently deleted Trip Space ${code}. Local copy stays saved on this device.`
      );
      return;
    }

    if (remoteOwnerUid === uid) {
      this.cleanupListeners();
      await this.upsertUserProfile('');
      this.activeTripCode = '';
      this.resetSubcollectionCaches();
      this.emit('idle', 'Disconnected from this device. Shared trip stays active for other members.');
      return;
    }

    this.cleanupListeners();
    try {
      await updateDoc(doc(db, 'trips', code), {
        memberUids: arrayRemove(uid),
        [`memberProfiles.${uid}`]: deleteField(),
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      if (this.isPermissionOrNotFound(err)) {
        const recheck = await this.checkTripDocOnServer(code);
        if (recheck.state !== 'missing') {
          handleFirestoreError(err, OperationType.UPDATE, `trips/${code}`);
        }
      } else {
        handleFirestoreError(err, OperationType.UPDATE, `trips/${code}`);
      }
    }
    clearOutbox(this.outboxStorage, uid, code);
    this.outboxStorage.remove?.(appliedOpsStorageKey(code));
    await this.upsertUserProfile('', undefined, code).catch(() => undefined);
    this.activeTripCode = '';
    this.ownerUid = '';
    this.memberUids = [];
    this.memberProfiles = {};
    this.resetSubcollectionCaches();
    this.emit('idle', 'Left that shared trip.');
  }

  public async deleteOrLeaveCloudTripByCode(
    rawCode: string,
    knownInboxHashes: string[] = []
  ): Promise<{ ok: boolean; action?: 'deleted' | 'left'; error?: string }> {
    if (!this.user || !this.isGoogleVerifiedUser(this.user)) {
      return { ok: false, error: 'Sign in with Google first.' };
    }
    const code = normalizeTripCode(rawCode);
    if (!code || !TRIP_CODE_RE.test(code)) {
      return { ok: false, error: 'Invalid trip code.' };
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return { ok: false, error: 'Connect to the internet to delete or leave a cloud trip.' };
    }

    const uid = this.user.uid;
    try {
      const serverCheck = await this.checkTripDocOnServer(code);
      if (serverCheck.state === 'missing') {
        if (code === this.activeTripCode) {
          this.cleanupListeners();
          this.activeTripCode = '';
          this.ownerUid = '';
          this.memberUids = [];
          this.memberProfiles = {};
          this.resetSubcollectionCaches();
        }
        clearOutbox(this.outboxStorage, uid, code);
        this.outboxStorage.remove?.(appliedOpsStorageKey(code));
        await this.upsertUserProfile(this.activeTripCode, undefined, code).catch(() => undefined);
        this.emit(this.activeTripCode ? 'synced' : 'idle', `Trip Space ${code} was already removed.`);
        return { ok: true, action: 'left' };
      }

      if (code === this.activeTripCode) {
        const remoteOwner =
          serverCheck.state === 'exists' && typeof serverCheck.data.ownerUid === 'string'
            ? serverCheck.data.ownerUid
            : this.ownerUid;
        const remoteMembers =
          serverCheck.state === 'exists' && Array.isArray(serverCheck.data.memberUids)
            ? serverCheck.data.memberUids
            : this.memberUids;
        const wasSoloOwner = remoteOwner === uid && remoteMembers.length <= 1;
        const wasMultiOwner = remoteOwner === uid && remoteMembers.length > 1;
        if (wasMultiOwner) {
          return {
            ok: false,
            error: 'Transfer ownership to another member in Group → Members before leaving or deleting this shared trip.',
          };
        }
        await this.leaveTripSpace(knownInboxHashes);
        return { ok: true, action: wasSoloOwner ? 'deleted' : 'left' };
      }

      const data = serverCheck.state === 'exists' ? serverCheck.data : null;
      if (!data) {
        return { ok: false, error: 'Could not verify trip status on the server. Please try again.' };
      }
      const ownerUid = typeof data.ownerUid === 'string' ? data.ownerUid : '';
      const members = Array.isArray(data.memberUids)
        ? data.memberUids.filter((m): m is string => typeof m === 'string')
        : [];

      if (ownerUid === uid && members.length <= 1) {
        // Delete known emailInbox pointers BEFORE deleting the trip doc (while isTripOwner is still true)
        const cleanHashes = knownInboxHashes.filter((h) => INVITE_TOKEN_RE.test(h));
        for (let i = 0; i < cleanHashes.length; i += 400) {
          const batch = writeBatch(db);
          for (const h of cleanHashes.slice(i, i + 400)) {
            batch.delete(doc(db, 'emailInboxes', h, 'invites', code));
          }
          await batch.commit().catch(() => undefined);
        }
        for (const sub of TRIP_DATA_SUBCOLLECTIONS) {
          const snap = await getDocs(collection(db, 'trips', code, sub));
          const refs = snap.docs.map((d) => d.ref);
          for (let i = 0; i < refs.length; i += 400) {
            const batch = writeBatch(db);
            for (const ref of refs.slice(i, i + 400)) batch.delete(ref);
            await batch.commit();
          }
        }
        const metaBatch = writeBatch(db);
        metaBatch.delete(doc(db, 'trips', code, 'meta', 'plan'));
        metaBatch.delete(doc(db, 'trips', code, 'meta', 'progress'));
        await metaBatch.commit();

        const finalBatch = writeBatch(db);
        finalBatch.set(doc(db, 'deletedTrips', code), {
          deletedByUid: uid,
          deletedAt: serverTimestamp(),
        });
        finalBatch.delete(doc(db, 'trips', code));
        await finalBatch.commit();
        clearOutbox(this.outboxStorage, uid, code);
        this.outboxStorage.remove?.(appliedOpsStorageKey(code));
        await this.upsertUserProfile(this.activeTripCode, undefined, code);
        this.emit(this.activeTripCode ? 'synced' : 'idle', `Permanently deleted Trip Space ${code}.`);
        return { ok: true, action: 'deleted' };
      }

      if (ownerUid === uid) {
        return {
          ok: false,
          error: 'Transfer ownership to another member in Group → Members before deleting or leaving this shared trip.',
        };
      }

      await updateDoc(doc(db, 'trips', code), {
        memberUids: arrayRemove(uid),
        [`memberProfiles.${uid}`]: deleteField(),
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });
      clearOutbox(this.outboxStorage, uid, code);
      this.outboxStorage.remove?.(appliedOpsStorageKey(code));
      await this.upsertUserProfile(this.activeTripCode, undefined, code);
      this.emit(this.activeTripCode ? 'synced' : 'idle', `Left shared trip ${code}.`);
      return { ok: true, action: 'left' };
    } catch (err) {
      return { ok: false, error: this.friendlyError(err) };
    }
  }

  public async claimTraveler(travelerId: string): Promise<void> {
    if (!this.user || !this.activeTripCode) return;
    const plan = this.cb.getLocalPlan();
    if (!plan) return;
    const uid = this.user.uid;
    const updatedTravelers = plan.travelers.map((t) => {
      if (t.id === travelerId) return { ...t, uid, isGuest: false };
      if (t.uid === uid) return { ...t, uid: undefined, isGuest: true };
      return t;
    });
    await this.pushTravelers(updatedTravelers);
  }

  public async pushTravelers(travelers: Traveler[]): Promise<void> {
    if (!this.user || !this.activeTripCode) return;
    const uid = this.user.uid;
    const code = this.activeTripCode;
    if (this.ownerUid && this.ownerUid !== uid) {
      this.emit('error', 'Only the trip owner can edit the trip roster.');
      return;
    }
    const prevTravelerEntries: Record<string, PlanEntryDoc> = {};
    const existingDocIdByTravelerId = new Map<string, string>();
    for (const [id, entry] of Object.entries(this.lastPlanEntries)) {
      if (entry.kind !== 'traveler') continue;
      prevTravelerEntries[id] = entry;
      try {
        const parsed = JSON.parse(entry.payloadJson) as { id?: string };
        const tId = typeof parsed?.id === 'string' && parsed.id.trim() ? parsed.id.trim() : id;
        const cur = existingDocIdByTravelerId.get(tId);
        if (!cur || id.length < cur.length) existingDocIdByTravelerId.set(tId, id);
      } catch {
        /* ignore */
      }
    }
    const cleanList = travelers.slice(0, 20);
    const nextTravelerEntries: Record<string, PlanEntryDoc> = {};
    cleanList.forEach((t, i) => {
      const json = JSON.stringify(t);
      if (json.length > 8000) return;
      const id = existingDocIdByTravelerId.get(t.id) || toSafeDocId('tr', t.id || String(i));
      nextTravelerEntries[id] = {
        id,
        kind: 'traveler',
        sortOrder: i,
        payloadJson: json,
      };
    });
    const { upserts, deletes } = diffRecordMap(prevTravelerEntries, nextTravelerEntries);

    try {
      const batch = writeBatch(db);
      for (const [id, entry] of upserts) {
        batch.set(doc(db, 'trips', code, 'planEntries', id), {
          ...entry,
          updatedBy: uid,
          updatedAt: serverTimestamp(),
        });
      }
      for (const id of deletes) {
        batch.delete(doc(db, 'trips', code, 'planEntries', id));
      }
      batch.update(doc(db, 'trips', code), {
        travelerCount: Math.max(1, Math.min(20, cleanList.length || 1)),
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
      for (const id of deletes) delete this.lastPlanEntries[id];
      for (const [id, entry] of upserts) this.lastPlanEntries[id] = entry;
    } catch (err) {
      this.emit('error', this.friendlyError(err));
    }
  }

  private async verifyLeaseActiveOrPause(): Promise<boolean> {
    if (!this.user) return false;
    if (this.deviceSessionPaused) {
      this.emit(
        'offline',
        `Syncing paused — active on ${this.pausedByDeviceLabel || 'another device'}.`
      );
      return false;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return true;
    }
    try {
      const leaseSnap = await getDoc(doc(db, 'users', this.user.uid));
      if (leaseSnap.exists()) {
        const leaseData = leaseSnap.data();
        const check = evaluateDeviceLease(this.localDeviceId, {
          activeDeviceId: typeof leaseData.activeDeviceId === 'string' ? leaseData.activeDeviceId : '',
          activeDeviceLabel: typeof leaseData.activeDeviceLabel === 'string' ? leaseData.activeDeviceLabel : '',
        });
        if (check.status === 'paused_by_other') {
          this.deviceSessionPaused = true;
          this.pausedByDeviceLabel = check.otherDeviceLabel;
          this.cleanupListeners();
          this.emit('offline', `Syncing paused — your account is active on ${check.otherDeviceLabel}.`);
          this.cb.onNotice?.(
            `Syncing paused on this device because you signed in on ${check.otherDeviceLabel}.`
          );
          return false;
        }
      }
    } catch {
      /* Transient read failures should not lock out normal offline/error handling */
    }
    return true;
  }

  public async pushPlan(plan: TripDefinition): Promise<void> {
    if (!this.user || !this.activeTripCode || this.applyingRemote) return;
    if (this.deviceSessionPaused) {
      this.lastPlanDigest = '';
      this.emit(
        'offline',
        `Syncing paused — active on ${this.pausedByDeviceLabel || 'another device'}.`
      );
      return;
    }
    const digest = JSON.stringify(plan);
    if (digest === this.lastPlanDigest) return;
    const uid = this.user.uid;
    const code = this.activeTripCode;
    const isOwner = Boolean(this.ownerUid && this.ownerUid === uid);
    const splitPreview = splitPlanForSubcollections(plan);
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;

    if (!isOwner || isOffline) {
      const op: OutboxOp = {
        opId: makeOutboxOpId(),
        opType: 'upsert',
        targetCollection: 'meta/plan',
        targetDocId: 'plan',
        summary: `Update trip plan "${splitPreview.core.title}"`,
        baseValue: this.lastPlanCore ? { ...this.lastPlanCore } : null,
        proposedValue: { ...splitPreview.core } as unknown as Record<string, unknown>,
        authorUid: uid,
        authorName: (this.user.displayName || this.user.email || 'Member').slice(0, 80),
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
      };
      enqueueOutboxOp(this.outboxStorage, uid, code, op);
      if (isOffline) {
        const count = loadOutbox(this.outboxStorage, uid, code).length;
        this.emit('offline', `Offline — ${count} change${count === 1 ? '' : 's'} queued.`);
      } else {
        await this.flushOutboxNow();
      }
      return;
    }

    if (!(await this.verifyLeaseActiveOrPause())) {
      this.lastPlanDigest = '';
      return;
    }

    this.lastPlanDigest = digest;

    try {
      if (!this.lastPlanCore) {
        const metaSnap = await getDoc(doc(db, 'trips', code, 'meta', 'plan'));
        if (metaSnap.exists()) {
          this.lastPlanCore = metaSnap.data() as Record<string, unknown>;
        }
      }

      const splitPlan = splitPlanForSubcollections(plan);
      const existingTravelerDocIdById = new Map<string, string>();
      for (const [id, entry] of Object.entries(this.lastPlanEntries)) {
        if (entry.kind !== 'traveler') continue;
        try {
          const parsed = JSON.parse(entry.payloadJson) as { id?: string };
          const tId = typeof parsed?.id === 'string' && parsed.id.trim() ? parsed.id.trim() : id;
          const cur = existingTravelerDocIdById.get(tId);
          if (!cur || id.length < cur.length) existingTravelerDocIdById.set(tId, id);
        } catch {
          /* ignore */
        }
      }
      const nextEntries: Record<string, PlanEntryDoc> = {};
      for (const e of splitPlan.entries) {
        if (e.kind === 'traveler') {
          try {
            const parsed = JSON.parse(e.payloadJson) as { id?: string };
            const tId = typeof parsed?.id === 'string' && parsed.id.trim() ? parsed.id.trim() : '';
            const mappedId = tId ? existingTravelerDocIdById.get(tId) : undefined;
            if (mappedId) {
              nextEntries[mappedId] = { ...e, id: mappedId };
              continue;
            }
          } catch {
            /* ignore */
          }
        }
        nextEntries[e.id] = e;
      }
      const nextStops: Record<string, PlanStopDoc> = {};
      for (const s of splitPlan.stops) nextStops[s.id] = s;

      const entryDiff = diffRecordMap(this.lastPlanEntries, nextEntries);
      const stopDiff = diffRecordMap(this.lastPlanStops, nextStops);

      const prevCore = this.lastPlanCore && !('planPayload' in this.lastPlanCore) ? this.lastPlanCore : null;
      const coreCreatedAt = typeof prevCore?.createdAt === 'number' ? prevCore.createdAt : splitPlan.core.createdAt;
      const coreToWrite = {
        ...splitPlan.core,
        id: typeof prevCore?.id === 'string' && prevCore.id ? prevCore.id : splitPlan.core.id,
        createdAt: coreCreatedAt,
        updatedAt: Math.max(
          coreCreatedAt,
          splitPlan.core.updatedAt,
          typeof prevCore?.updatedAt === 'number' ? prevCore.updatedAt : 0
        ),
      };

      const ops: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
      ops.push((b) =>
        b.set(doc(db, 'trips', code, 'meta', 'plan'), {
          ...coreToWrite,
          updatedBy: uid,
          updatedAtServer: serverTimestamp(),
        })
      );
      ops.push((b) =>
        b.update(doc(db, 'trips', code), {
          title: splitPlan.core.title,
          dateLabel: splitPlan.core.dateLabel,
          legsSummary: plan.legs.map((l) => l.name).join(' → ').slice(0, 160),
          totalDays: splitPlan.core.totalDays,
          travelerCount: Math.max(1, Math.min(20, plan.travelers.length || 1)),
          updatedBy: uid,
          updatedAt: serverTimestamp(),
        })
      );

      for (const [id, e] of entryDiff.upserts) {
        ops.push((b) =>
          b.set(doc(db, 'trips', code, 'planEntries', id), { ...e, updatedBy: uid, updatedAt: serverTimestamp() })
        );
      }
      for (const id of entryDiff.deletes) {
        ops.push((b) => b.delete(doc(db, 'trips', code, 'planEntries', id)));
      }
      for (const [id, s] of stopDiff.upserts) {
        ops.push((b) =>
          b.set(doc(db, 'trips', code, 'planStops', id), { ...s, updatedBy: uid, updatedAt: serverTimestamp() })
        );
      }
      for (const id of stopDiff.deletes) {
        ops.push((b) => b.delete(doc(db, 'trips', code, 'planStops', id)));
      }

      for (let i = 0; i < ops.length; i += 400) {
        const batch = writeBatch(db);
        for (const fn of ops.slice(i, i + 400)) fn(batch);
        await batch.commit();
      }
      const totalStopChanges = stopDiff.upserts.length + stopDiff.deletes.length;
      const totalEntryChanges = entryDiff.upserts.length + entryDiff.deletes.length;
      let actAction = 'plan_updated';
      let actSummary = `Updated trip plan "${splitPlan.core.title}"`;
      let actDetail =
        stopDiff.upserts.length && entryDiff.upserts.length
          ? 'Itinerary & bookings updated'
          : stopDiff.upserts.length
            ? 'Itinerary stops updated'
            : entryDiff.upserts.length
              ? 'Trip details & bookings updated'
              : '';

      if (totalStopChanges === 1 && totalEntryChanges === 0) {
        if (stopDiff.upserts.length === 1) {
          const [sid, s] = stopDiff.upserts[0];
          const isNew = !this.lastPlanStops[sid];
          actAction = isNew ? 'plan_stop_added' : 'plan_stop_updated';
          const dayTag = s.day > 0 ? ` (Day ${s.day})` : '';
          actSummary = `${isNew ? 'Added' : 'Updated'} stop "${s.title}"${dayTag}`;
          actDetail = s.time ? s.time : '';
        } else {
          const delId = stopDiff.deletes[0];
          const prev = this.lastPlanStops[delId];
          actAction = 'plan_stop_removed';
          actSummary = prev ? `Removed stop "${prev.title}" (Day ${prev.day})` : 'Removed a planned stop';
          actDetail = '';
        }
      } else if (totalEntryChanges === 1 && totalStopChanges === 0) {
        const entry = entryDiff.upserts[0]?.[1] || this.lastPlanEntries[entryDiff.deletes[0]];
        if (entry?.kind === 'booking' || entry?.kind === 'stay') {
          let label = '';
          try {
            const parsed = JSON.parse(entry.payloadJson) as { label?: string; title?: string };
            label = String(parsed.label || parsed.title || '').trim();
          } catch {
            /* ignore */
          }
          const kindLabel = entry.kind === 'stay' ? 'stay' : 'booking';
          const isDel = entryDiff.deletes.length === 1;
          const isNew = !isDel && !this.lastPlanEntries[entryDiff.upserts[0][0]];
          actAction = isDel ? `plan_${kindLabel}_removed` : isNew ? `plan_${kindLabel}_added` : `plan_${kindLabel}_updated`;
          actSummary = label
            ? `${isDel ? 'Removed' : isNew ? 'Added' : 'Updated'} ${kindLabel} "${label}"`
            : `${isDel ? 'Removed' : isNew ? 'Added' : 'Updated'} a ${kindLabel}`;
          actDetail = '';
        }
      }

      this.lastPlanCore = coreToWrite as unknown as Record<string, unknown>;
      this.lastPlanEntries = nextEntries;
      this.lastPlanStops = nextStops;
      this.hasSubcollectionPlan = true;
      void this.logActivity(code, 'plan', actAction, actSummary, actDetail);
    } catch (err) {
      this.lastPlanDigest = '';
      this.emit('error', this.friendlyError(err));
    }
  }

  public async proposePlanStopChange(
    plan: TripDefinition,
    stopId: string
  ): Promise<'submitted' | 'queued' | 'ignored'> {
    if (!this.user || !this.activeTripCode) return 'ignored';
    const uid = this.user.uid;
    const code = this.activeTripCode;
    const splitPlan = splitPlanForSubcollections(plan);
    const nextStop = splitPlan.stops.find((s) => s.id === stopId);
    if (!nextStop) return 'ignored';
    const prevStop = this.lastPlanStops[stopId] || null;
    const op: OutboxOp = {
      opId: makeOutboxOpId(),
      opType: 'upsert',
      targetCollection: 'planStops',
      targetDocId: stopId,
      summary: `Edit stop "${nextStop.title}"`,
      baseValue: prevStop ? ({ ...prevStop } as unknown as Record<string, unknown>) : null,
      proposedValue: { ...nextStop } as unknown as Record<string, unknown>,
      authorUid: uid,
      authorName: (this.user.displayName || this.user.email || 'Collaborator').slice(0, 80),
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    };
    enqueueOutboxOp(this.outboxStorage, uid, code, op);
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    if (isOffline || this.deviceSessionPaused) {
      const count = loadOutbox(this.outboxStorage, uid, code).length;
      this.emit(
        'offline',
        this.deviceSessionPaused
          ? `Syncing paused — active on ${this.pausedByDeviceLabel || 'another device'}.`
          : `Offline — ${count} change${count === 1 ? '' : 's'} queued.`
      );
      return 'queued';
    }
    await this.flushOutboxNow();
    return 'submitted';
  }

  public async proposePlanStopDelete(
    stopId: string,
    titleHint = ''
  ): Promise<'submitted' | 'queued' | 'ignored'> {
    if (!this.user || !this.activeTripCode || !stopId) return 'ignored';
    const uid = this.user.uid;
    const code = this.activeTripCode;
    const prevStop = this.lastPlanStops[stopId] || null;
    const label = (titleHint || prevStop?.title || stopId).slice(0, 80);
    const op: OutboxOp = {
      opId: makeOutboxOpId(),
      opType: 'delete',
      targetCollection: 'planStops',
      targetDocId: stopId,
      summary: `Remove stop "${label}"`,
      baseValue: prevStop ? ({ ...prevStop } as unknown as Record<string, unknown>) : null,
      proposedValue: null,
      authorUid: uid,
      authorName: (this.user.displayName || this.user.email || 'Collaborator').slice(0, 80),
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    };
    enqueueOutboxOp(this.outboxStorage, uid, code, op);
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    if (isOffline || this.deviceSessionPaused) {
      const count = loadOutbox(this.outboxStorage, uid, code).length;
      this.emit(
        'offline',
        this.deviceSessionPaused
          ? `Syncing paused — active on ${this.pausedByDeviceLabel || 'another device'}.`
          : `Offline — ${count} change${count === 1 ? '' : 's'} queued.`
      );
      return 'queued';
    }
    await this.flushOutboxNow();
    return 'submitted';
  }

  public async pushExpense(expense: ExpenseEntry): Promise<void> {
    if (!this.user || !this.activeTripCode) return;
    const plan = this.cb.getLocalPlan();
    const clean = sanitizeExpenseForFirestore(
      { ...expense, createdByUid: expense.createdByUid || this.user.uid, updatedByUid: this.user.uid },
      plan?.totalDays || 60
    );
    if (!clean) return;
    const baseValue = this.knownExpenseDocs.get(clean.id) || null;
    const op: OutboxOp = {
      opId: makeOutboxOpId(),
      opType: 'upsert',
      targetCollection: 'expenses',
      targetDocId: clean.id,
      summary: `${baseValue ? 'Edit' : 'Add'} expense "${clean.title}" (₹${clean.amount})`,
      baseValue,
      proposedValue: { ...clean } as unknown as Record<string, unknown>,
      authorUid: this.user.uid,
      authorName: (this.user.displayName || this.user.email || 'Member').slice(0, 80),
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    };
    enqueueOutboxOp(this.outboxStorage, this.user.uid, this.activeTripCode, op);
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    if (isOffline || this.deviceSessionPaused) {
      const count = loadOutbox(this.outboxStorage, this.user.uid, this.activeTripCode).length;
      this.emit(
        'offline',
        this.deviceSessionPaused
          ? `Syncing paused — active on ${this.pausedByDeviceLabel || 'another device'}.`
          : `Offline — ${count} change${count === 1 ? '' : 's'} queued and will sync when reconnected.`
      );
      return;
    }
    await this.flushOutboxNow();
  }

  public async deleteExpense(expenseId: string): Promise<void> {
    if (!this.user || !this.activeTripCode || !expenseId) return;
    const baseValue = this.knownExpenseDocs.get(expenseId) || null;
    const label = typeof baseValue?.title === 'string' && baseValue.title ? baseValue.title : expenseId;
    const op: OutboxOp = {
      opId: makeOutboxOpId(),
      opType: 'delete',
      targetCollection: 'expenses',
      targetDocId: expenseId,
      summary: `Delete expense "${label}"`,
      baseValue,
      proposedValue: null,
      authorUid: this.user.uid,
      authorName: (this.user.displayName || this.user.email || 'Member').slice(0, 80),
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    };
    enqueueOutboxOp(this.outboxStorage, this.user.uid, this.activeTripCode, op);
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    if (isOffline || this.deviceSessionPaused) {
      const count = loadOutbox(this.outboxStorage, this.user.uid, this.activeTripCode).length;
      this.emit(
        'offline',
        this.deviceSessionPaused
          ? `Syncing paused — active on ${this.pausedByDeviceLabel || 'another device'}.`
          : `Offline — ${count} change${count === 1 ? '' : 's'} queued and will sync when reconnected.`
      );
      return;
    }
    await this.flushOutboxNow();
  }

  public async pushSettlement(settlement: SettlementEntry): Promise<void> {
    if (!this.user || !this.activeTripCode) return;
    const clean = sanitizeSettlementForFirestore({
      ...settlement,
      createdByUid: settlement.createdByUid || this.user.uid,
      updatedByUid: this.user.uid,
    });
    if (!clean) return;
    const baseValue = this.knownSettlementDocs.get(clean.id) || null;
    const plan = this.cb.getLocalPlan();
    const fromName = plan?.travelers.find((t) => t.id === clean.fromTravelerId)?.name || '';
    const toName = plan?.travelers.find((t) => t.id === clean.toTravelerId)?.name || '';
    const pairLabel = fromName && toName ? ` ${fromName} → ${toName}` : '';
    const op: OutboxOp = {
      opId: makeOutboxOpId(),
      opType: 'upsert',
      targetCollection: 'settlements',
      targetDocId: clean.id,
      summary: `${baseValue ? 'Updated' : 'Recorded'}${pairLabel} settlement (₹${clean.amount.toLocaleString('en-IN')})`,
      baseValue,
      proposedValue: { ...clean } as unknown as Record<string, unknown>,
      authorUid: this.user.uid,
      authorName: (this.user.displayName || this.user.email || 'Member').slice(0, 80),
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    };
    enqueueOutboxOp(this.outboxStorage, this.user.uid, this.activeTripCode, op);
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    if (isOffline || this.deviceSessionPaused) {
      const count = loadOutbox(this.outboxStorage, this.user.uid, this.activeTripCode).length;
      this.emit(
        'offline',
        this.deviceSessionPaused
          ? `Syncing paused — active on ${this.pausedByDeviceLabel || 'another device'}.`
          : `Offline — ${count} change${count === 1 ? '' : 's'} queued and will sync when reconnected.`
      );
      return;
    }
    await this.flushOutboxNow();
  }

  public async deleteSettlement(settlementId: string): Promise<void> {
    if (!this.user || !this.activeTripCode || !settlementId) return;
    const baseValue = this.knownSettlementDocs.get(settlementId) || null;
    const op: OutboxOp = {
      opId: makeOutboxOpId(),
      opType: 'delete',
      targetCollection: 'settlements',
      targetDocId: settlementId,
      summary: `Undo settlement`,
      baseValue,
      proposedValue: null,
      authorUid: this.user.uid,
      authorName: (this.user.displayName || this.user.email || 'Member').slice(0, 80),
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    };
    enqueueOutboxOp(this.outboxStorage, this.user.uid, this.activeTripCode, op);
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    if (isOffline || this.deviceSessionPaused) {
      const count = loadOutbox(this.outboxStorage, this.user.uid, this.activeTripCode).length;
      this.emit(
        'offline',
        this.deviceSessionPaused
          ? `Syncing paused — active on ${this.pausedByDeviceLabel || 'another device'}.`
          : `Offline — ${count} change${count === 1 ? '' : 's'} queued and will sync when reconnected.`
      );
      return;
    }
    await this.flushOutboxNow();
  }

  public async clearTripExpensesAndSettlements(): Promise<void> {
    if (!this.user || !this.activeTripCode) return;
    if (!(await this.verifyLeaseActiveOrPause())) return;
    const code = this.activeTripCode;
    try {
      for (const sub of ['expenses', 'settlements'] as const) {
        const snap = await getDocs(collection(db, 'trips', code, sub));
        const refs = snap.docs.map((d) => d.ref);
        for (let i = 0; i < refs.length; i += 400) {
          const batch = writeBatch(db);
          for (const ref of refs.slice(i, i + 400)) batch.delete(ref);
          await batch.commit();
        }
      }
    } catch (err) {
      this.emit('error', this.friendlyError(err));
    }
  }

  public detachLocalActiveTrip(): void {
    this.cleanupListeners();
    this.activeTripCode = '';
    this.ownerUid = '';
    this.memberUids = [];
    this.resetSubcollectionCaches();
    this.emit('idle', 'Signed in — ready to plan or sync a trip.');
  }

  private emitAssembledPlan(code: string): void {
    if (!this.lastPlanCore) return;
    const assembled = reassemblePlanFromSubcollections(
      this.lastPlanCore,
      Object.values(this.lastPlanEntries),
      Object.values(this.lastPlanStops)
    );
    if (!assembled) return;
    const digest = JSON.stringify(assembled);
    if (digest === this.lastPlanDigest) return;
    this.lastPlanDigest = digest;
    this.applyingRemote = true;
    try {
      this.cb.applyRemotePlan(assembled, code);
    } finally {
      this.applyingRemote = false;
    }
  }

  private emitAssembledProgress(): void {
    const assembled = reassembleProgressFromSubcollections({
      core: this.lastProgressCore as unknown as Record<string, unknown> | null,
      stopNotes: Object.values(this.lastStopNotes),
      wallet: Object.values(this.lastWallet),
      customStops: Object.values(this.lastCustomStops),
      customPacking: Object.values(this.lastCustomPacking),
      flags: Object.values(this.lastProgressFlags),
    });
    const digest = JSON.stringify({
      core: this.lastProgressCore,
      stopNotes: this.lastStopNotes,
      wallet: this.lastWallet,
      customStops: this.lastCustomStops,
      customPacking: this.lastCustomPacking,
      flags: this.lastProgressFlags,
    });
    if (digest === this.lastProgressDigest) return;
    this.lastProgressDigest = digest;
    this.applyingRemote = true;
    try {
      this.cb.applyRemoteProgress(assembled as Record<string, unknown>);
    } finally {
      this.applyingRemote = false;
    }
  }

  private attachTripListeners(code: string): void {
    this.cleanupListeners();
    if (this.deviceSessionPaused) {
      this.activeTripCode = code;
      this.emit(
        'offline',
        `Syncing paused — your account is active on ${this.pausedByDeviceLabel || 'another device'}.`
      );
      return;
    }
    this.resetSubcollectionCaches();
    this.activeTripCode = code;

    // 1. Metadata & Members
    this.unsubs.push(
      onSnapshot(
        doc(db, 'trips', code),
        (snap) => {
          if (!snap.exists()) {
            if (!snap.metadata.fromCache && !this.deviceSessionPaused && !this.creatingTripCodes.has(code)) {
              void this.handleUnavailableTrip(
                code,
                `Trip Space ${code} was deleted on another device.`
              );
            }
            return;
          }
          const data = snap.data();
          const prevMemberUids = new Set(this.memberUids);
          this.ownerUid = typeof data.ownerUid === 'string' ? data.ownerUid : '';
          this.memberUids = Array.isArray(data.memberUids) ? data.memberUids : [];
          this.memberProfiles = (data.memberProfiles && typeof data.memberProfiles === 'object' ? data.memberProfiles : {}) as Record<
            string,
            { displayName: string; color: string }
          >;
          if (this.memberProfilesLoaded) {
            for (const uid of this.memberUids) {
              if (!prevMemberUids.has(uid) && uid !== this.user?.uid) {
                const name = this.memberProfiles[uid]?.displayName || 'A collaborator';
                const tripTitle = typeof data.title === 'string' && data.title ? data.title : 'this trip';
                this.cb.onNotice?.(`${name} joined "${tripTitle}"!`);
              }
            }
          }
          this.memberProfilesLoaded = true;
          // Legacy read fallback for trips created before travelers moved to planEntries
          if (!this.hasSubcollectionPlan && Array.isArray(data.travelers)) {
            this.applyingRemote = true;
            try {
              this.cb.applyRemoteTravelers(data.travelers as Traveler[]);
            } finally {
              this.applyingRemote = false;
            }
          }
          if (this.user && this.ownerUid === this.user.uid) {
            if (!this.invitesUnsub) this.attachInvitesListener(code);
            void this.syncMissingMemberTravelers(code);
          } else {
            this.cleanupInvitesListener();
          }
          const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
          if (isOffline || snap.metadata.hasPendingWrites) {
            this.emit('offline', 'Offline — changes queued and will sync when reconnected.');
          } else {
            this.emit(
              'synced',
              `Live synced · ${this.memberUids.length} ${this.memberUids.length === 1 ? 'person' : 'people'} connected`
            );
          }
        },
        (error) => {
          if (
            this.isPermissionOrNotFound(error) &&
            !this.deviceSessionPaused &&
            !this.creatingTripCodes.has(code) &&
            this.activeTripCode === code
          ) {
            void this.checkTripDocOnServer(code).then((check) => {
              if (check.state === 'missing' && this.activeTripCode === code) {
                void this.handleUnavailableTrip(
                  code,
                  `Trip Space ${code} was deleted or is no longer accessible.`
                );
              } else {
                this.emit('error', this.friendlyError(error));
              }
            });
            return;
          }
          this.emit('error', this.friendlyError(error));
        }
      )
    );

    const onSubError = (err: unknown) => {
      this.emit('error', this.friendlyError(err));
    };

    // 2. Plan core (strict scalars) + legacy planPayload read fallback
    this.unsubs.push(
      onSnapshot(
        doc(db, 'trips', code, 'meta', 'plan'),
        (snap) => {
          if (!snap.exists()) return;
          const data = snap.data() as Record<string, unknown>;
          if (data.planPayload && typeof data.planPayload === 'object') {
            const sanitized = sanitizeTripDefinition(data.planPayload);
            if (!sanitized) return;
            const digest = JSON.stringify(sanitized);
            if (digest === this.lastPlanDigest) return;
            this.lastPlanDigest = digest;
            this.applyingRemote = true;
            try {
              this.cb.applyRemotePlan(sanitized, code);
            } finally {
              this.applyingRemote = false;
            }
            return;
          }
          this.hasSubcollectionPlan = true;
          this.lastPlanCore = data;
          this.emitAssembledPlan(code);
        },
        onSubError
      )
    );

    // 2b. Flat planEntries (travelers, legs, bookings, stays, days, rules, checklists, etc.)
    this.unsubs.push(
      onSnapshot(
        query(collection(db, 'trips', code, 'planEntries'), limit(500)),
        (snap) => {
          const next: Record<string, PlanEntryDoc> = {};
          snap.forEach((d) => {
            const raw = d.data() as Partial<PlanEntryDoc>;
            if (typeof raw.kind === 'string' && typeof raw.payloadJson === 'string') {
              next[d.id] = {
                id: d.id,
                kind: raw.kind as PlanEntryDoc['kind'],
                sortOrder: typeof raw.sortOrder === 'number' ? raw.sortOrder : 0,
                payloadJson: raw.payloadJson,
              };
            }
          });
          if (Object.keys(next).length) this.hasSubcollectionPlan = true;
          this.lastPlanEntries = next;
          this.emitAssembledPlan(code);
          if (this.user && this.ownerUid === this.user.uid) {
            void this.syncMissingMemberTravelers(code);
          }
        },
        onSubError
      )
    );

    // 2c. Flat planStops (day itinerary stops)
    this.unsubs.push(
      onSnapshot(
        query(collection(db, 'trips', code, 'planStops'), limit(1500)),
        (snap) => {
          const next: Record<string, PlanStopDoc> = {};
          snap.forEach((d) => {
            const raw = d.data() as Partial<PlanStopDoc>;
            if (typeof raw.title === 'string' && typeof raw.day === 'number') {
              next[d.id] = {
                id: d.id,
                day: raw.day,
                sortOrder: typeof raw.sortOrder === 'number' ? raw.sortOrder : 0,
                slot: (raw.slot || 'Afternoon') as PlanStopDoc['slot'],
                time: typeof raw.time === 'string' ? raw.time : '',
                title: raw.title,
                desc: typeof raw.desc === 'string' ? raw.desc : '',
                highlights: Array.isArray(raw.highlights) ? raw.highlights : [],
                tags: Array.isArray(raw.tags) ? raw.tags : [],
                mapLabels: Array.isArray(raw.mapLabels) ? raw.mapLabels : [],
                mapQueries: Array.isArray(raw.mapQueries) ? raw.mapQueries : [],
                est: typeof raw.est === 'number' ? raw.est : 0,
                estNote: typeof raw.estNote === 'string' ? raw.estNote : '',
                transitAfter: typeof raw.transitAfter === 'string' ? raw.transitAfter : '',
                bookingId: typeof raw.bookingId === 'string' ? raw.bookingId : '',
                legId: typeof raw.legId === 'string' ? raw.legId : '',
                isCustom: Boolean(raw.isCustom),
              };
            }
          });
          this.lastPlanStops = next;
          this.emitAssembledPlan(code);
        },
        onSubError
      )
    );

    // 3. Progress core (strict scalars) + legacy progress maps read fallback
    this.unsubs.push(
      onSnapshot(
        doc(db, 'trips', code, 'meta', 'progress'),
        (snap) => {
          if (!snap.exists()) return;
          const raw = snap.data() as Record<string, unknown>;
          const hasLegacyMaps =
            'checkedStops' in raw || 'stopNotes' in raw || 'wallet' in raw || 'customStops' in raw;
          if (hasLegacyMaps) {
            const sanitized = sanitizeProgressForFirestore(raw);
            const digest = JSON.stringify(sanitized);
            if (digest === this.lastProgressDigest) return;
            this.lastProgressDigest = digest;
            this.applyingRemote = true;
            try {
              this.cb.applyRemoteProgress(sanitized);
            } finally {
              this.applyingRemote = false;
            }
            return;
          }
          this.lastProgressCore = {
            version: typeof raw.version === 'number' ? raw.version : 3,
            activeDay: typeof raw.activeDay === 'number' ? raw.activeDay : 1,
            budgetCap: typeof raw.budgetCap === 'number' ? raw.budgetCap : 50000,
            cashBuffer: typeof raw.cashBuffer === 'string' ? raw.cashBuffer : '',
          };
          this.emitAssembledProgress();
        },
        onSubError
      )
    );

    // 3b. Per-item stopNotes
    this.unsubs.push(
      onSnapshot(
        query(collection(db, 'trips', code, 'stopNotes'), limit(450)),
        (snap) => {
          const next: Record<string, StopNoteDoc> = {};
          snap.forEach((d) => {
            const r = d.data() as Partial<StopNoteDoc>;
            if (typeof r.stopId === 'string' && typeof r.note === 'string') {
              next[d.id] = { stopId: r.stopId, note: r.note };
            }
          });
          this.lastStopNotes = next;
          this.emitAssembledProgress();
        },
        onSubError
      )
    );

    // 3c. Per-item wallet entries
    this.unsubs.push(
      onSnapshot(
        query(collection(db, 'trips', code, 'wallet'), limit(100)),
        (snap) => {
          const next: Record<string, WalletEntryDoc> = {};
          snap.forEach((d) => {
            const r = d.data() as Partial<WalletEntryDoc>;
            if (typeof r.fieldKey === 'string' && typeof r.value === 'string') {
              next[d.id] = { fieldKey: r.fieldKey, value: r.value };
            }
          });
          this.lastWallet = next;
          this.emitAssembledProgress();
        },
        onSubError
      )
    );

    // 3d. Per-item customStops
    this.unsubs.push(
      onSnapshot(
        query(collection(db, 'trips', code, 'customStops'), limit(150)),
        (snap) => {
          const next: Record<string, CustomStopDoc> = {};
          snap.forEach((d) => {
            const r = d.data() as Partial<CustomStopDoc>;
            if (typeof r.title === 'string') {
              next[d.id] = {
                id: d.id,
                day: typeof r.day === 'number' ? r.day : 1,
                slot: (r.slot || 'Afternoon') as CustomStopDoc['slot'],
                time: typeof r.time === 'string' ? r.time : '',
                title: r.title,
                desc: typeof r.desc === 'string' ? r.desc : '',
                highlights: Array.isArray(r.highlights) ? r.highlights : [],
                tags: Array.isArray(r.tags) ? r.tags : [],
                mapQuery: typeof r.mapQuery === 'string' ? r.mapQuery : '',
                est: typeof r.est === 'number' ? r.est : 0,
                estNote: typeof r.estNote === 'string' ? r.estNote : '',
                transitAfter: typeof r.transitAfter === 'string' ? r.transitAfter : '',
                legId: typeof r.legId === 'string' ? r.legId : '',
              };
            }
          });
          this.lastCustomStops = next;
          this.emitAssembledProgress();
        },
        onSubError
      )
    );

    // 3e. Per-item customPacking
    this.unsubs.push(
      onSnapshot(
        query(collection(db, 'trips', code, 'customPacking'), limit(150)),
        (snap) => {
          const next: Record<string, CustomPackingDoc> = {};
          snap.forEach((d) => {
            const r = d.data() as Partial<CustomPackingDoc>;
            if (typeof r.text === 'string') {
              next[d.id] = {
                id: d.id,
                text: r.text,
                phase: r.phase === 'mid' || r.phase === 'end' ? r.phase : 'pre',
              };
            }
          });
          this.lastCustomPacking = next;
          this.emitAssembledProgress();
        },
        onSubError
      )
    );

    // 3f. Per-item progressFlags
    this.unsubs.push(
      onSnapshot(
        query(collection(db, 'trips', code, 'progressFlags'), limit(2000)),
        (snap) => {
          const next: Record<string, ProgressFlagDoc> = {};
          snap.forEach((d) => {
            const r = d.data() as Partial<ProgressFlagDoc>;
            if (typeof r.kind === 'string' && typeof r.key === 'string') {
              next[d.id] = {
                id: d.id,
                kind: r.kind as ProgressFlagDoc['kind'],
                key: r.key,
                boolVal: Boolean(r.boolVal),
                strVal: typeof r.strVal === 'string' ? r.strVal : '',
                orderCsv: typeof r.orderCsv === 'string' ? r.orderCsv : '',
              };
            }
          });
          this.lastProgressFlags = next;
          this.emitAssembledProgress();
        },
        onSubError
      )
    );

    // 4. Expenses collection (live merge — zero concurrent overwrite!)
    this.unsubs.push(
      onSnapshot(
        query(collection(db, 'trips', code, 'expenses'), limit(600)),
        (snap) => {
          const map: Record<string, ExpenseEntry> = {};
          const seen = new Map<string, number>();
          const docMap = new Map<string, Record<string, unknown>>();
          snap.forEach((d) => {
            const clean = sanitizeExpenseForFirestore({ ...d.data(), id: d.id });
            if (clean) {
              map[clean.id] = clean;
              seen.set(clean.id, clean.updatedAt);
              docMap.set(clean.id, { ...clean } as unknown as Record<string, unknown>);
            }
          });
          this.knownExpenseUpdatedAt = seen;
          this.knownExpenseDocs = docMap;
          this.applyingRemote = true;
          try {
            this.cb.applyRemoteExpenses(map);
          } finally {
            this.applyingRemote = false;
          }
        },
        onSubError
      )
    );

    // 5. Settlements collection
    this.unsubs.push(
      onSnapshot(
        query(collection(db, 'trips', code, 'settlements'), limit(400)),
        (snap) => {
          const map: Record<string, SettlementEntry> = {};
          const seen = new Set<string>();
          const docMap = new Map<string, Record<string, unknown>>();
          snap.forEach((d) => {
            const clean = sanitizeSettlementForFirestore({ ...d.data(), id: d.id });
            if (clean) {
              map[clean.id] = clean;
              seen.add(clean.id);
              docMap.set(clean.id, { ...clean } as unknown as Record<string, unknown>);
            }
          });
          this.knownSettlementIds = seen;
          this.knownSettlementDocs = docMap;
          this.applyingRemote = true;
          try {
            this.cb.applyRemoteSettlements(map);
          } finally {
            this.applyingRemote = false;
          }
        },
        onSubError
      )
    );

    // 6. Change Requests & Conflict Queue (all verified members read; owner resolves)
    this.attachChangeRequestsListener(code);

    // 7. Per-trip append-only History / Activity Log
    this.attachActivityListener(code);
  }

  private attachActivityListener(code: string): void {
    this.cleanupActivityListener();
    this.activityUnsub = onSnapshot(
      query(collection(db, 'trips', code, 'activityLog'), orderBy('createdAt', 'desc'), limit(100)),
      (snap) => {
        const list: ActivityEvent[] = [];
        snap.forEach((d) => {
          const clean = sanitizeActivityEventDoc(d.id, d.data());
          if (clean) list.push(clean);
        });
        list.sort((a, b) => b.createdAtMs - a.createdAtMs);
        this.activityEvents = list;
        const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
        this.emit(
          isOffline ? 'offline' : 'synced',
          this.memberUids.length
            ? `Live synced · ${this.memberUids.length} ${this.memberUids.length === 1 ? 'person' : 'people'} connected`
            : 'Live synced'
        );
      },
      () => {
        this.cleanupActivityListener();
      }
    );
  }

  private attachChangeRequestsListener(code: string): void {
    this.cleanupChangeRequestsListener();
    this.changeRequestsUnsub = onSnapshot(
      query(collection(db, 'trips', code, 'changeRequests'), limit(50)),
      (snap) => {
        const prevPendingIds = new Set(
          this.changeRequests.filter((r) => r.status === 'pending').map((r) => r.id)
        );
        const list: ChangeRequestRecord[] = [];
        snap.forEach((d) => {
          const clean = sanitizeChangeRequestDoc(d.id, d.data());
          if (clean) list.push(clean);
        });
        list.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
        if (this.changeRequestsLoaded && this.user && this.ownerUid === this.user.uid) {
          const added = list.find(
            (r) => r.status === 'pending' && r.proposedByUid !== this.user?.uid && !prevPendingIds.has(r.id)
          );
          if (added) {
            this.cb.onNotice?.(`${added.proposedByName}: ${added.summary} (Review in Group → Conflicts)`);
          }
        }
        this.changeRequestsLoaded = true;
        this.changeRequests = list;
        const pending = list.filter((r) => r.status === 'pending').length;
        const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
        this.emit(
          isOffline ? 'offline' : 'synced',
          pending > 0
            ? `Synced · ${pending} item${pending === 1 ? '' : 's'} awaiting owner review`
            : `Live synced · ${this.memberUids.length || 1} ${(this.memberUids.length || 1) === 1 ? 'person' : 'people'} connected`
        );
      },
      () => {
        this.cleanupChangeRequestsListener();
      }
    );
  }

  private attachInvitesListener(code: string): void {
    this.cleanupInvitesListener();
    this.invitesUnsub = onSnapshot(
      query(collection(db, 'trips', code, 'invites'), limit(50)),
      (snap) => {
        const prevStatuses = new Map(this.invites.map((i) => [i.id, i.status]));
        const list: TripInviteRecord[] = [];
        snap.forEach((d) => {
          const clean = sanitizeInviteDoc(d.id, d.data());
          if (clean) list.push(clean);
        });
        list.sort((a, b) => b.createdAtMs - a.createdAtMs);
        if (this.invitesLoaded) {
          for (const inv of list) {
            if (prevStatuses.get(inv.id) === 'pending' && inv.status === 'declined') {
              const who = inv.label || inv.displayHint;
              this.cb.onNotice?.(`${who} declined the trip invite.`);
            }
          }
        }
        this.invitesLoaded = true;
        this.invites = list;
        this.emit(
          'synced',
          `Live synced · ${this.memberUids.length || 1} ${(this.memberUids.length || 1) === 1 ? 'person' : 'people'} connected`
        );
      },
      () => {
        /* Silently ignore if ownership changed */
        this.cleanupInvitesListener();
      }
    );
  }

  public getPendingOutboxOps(): OutboxOp[] {
    if (!this.user || !this.activeTripCode) return [];
    return loadOutbox(this.outboxStorage, this.user.uid, this.activeTripCode);
  }

  public exportOfflineUpdatesBundle(): OfflineUpdateBundle | null {
    if (!this.user || !this.activeTripCode) return null;
    const ops = loadOutbox(this.outboxStorage, this.user.uid, this.activeTripCode);
    if (!ops.length) return null;
    return buildOfflineUpdateBundle(
      this.activeTripCode,
      this.user.uid,
      (this.user.displayName || this.user.email || 'Collaborator').slice(0, 80),
      ops
    );
  }

  public async importOfflineUpdatesBundle(
    bundle: OfflineUpdateBundle
  ): Promise<{ merged: number; conflicts: number; skippedDuplicates: number }> {
    if (!this.user || !this.activeTripCode) {
      throw new Error('Open your synced trip first before importing collaborator updates.');
    }
    const code = this.activeTripCode;
    if (bundle.tripCode !== code) {
      throw new Error(`Update file belongs to ${bundle.tripCode}, not ${code}.`);
    }
    let merged = 0;
    let conflicts = 0;
    let skippedDuplicates = 0;
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;

    for (const op of bundle.ops) {
      if (hasAppliedOpId(this.outboxStorage, code, op.opId)) {
        skippedDuplicates += 1;
        continue;
      }
      const outcome = await this.processSingleOutboxOp(op, {
        fromOfflineImport: true,
        offlineMode: isOffline,
      });
      if (outcome === 'merged') {
        if (isOffline) {
          // Keep queued in the owner's outbox so it auto-syncs to Firestore on reconnect.
          enqueueOutboxOp(this.outboxStorage, this.user.uid, code, op);
        } else {
          recordAppliedOpId(this.outboxStorage, code, op.opId);
        }
        merged += 1;
      } else if (outcome === 'conflict_queued') {
        if (isOffline) {
          enqueueOutboxOp(this.outboxStorage, this.user.uid, code, op);
        } else {
          recordAppliedOpId(this.outboxStorage, code, op.opId);
        }
        conflicts += 1;
      }
    }
    if (!isOffline && (merged > 0 || conflicts > 0)) {
      void this.logActivity(
        code,
        'sync',
        'offline_import',
        `Imported offline updates from ${bundle.exportedByName}`,
        `${merged} merged · ${conflicts} awaiting review${skippedDuplicates ? ` · ${skippedDuplicates} duplicates skipped` : ''}`
      );
    }
    this.emit(
      isOffline ? 'offline' : 'synced',
      `Imported ${merged} merged · ${conflicts} awaiting review${skippedDuplicates ? ` · ${skippedDuplicates} duplicates skipped` : ''}`
    );
    return { merged, conflicts, skippedDuplicates };
  }

  private getTargetDocRef(code: string, targetCollection: SyncTargetCollection, targetDocId: string) {
    if (targetCollection === 'meta/plan') return doc(db, 'trips', code, 'meta', 'plan');
    if (targetCollection === 'meta/progress') return doc(db, 'trips', code, 'meta', 'progress');
    return doc(db, 'trips', code, targetCollection, targetDocId);
  }

  private getLocalKnownDoc(
    targetCollection: SyncTargetCollection,
    targetDocId: string
  ): Record<string, unknown> | null {
    if (targetCollection === 'expenses') return this.knownExpenseDocs.get(targetDocId) || null;
    if (targetCollection === 'settlements') return this.knownSettlementDocs.get(targetDocId) || null;
    if (targetCollection === 'meta/plan') return this.lastPlanCore;
    if (targetCollection === 'planStops') return (this.lastPlanStops[targetDocId] as unknown as Record<string, unknown>) || null;
    if (targetCollection === 'meta/progress') {
      return this.lastProgressCore as unknown as Record<string, unknown> | null;
    }
    if (targetCollection === 'stopNotes') return (this.lastStopNotes[targetDocId] as unknown as Record<string, unknown>) || null;
    if (targetCollection === 'wallet') return (this.lastWallet[targetDocId] as unknown as Record<string, unknown>) || null;
    if (targetCollection === 'customStops') return (this.lastCustomStops[targetDocId] as unknown as Record<string, unknown>) || null;
    if (targetCollection === 'customPacking') return (this.lastCustomPacking[targetDocId] as unknown as Record<string, unknown>) || null;
    if (targetCollection === 'progressFlags') return (this.lastProgressFlags[targetDocId] as unknown as Record<string, unknown>) || null;
    return null;
  }

  private async submitChangeRequestDoc(params: {
    op: OutboxOp;
    kind: ChangeRequestKind;
    current: Record<string, unknown> | null;
    conflictFields: string[];
  }): Promise<void> {
    if (!this.user || !this.activeTripCode) return;
    const code = this.activeTripCode;
    const reqId = buildChangeRequestId(params.op.opId);
    const record: ChangeRequestRecord = {
      id: reqId,
      kind: params.kind,
      targetCollection: params.op.targetCollection,
      targetDocId: params.op.targetDocId,
      summary: params.op.summary.slice(0, 160),
      baseJson: clampJsonPayload(params.op.baseValue),
      currentJson: clampJsonPayload(params.current),
      proposedJson: clampJsonPayload(params.op.opType === 'delete' ? null : params.op.proposedValue),
      conflictFields: params.conflictFields.slice(0, 20),
      status: 'pending',
      proposedByUid: this.user.uid,
      proposedByName: (params.op.authorName || this.user.displayName || this.user.email || 'Collaborator').slice(0, 80),
      resolvedByUid: '',
      resolutionNote: '',
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    };
    await setDoc(doc(db, 'trips', code, 'changeRequests', reqId), {
      id: record.id,
      kind: record.kind,
      targetCollection: record.targetCollection,
      targetDocId: record.targetDocId,
      summary: record.summary,
      baseJson: record.baseJson,
      currentJson: record.currentJson,
      proposedJson: record.proposedJson,
      conflictFields: record.conflictFields,
      status: 'pending',
      proposedByUid: record.proposedByUid,
      proposedByName: record.proposedByName,
      resolvedByUid: '',
      resolutionNote: '',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  }

  private isTransientSyncError(err: unknown): boolean {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
    const code =
      err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
        ? (err as { code: string }).code
        : '';
    if (code === 'unavailable' || code === 'deadline-exceeded' || code === 'cancelled' || code === 'aborted') {
      return true;
    }
    const msg = err instanceof Error ? err.message : String(err);
    return /offline|network|failed to fetch|unavailable/i.test(msg);
  }

  private lastSyncFailureMsg = '';

  private async processSingleOutboxOp(
    op: OutboxOp,
    opts?: { fromOfflineImport?: boolean; offlineMode?: boolean }
  ): Promise<'merged' | 'conflict_queued' | 'skipped' | 'retry_later' | 'failed'> {
    if (!this.user || !this.activeTripCode) return 'retry_later';
    const uid = this.user.uid;
    const code = this.activeTripCode;
    const isOwner = Boolean(this.ownerUid && this.ownerUid === uid);
    const offlineMode = Boolean(opts?.offlineMode);

    let remote: Record<string, unknown> | null = this.getLocalKnownDoc(op.targetCollection, op.targetDocId);
    if (!offlineMode) {
      try {
        const snap = await getDoc(this.getTargetDocRef(code, op.targetCollection, op.targetDocId));
        if (snap.exists()) {
          const rawRemote = snap.data() as Record<string, unknown>;
          if (op.targetCollection === 'expenses') {
            const decoded = sanitizeExpenseForFirestore({ ...rawRemote, id: op.targetDocId });
            remote = decoded ? ({ ...decoded } as unknown as Record<string, unknown>) : rawRemote;
          } else {
            remote = rawRemote;
          }
        } else {
          remote = null;
        }
      } catch (err) {
        const rawCode =
          err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
            ? (err as { code: string }).code
            : 'unknown';
        recordClientError('firestore_error', `Outbox read failed on ${op.targetCollection}/${op.targetDocId}`, {
          code: rawCode,
          source: 'outbox_read',
        });
        if (!this.isTransientSyncError(err)) {
          this.lastSyncFailureMsg = this.friendlyError(err);
          return 'failed';
        }
        return 'retry_later';
      }
    }

    const mergeResult = threeWayMergeRecord(
      op.baseValue,
      remote,
      op.opType === 'delete' ? null : op.proposedValue
    );

    if (mergeResult.kind === 'auto' && mergeResult.noOp) {
      return 'skipped';
    }

    const classified = classifyMutation({
      targetCollection: op.targetCollection,
      isOwner,
      base: op.baseValue,
      remote,
      local: op.opType === 'delete' ? null : op.proposedValue,
      mergeResult,
    });

    if (classified.decision !== 'auto_apply') {
      if (offlineMode) {
        // Queue locally on owner device so they can inspect in Conflicts tab even offline
        const reqId = buildChangeRequestId(op.opId);
        if (!this.changeRequests.some((r) => r.id === reqId)) {
          this.changeRequests = [
            {
              id: reqId,
              kind: classified.requestKind || 'conflict',
              targetCollection: op.targetCollection,
              targetDocId: op.targetDocId,
              summary: op.summary.slice(0, 160),
              baseJson: clampJsonPayload(op.baseValue),
              currentJson: clampJsonPayload(remote),
              proposedJson: clampJsonPayload(op.opType === 'delete' ? null : op.proposedValue),
              conflictFields: mergeResult.kind === 'conflict' ? mergeResult.conflictingFields : [],
              status: 'pending',
              proposedByUid: op.authorUid || uid,
              proposedByName: op.authorName || 'Collaborator',
              resolvedByUid: '',
              resolutionNote: opts?.fromOfflineImport ? 'Imported offline — review & sync online.' : '',
              createdAtMs: Date.now(),
              updatedAtMs: Date.now(),
            },
            ...this.changeRequests,
          ];
        }
        return 'conflict_queued';
      }
      try {
        await this.submitChangeRequestDoc({
          op,
          kind: classified.requestKind || 'conflict',
          current: remote,
          conflictFields: mergeResult.kind === 'conflict' ? mergeResult.conflictingFields : [],
        });
        return 'conflict_queued';
      } catch (err) {
        const rawCode =
          err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
            ? (err as { code: string }).code
            : 'unknown';
        recordClientError('firestore_error', `Change request failed for ${op.targetCollection}/${op.targetDocId}`, {
          code: rawCode,
          source: 'outbox_conflict_submit',
        });
        if (!this.isTransientSyncError(err)) {
          this.lastSyncFailureMsg = this.friendlyError(err);
          return 'failed';
        }
        return 'retry_later';
      }
    }

    // Safe auto-merge path
    const ref = this.getTargetDocRef(code, op.targetCollection, op.targetDocId);
    if (offlineMode) {
      // Keep queued in outbox until online; merge optimistically into local UI maps if imported
      if (opts?.fromOfflineImport && op.targetCollection === 'expenses' && mergeResult.kind === 'auto' && mergeResult.merged) {
        const cleanExp = sanitizeExpenseForFirestore(mergeResult.merged, this.cb.getLocalPlan()?.totalDays || 60);
        if (cleanExp) {
          this.knownExpenseDocs.set(cleanExp.id, { ...cleanExp } as unknown as Record<string, unknown>);
          this.cb.applyRemoteExpenses({ ...this.cb.getLocalExpenses(), [cleanExp.id]: cleanExp });
        }
      }
      return 'merged';
    }

    try {
      if (mergeResult.kind === 'auto' && mergeResult.merged === null) {
        await deleteDoc(ref);
        if (op.targetCollection === 'expenses') {
          this.knownExpenseUpdatedAt.delete(op.targetDocId);
          this.knownExpenseDocs.delete(op.targetDocId);
        }
        if (op.targetCollection === 'settlements') {
          this.knownSettlementIds.delete(op.targetDocId);
          this.knownSettlementDocs.delete(op.targetDocId);
        }
        return 'merged';
      }

      const payload = mergeResult.kind === 'auto' ? mergeResult.merged : op.proposedValue;
      if (!payload) return 'skipped';

      if (op.targetCollection === 'expenses') {
        const clean = sanitizeExpenseForFirestore(
          { ...payload, id: op.targetDocId, updatedByUid: uid },
          this.cb.getLocalPlan()?.totalDays || 60
        );
        if (!clean) return 'skipped';
        if (remote) {
          const prevUpdatedAt = typeof remote.updatedAt === 'number' ? remote.updatedAt : clean.createdAt;
          const nextUpdatedAt = Math.max(clean.updatedAt, prevUpdatedAt);
          const { id: _id, createdByUid: _cby, createdAt: _cat, ...mutable } = serializeExpenseForFirestore(clean);
          await updateDoc(ref, {
            ...mutable,
            payers: deleteField(),
            participants: deleteField(),
            updatedByUid: uid,
            updatedAt: nextUpdatedAt,
            serverUpdatedAt: serverTimestamp(),
          });
          this.knownExpenseUpdatedAt.set(clean.id, nextUpdatedAt);
          this.knownExpenseDocs.set(clean.id, { ...clean, updatedAt: nextUpdatedAt } as unknown as Record<string, unknown>);
        } else {
          await setDoc(ref, {
            ...serializeExpenseForFirestore(clean),
            createdByUid: uid,
            updatedByUid: uid,
            serverCreatedAt: serverTimestamp(),
            serverUpdatedAt: serverTimestamp(),
          });
          this.knownExpenseUpdatedAt.set(clean.id, clean.updatedAt);
          this.knownExpenseDocs.set(clean.id, { ...clean, createdByUid: uid } as unknown as Record<string, unknown>);
        }
      } else if (op.targetCollection === 'settlements') {
        const clean = sanitizeSettlementForFirestore({ ...payload, id: op.targetDocId, updatedByUid: uid });
        if (!clean) return 'skipped';
        if (remote) {
          const { id: _id, createdByUid: _cby, settledAt: _sat, ...mutable } = clean;
          await updateDoc(ref, { ...mutable, updatedByUid: uid, serverUpdatedAt: serverTimestamp() });
          this.knownSettlementDocs.set(clean.id, { ...remote, ...mutable, id: clean.id, updatedByUid: uid } as unknown as Record<string, unknown>);
        } else {
          await setDoc(ref, {
            ...clean,
            createdByUid: uid,
            updatedByUid: uid,
            serverCreatedAt: serverTimestamp(),
            serverUpdatedAt: serverTimestamp(),
          });
          this.knownSettlementIds.add(clean.id);
          this.knownSettlementDocs.set(clean.id, { ...clean, createdByUid: uid, updatedByUid: uid } as unknown as Record<string, unknown>);
        }
      } else if (op.targetCollection === 'meta/plan') {
        const prevUpdatedAt = typeof remote?.updatedAt === 'number' ? remote.updatedAt : 0;
        const createdAt = typeof remote?.createdAt === 'number' ? remote.createdAt : Number(payload.createdAt || Date.now());
        await setDoc(ref, {
          ...payload,
          createdAt,
          updatedAt: Math.max(createdAt, Number(payload.updatedAt || Date.now()), prevUpdatedAt),
          updatedBy: uid,
          updatedAtServer: serverTimestamp(),
        });
      } else if (op.targetCollection === 'meta/progress') {
        const baseCore = {
          version: typeof remote?.version === 'number' ? remote.version : this.lastProgressCore?.version ?? 3,
          activeDay: typeof remote?.activeDay === 'number' ? remote.activeDay : this.lastProgressCore?.activeDay ?? 1,
          budgetCap: typeof remote?.budgetCap === 'number' ? remote.budgetCap : this.lastProgressCore?.budgetCap ?? 50000,
          cashBuffer: typeof remote?.cashBuffer === 'string' ? remote.cashBuffer : this.lastProgressCore?.cashBuffer ?? '',
        };
        const mergedCore = {
          version: typeof payload.version === 'number' ? payload.version : baseCore.version,
          activeDay: typeof payload.activeDay === 'number' ? payload.activeDay : baseCore.activeDay,
          budgetCap: typeof payload.budgetCap === 'number' ? payload.budgetCap : baseCore.budgetCap,
          cashBuffer: typeof payload.cashBuffer === 'string' ? payload.cashBuffer : baseCore.cashBuffer,
        };
        await setDoc(ref, {
          ...mergedCore,
          updatedBy: uid,
          updatedAt: serverTimestamp(),
        });
        this.lastProgressCore = mergedCore;
      } else {
        await setDoc(ref, { ...payload, updatedBy: uid, updatedAt: serverTimestamp() });
      }
      return 'merged';
    } catch (err) {
      const rawCode =
        err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : 'unknown';
      recordClientError('firestore_error', `Outbox write failed on ${op.targetCollection}/${op.targetDocId}`, {
        code: rawCode,
        source: 'outbox_write',
      });
      if (!this.isTransientSyncError(err)) {
        this.lastSyncFailureMsg = this.friendlyError(err);
        return 'failed';
      }
      return 'retry_later';
    }
  }

  public async flushOutboxNow(): Promise<{ merged: number; queuedForReview: number; remaining: number }> {
    if (!this.user || !this.activeTripCode || this.flushingOutbox) {
      return { merged: 0, queuedForReview: 0, remaining: this.getPendingOutboxOps().length };
    }
    if (this.deviceSessionPaused) {
      const remaining = this.getPendingOutboxOps().length;
      this.emit(
        'offline',
        `Syncing paused — active on ${this.pausedByDeviceLabel || 'another device'}.`
      );
      return { merged: 0, queuedForReview: 0, remaining };
    }
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    if (isOffline) {
      const remaining = this.getPendingOutboxOps().length;
      if (remaining > 0) {
        this.emit('offline', `Offline — ${remaining} change${remaining === 1 ? '' : 's'} queued and will sync when reconnected.`);
      }
      return { merged: 0, queuedForReview: 0, remaining };
    }

    // Re-check remote single-device lease before flushing so an offline Device A never overwrites Device B
    try {
      const leaseSnap = await getDoc(doc(db, 'users', this.user.uid));
      if (leaseSnap.exists()) {
        const leaseData = leaseSnap.data();
        const check = evaluateDeviceLease(this.localDeviceId, {
          activeDeviceId: typeof leaseData.activeDeviceId === 'string' ? leaseData.activeDeviceId : '',
          activeDeviceLabel: typeof leaseData.activeDeviceLabel === 'string' ? leaseData.activeDeviceLabel : '',
        });
        if (check.status === 'paused_by_other') {
          this.deviceSessionPaused = true;
          this.pausedByDeviceLabel = check.otherDeviceLabel;
          this.cleanupListeners();
          this.emit('offline', `Syncing paused — your account is active on ${check.otherDeviceLabel}.`);
          return { merged: 0, queuedForReview: 0, remaining: this.getPendingOutboxOps().length };
        }
      }
    } catch {
      /* Proceed to normal retry/error handling if lease read transiently fails */
    }

    this.flushingOutbox = true;
    this.lastSyncFailureMsg = '';
    const uid = this.user.uid;
    const code = this.activeTripCode;
    let merged = 0;
    let queuedForReview = 0;
    let failedCount = 0;
    try {
      const ops = loadOutbox(this.outboxStorage, uid, code);
      for (const op of ops) {
        if (hasAppliedOpId(this.outboxStorage, code, op.opId)) {
          this.failedOutboxOpIds.delete(op.opId);
          dequeueOutboxOp(this.outboxStorage, uid, code, op.opId);
          continue;
        }
        const outcome = await this.processSingleOutboxOp(op, { offlineMode: false });
        if (outcome === 'merged' || outcome === 'skipped') {
          this.failedOutboxOpIds.delete(op.opId);
          recordAppliedOpId(this.outboxStorage, code, op.opId);
          dequeueOutboxOp(this.outboxStorage, uid, code, op.opId);
          if (outcome === 'merged') {
            merged += 1;
            const cat: ActivityCategory =
              op.targetCollection === 'expenses' || op.targetCollection === 'settlements'
                ? 'expenses'
                : op.targetCollection === 'meta/plan' ||
                    op.targetCollection === 'meta/progress' ||
                    op.targetCollection === 'planEntries' ||
                    op.targetCollection === 'planStops' ||
                    op.targetCollection === 'customStops' ||
                    op.targetCollection === 'customPacking'
                  ? 'plan'
                  : 'sync';
            void this.logActivity(code, cat, `${op.opType}_${op.targetCollection.replace('/', '_')}`, op.summary);
          }
        } else if (outcome === 'conflict_queued') {
          this.failedOutboxOpIds.delete(op.opId);
          recordAppliedOpId(this.outboxStorage, code, op.opId);
          dequeueOutboxOp(this.outboxStorage, uid, code, op.opId);
          queuedForReview += 1;
          void this.logActivity(
            code,
            'conflicts',
            'conflict_submitted',
            `Sent for review: ${op.summary}`,
            op.targetCollection
          );
        } else if (outcome === 'failed') {
          this.failedOutboxOpIds.add(op.opId);
          failedCount += 1;
        } else {
          this.failedOutboxOpIds.delete(op.opId);
        }
      }
      const remaining = loadOutbox(this.outboxStorage, uid, code).length;
      if (merged > 0 || queuedForReview > 0) {
        const parts: string[] = [];
        if (merged > 0) parts.push(`${merged} merged`);
        if (queuedForReview > 0) parts.push(`${queuedForReview} sent for owner review`);
        this.cb.onNotice?.(`Synced: ${parts.join(' · ')}.`);
      }
      if (failedCount > 0) {
        this.emit(
          'error',
          `Sync failed for ${failedCount} change${failedCount === 1 ? '' : 's'}: ${this.lastSyncFailureMsg || 'permission or validation error.'}`
        );
      } else {
        this.emit(
          remaining > 0 ? 'offline' : 'synced',
          remaining > 0
            ? `${remaining} change${remaining === 1 ? '' : 's'} still waiting to sync.`
            : `Live synced · ${this.memberUids.length || 1} ${(this.memberUids.length || 1) === 1 ? 'person' : 'people'} connected`
        );
      }
      return { merged, queuedForReview, remaining };
    } finally {
      this.flushingOutbox = false;
    }
  }

  public removeOutboxOp(opId: string): boolean {
    if (!this.user || !this.activeTripCode || !opId) return false;
    const uid = this.user.uid;
    const code = this.activeTripCode;
    const before = loadOutbox(this.outboxStorage, uid, code);
    if (!before.some((o) => o.opId === opId)) return false;
    dequeueOutboxOp(this.outboxStorage, uid, code, opId);
    this.failedOutboxOpIds.delete(opId);
    const remaining = loadOutbox(this.outboxStorage, uid, code).length;
    const hasFailedLeft = Array.from(this.failedOutboxOpIds).length > 0;
    this.emit(
      hasFailedLeft ? 'error' : remaining > 0 ? 'offline' : 'synced',
      remaining > 0
        ? `${remaining} change${remaining === 1 ? '' : 's'} waiting to sync.`
        : `Live synced · ${this.memberUids.length || 1} ${(this.memberUids.length || 1) === 1 ? 'person' : 'people'} connected`
    );
    return true;
  }

  public async acceptChangeRequest(reqId: string, resolutionNote = ''): Promise<{ ok: boolean; error?: string }> {
    if (!this.user || !this.activeTripCode || this.ownerUid !== this.user.uid) {
      return { ok: false, error: 'Only the trip owner can accept change requests.' };
    }
    if (!(await this.verifyLeaseActiveOrPause())) {
      return { ok: false, error: `Syncing paused — active on ${this.pausedByDeviceLabel || 'another device'}.` };
    }
    const req = this.changeRequests.find((r) => r.id === reqId);
    if (!req || req.status !== 'pending') return { ok: false, error: 'Change request is no longer pending.' };
    const code = this.activeTripCode;
    const uid = this.user.uid;
    const note = resolutionNote.trim().slice(0, 240);
    const proposed = safeParseJsonRecord(req.proposedJson);
    const batch = writeBatch(db);
    const reqRef = doc(db, 'trips', code, 'changeRequests', reqId);
    const targetRef = this.getTargetDocRef(code, req.targetCollection, req.targetDocId);

    try {
      if (!proposed) {
        batch.delete(targetRef);
      } else if (req.targetCollection === 'expenses') {
        const clean = sanitizeExpenseForFirestore(
          { ...proposed, id: req.targetDocId, updatedByUid: uid },
          this.cb.getLocalPlan()?.totalDays || 60
        );
        if (!clean) return { ok: false, error: 'Invalid expense proposal payload.' };
        const existing = this.knownExpenseDocs.get(req.targetDocId);
        if (existing) {
          const prevAt = typeof existing.updatedAt === 'number' ? existing.updatedAt : clean.createdAt;
          const { id: _id, createdByUid: _cby, createdAt: _cat, ...mutable } = serializeExpenseForFirestore(clean);
          batch.update(targetRef, {
            ...mutable,
            payers: deleteField(),
            participants: deleteField(),
            updatedByUid: uid,
            updatedAt: Math.max(clean.updatedAt, prevAt),
            serverUpdatedAt: serverTimestamp(),
          });
        } else {
          batch.set(targetRef, {
            ...serializeExpenseForFirestore(clean),
            createdByUid: uid,
            updatedByUid: uid,
            serverCreatedAt: serverTimestamp(),
            serverUpdatedAt: serverTimestamp(),
          });
        }
      } else if (req.targetCollection === 'settlements') {
        const clean = sanitizeSettlementForFirestore({ ...proposed, id: req.targetDocId, updatedByUid: uid });
        if (!clean) return { ok: false, error: 'Invalid settlement proposal payload.' };
        if (this.knownSettlementIds.has(req.targetDocId)) {
          const { id: _id, createdByUid: _cby, settledAt: _sat, ...mutable } = clean;
          batch.update(targetRef, { ...mutable, updatedByUid: uid, serverUpdatedAt: serverTimestamp() });
        } else {
          batch.set(targetRef, {
            ...clean,
            createdByUid: uid,
            updatedByUid: uid,
            serverCreatedAt: serverTimestamp(),
            serverUpdatedAt: serverTimestamp(),
          });
        }
      } else if (req.targetCollection === 'meta/plan') {
        const prev = this.lastPlanCore;
        const createdAt = typeof prev?.createdAt === 'number' ? prev.createdAt : Number(proposed.createdAt || Date.now());
        const prevAt = typeof prev?.updatedAt === 'number' ? prev.updatedAt : 0;
        batch.set(targetRef, {
          ...proposed,
          createdAt,
          updatedAt: Math.max(createdAt, Number(proposed.updatedAt || Date.now()), prevAt),
          updatedBy: uid,
          updatedAtServer: serverTimestamp(),
        });
      } else if (req.targetCollection === 'meta/progress') {
        const prev = this.lastProgressCore;
        const mergedCore = {
          version: typeof proposed.version === 'number' ? proposed.version : typeof prev?.version === 'number' ? prev.version : 3,
          activeDay: typeof proposed.activeDay === 'number' ? proposed.activeDay : typeof prev?.activeDay === 'number' ? prev.activeDay : 1,
          budgetCap: typeof proposed.budgetCap === 'number' ? proposed.budgetCap : typeof prev?.budgetCap === 'number' ? prev.budgetCap : 50000,
          cashBuffer: typeof proposed.cashBuffer === 'string' ? proposed.cashBuffer : typeof prev?.cashBuffer === 'string' ? prev.cashBuffer : '',
        };
        batch.set(targetRef, {
          ...mergedCore,
          updatedBy: uid,
          updatedAt: serverTimestamp(),
        });
      } else {
        batch.set(targetRef, { ...proposed, updatedBy: uid, updatedAt: serverTimestamp() });
      }
      batch.update(reqRef, {
        status: 'accepted',
        resolvedByUid: uid,
        resolutionNote: note,
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
      void this.logActivity(code, 'conflicts', 'conflict_accepted', `Accepted: ${req.summary}`, note);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: this.friendlyError(err) };
    }
  }

  public async rejectChangeRequest(reqId: string, resolutionNote = ''): Promise<{ ok: boolean; error?: string }> {
    if (!this.user || !this.activeTripCode || this.ownerUid !== this.user.uid) {
      return { ok: false, error: 'Only the trip owner can reject change requests.' };
    }
    if (!(await this.verifyLeaseActiveOrPause())) {
      return { ok: false, error: `Syncing paused — active on ${this.pausedByDeviceLabel || 'another device'}.` };
    }
    const req = this.changeRequests.find((r) => r.id === reqId);
    if (!req || req.status !== 'pending') return { ok: false, error: 'Change request is no longer pending.' };
    const code = this.activeTripCode;
    const note = resolutionNote.trim().slice(0, 240);
    try {
      await updateDoc(doc(db, 'trips', code, 'changeRequests', reqId), {
        status: 'rejected',
        resolvedByUid: this.user.uid,
        resolutionNote: note,
        updatedAt: serverTimestamp(),
      });
      void this.logActivity(code, 'conflicts', 'conflict_rejected', `Rejected: ${req.summary}`, note);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: this.friendlyError(err) };
    }
  }

  public async resolveConflictKeepBoth(reqId: string, resolutionNote = ''): Promise<{ ok: boolean; error?: string }> {
    if (!this.user || !this.activeTripCode || this.ownerUid !== this.user.uid) {
      return { ok: false, error: 'Only the trip owner can resolve conflicts.' };
    }
    if (!(await this.verifyLeaseActiveOrPause())) {
      return { ok: false, error: `Syncing paused — active on ${this.pausedByDeviceLabel || 'another device'}.` };
    }
    const req = this.changeRequests.find((r) => r.id === reqId);
    if (!req || req.status !== 'pending') return { ok: false, error: 'Change request is no longer pending.' };
    const proposed = safeParseJsonRecord(req.proposedJson);
    if (!proposed) return this.rejectChangeRequest(reqId, resolutionNote || 'Kept existing version.');
    const code = this.activeTripCode;
    const uid = this.user.uid;
    const note = resolutionNote.trim().slice(0, 240);
    const copyId = `${req.targetDocId.slice(0, 80)}_copy_${Date.now().toString(36)}`.slice(0, 128);
    const batch = writeBatch(db);
    try {
      if (req.targetCollection === 'expenses') {
        const clean = sanitizeExpenseForFirestore(
          {
            ...proposed,
            id: copyId,
            title: `${String(proposed.title || 'Expense').slice(0, 108)} (copy)`,
            createdByUid: uid,
            updatedByUid: uid,
          },
          this.cb.getLocalPlan()?.totalDays || 60
        );
        if (!clean) return { ok: false, error: 'Invalid expense payload.' };
        batch.set(doc(db, 'trips', code, 'expenses', copyId), {
          ...serializeExpenseForFirestore(clean),
          createdByUid: uid,
          updatedByUid: uid,
          serverCreatedAt: serverTimestamp(),
          serverUpdatedAt: serverTimestamp(),
        });
      } else if (req.targetCollection === 'stopNotes') {
        batch.set(doc(db, 'trips', code, 'stopNotes', copyId), {
          ...proposed,
          note: `${String(proposed.note || '').slice(0, 960)}`.trim(),
          updatedBy: uid,
          updatedAt: serverTimestamp(),
        });
      } else {
        return { ok: false, error: 'Keep Both is supported for expenses and notes.' };
      }
      batch.update(doc(db, 'trips', code, 'changeRequests', reqId), {
        status: 'kept_both',
        resolvedByUid: uid,
        resolutionNote: note,
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
      void this.logActivity(code, 'conflicts', 'conflict_kept_both', `Kept both versions: ${req.summary}`, note);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: this.friendlyError(err) };
    }
  }

  public async cancelChangeRequest(reqId: string): Promise<{ ok: boolean; error?: string }> {
    if (!this.user || !this.activeTripCode) return { ok: false, error: 'Not signed in.' };
    if (!(await this.verifyLeaseActiveOrPause())) {
      return { ok: false, error: `Syncing paused — active on ${this.pausedByDeviceLabel || 'another device'}.` };
    }
    const code = this.activeTripCode;
    const req = this.changeRequests.find((r) => r.id === reqId);
    try {
      await deleteDoc(doc(db, 'trips', code, 'changeRequests', reqId));
      if (req) void this.logActivity(code, 'conflicts', 'conflict_withdrawn', `Withdrew proposal: ${req.summary}`);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: this.friendlyError(err) };
    }
  }

  public notifyProgressChange(): void {
    if (!this.user || !this.activeTripCode || this.applyingRemote) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.pushProgressNow();
    }, 1000);
  }

  public flushPendingSync(): void {
    if (!this.user || !this.activeTripCode || this.applyingRemote) return;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
      void this.pushProgressNow();
    }
    if (!this.deviceSessionPaused) {
      void this.flushOutboxNow();
    }
  }

  private async pushProgressNow(skipLeaseCheck = false): Promise<void> {
    if (!this.user || !this.activeTripCode || this.applyingRemote) return;
    const raw = this.cb.getLocalProgress();
    if (!raw) return;
    const split = splitProgressForSubcollections(raw as unknown as TripProgress);
    const digest = JSON.stringify(split);
    if (digest === this.lastProgressDigest) return;

    const uid = this.user.uid;
    const code = this.activeTripCode;
    const isOwner = Boolean(this.ownerUid && this.ownerUid === uid);
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    const paused = this.deviceSessionPaused;
    const deferToOutbox = isOffline || paused;
    const authorName = (this.user.displayName || this.user.email || 'Collaborator').slice(0, 80);

    const prevCore = this.lastProgressCore;
    const budgetChanged =
      prevCore != null &&
      (prevCore.budgetCap !== split.core.budgetCap || prevCore.cashBuffer !== split.core.cashBuffer);

    const queuedOutboxOps: OutboxOp[] = [];
    const queueOp = (
      targetCollection: SyncTargetCollection,
      targetDocId: string,
      opType: 'upsert' | 'delete',
      baseValue: Record<string, unknown> | null,
      proposedValue: Record<string, unknown> | null,
      summary: string
    ) => {
      const now = Date.now();
      queuedOutboxOps.push({
        opId: makeOutboxOpId(),
        opType,
        targetCollection,
        targetDocId,
        summary: summary.slice(0, 140),
        baseValue,
        proposedValue,
        authorUid: uid,
        authorName,
        createdAtMs: now,
        updatedAtMs: now,
      });
    };

    const ops: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
    if (prevCore && (budgetChanged || (!deferToOutbox && prevCore.version !== split.core.version))) {
      if (budgetChanged && !isOwner) {
        // Protected budget fields require owner approval via changeRequests.
        queueOp(
          'meta/progress',
          'progress',
          'upsert',
          { ...prevCore } as unknown as Record<string, unknown>,
          { ...split.core } as unknown as Record<string, unknown>,
          `Budget cap / cash buffer update (₹${split.core.budgetCap.toLocaleString('en-IN')})`
        );
      } else if (deferToOutbox) {
        queueOp(
          'meta/progress',
          'progress',
          'upsert',
          { ...prevCore } as unknown as Record<string, unknown>,
          { ...split.core } as unknown as Record<string, unknown>,
          `Budget update (₹${split.core.budgetCap.toLocaleString('en-IN')})`
        );
      } else {
        ops.push((b) =>
          b.set(doc(db, 'trips', code, 'meta', 'progress'), {
            ...split.core,
            updatedBy: uid,
            updatedAt: serverTimestamp(),
          })
        );
      }
    } else if (!prevCore && isOwner && !deferToOutbox) {
      ops.push((b) =>
        b.set(doc(db, 'trips', code, 'meta', 'progress'), {
          ...split.core,
          updatedBy: uid,
          updatedAt: serverTimestamp(),
        })
      );
    }

    const onlineActivitySummaries: Array<{ action: string; summary: string; detail?: string }> = [];
    if (budgetChanged && isOwner && !deferToOutbox) {
      onlineActivitySummaries.push({
        action: 'budget_updated',
        summary: `Updated budget cap to ₹${split.core.budgetCap.toLocaleString('en-IN')}`,
        detail: split.core.cashBuffer ? `Cash target ₹${split.core.cashBuffer}` : '',
      });
    }

    const localPlan = this.cb.getLocalPlan();
    const labelLookup = buildTripLabelLookup(localPlan, {
      customStops: [
        ...(Array.isArray((raw as { customStops?: unknown }).customStops)
          ? ((raw as { customStops: TripProgress['customStops'] }).customStops)
          : []),
        ...Object.values(this.lastCustomStops).map((cs) => ({
          id: cs.id,
          day: cs.day,
          slot: cs.slot,
          time: cs.time,
          title: cs.title,
          desc: cs.desc,
          highlights: cs.highlights,
          tags: cs.tags,
          maps: [],
          est: cs.est,
          estNote: cs.estNote,
          transitAfter: cs.transitAfter,
        })),
      ],
      customPacking: [
        ...(Array.isArray((raw as { customPacking?: unknown }).customPacking)
          ? ((raw as { customPacking: TripProgress['customPacking'] }).customPacking)
          : []),
        ...Object.values(this.lastCustomPacking).map((cp) => ({
          id: cp.id,
          text: cp.text,
          phase: cp.phase,
        })),
      ],
    });

    const pushDiff = <T extends Record<string, unknown>>(
      sub: SyncTargetCollection,
      prev: Record<string, T>,
      next: Record<string, T>
    ) => {
      const { upserts, deletes } = diffRecordMap(prev, next);
      for (const [id, val] of upserts) {
        const opKind: 'add' | 'update' = prev[id] ? 'update' : 'add';
        const natural = describeProgressActivity(sub, val, prev[id], labelLookup, opKind);
        if (deferToOutbox) {
          queueOp(sub, id, 'upsert', prev[id] ? { ...prev[id] } : null, { ...val }, natural);
        } else {
          ops.push((b) =>
            b.set(doc(db, 'trips', code, sub, id), {
              ...val,
              updatedBy: uid,
              updatedAt: serverTimestamp(),
            })
          );
          if (onlineActivitySummaries.length < 3) {
            onlineActivitySummaries.push({
              action: `${prev[id] ? 'updated' : 'added'}_${sub}`,
              summary: natural,
            });
          }
        }
      }
      for (const id of deletes) {
        const natural = describeProgressActivity(sub, undefined, prev[id], labelLookup, 'remove');
        if (deferToOutbox) {
          queueOp(sub, id, 'delete', prev[id] ? { ...prev[id] } : null, null, natural);
        } else {
          ops.push((b) => b.delete(doc(db, 'trips', code, sub, id)));
          if (onlineActivitySummaries.length < 3) {
            onlineActivitySummaries.push({
              action: `removed_${sub}`,
              summary: natural,
            });
          }
        }
      }
    };

    pushDiff(
      'stopNotes',
      this.lastStopNotes as unknown as Record<string, Record<string, unknown>>,
      split.stopNotes as unknown as Record<string, Record<string, unknown>>
    );
    pushDiff(
      'wallet',
      this.lastWallet as unknown as Record<string, Record<string, unknown>>,
      split.wallet as unknown as Record<string, Record<string, unknown>>
    );
    pushDiff(
      'customStops',
      this.lastCustomStops as unknown as Record<string, Record<string, unknown>>,
      split.customStops as unknown as Record<string, Record<string, unknown>>
    );
    pushDiff(
      'customPacking',
      this.lastCustomPacking as unknown as Record<string, Record<string, unknown>>,
      split.customPacking as unknown as Record<string, Record<string, unknown>>
    );
    pushDiff(
      'progressFlags',
      this.lastProgressFlags as unknown as Record<string, Record<string, unknown>>,
      split.flags as unknown as Record<string, Record<string, unknown>>
    );

    if (!ops.length && !queuedOutboxOps.length) {
      this.lastProgressDigest = digest;
      return;
    }

    // Re-check single-device lease right before any direct Firestore commit so a race
    // before onSnapshot fires can never push edits from a superseded device.
    if (ops.length > 0 && !skipLeaseCheck && !(await this.verifyLeaseActiveOrPause())) {
      await this.pushProgressNow(true);
      return;
    }

    const prevSnapshot = {
      core: this.lastProgressCore,
      stopNotes: this.lastStopNotes,
      wallet: this.lastWallet,
      customStops: this.lastCustomStops,
      customPacking: this.lastCustomPacking,
      flags: this.lastProgressFlags,
      digest: this.lastProgressDigest,
    };

    // Preserve remote protected budget fields locally when non-owner proposed a budget change.
    const nextCore = budgetChanged && !isOwner && prevCore ? { ...split.core, budgetCap: prevCore.budgetCap, cashBuffer: prevCore.cashBuffer } : split.core;

    this.lastProgressCore = nextCore;
    this.lastStopNotes = split.stopNotes;
    this.lastWallet = split.wallet;
    this.lastCustomStops = split.customStops;
    this.lastCustomPacking = split.customPacking;
    this.lastProgressFlags = split.flags;
    this.lastProgressDigest = digest;

    for (const qop of queuedOutboxOps) {
      enqueueOutboxOp(this.outboxStorage, uid, code, qop);
    }

    try {
      for (let i = 0; i < ops.length; i += 400) {
        const batch = writeBatch(db);
        for (const fn of ops.slice(i, i + 400)) fn(batch);
        await batch.commit();
      }
      if (!deferToOutbox) {
        for (const ev of onlineActivitySummaries) {
          void this.logActivity(code, 'plan', ev.action, ev.summary, ev.detail || '');
        }
      }
      if (paused) {
        this.emit(
          'offline',
          `Syncing paused — active on ${this.pausedByDeviceLabel || 'another device'}.`
        );
      } else if (queuedOutboxOps.length > 0 && !isOffline) {
        void this.flushOutboxNow();
        this.cb.onNotice?.('Budget change sent to the trip owner for approval.');
      } else if (isOffline && queuedOutboxOps.length > 0) {
        const count = loadOutbox(this.outboxStorage, uid, code).length;
        this.emit('offline', `Offline — ${count} change${count === 1 ? '' : 's'} queued and will sync when reconnected.`);
      } else if (!isOffline) {
        this.emit('synced', `Live synced · ${this.memberUids.length || 1} ${(this.memberUids.length || 1) === 1 ? 'person' : 'people'} connected`);
      }
    } catch (err) {
      this.lastProgressCore = prevSnapshot.core;
      this.lastStopNotes = prevSnapshot.stopNotes;
      this.lastWallet = prevSnapshot.wallet;
      this.lastCustomStops = prevSnapshot.customStops;
      this.lastCustomPacking = prevSnapshot.customPacking;
      this.lastProgressFlags = prevSnapshot.flags;
      this.lastProgressDigest = prevSnapshot.digest;
      this.emit('error', this.friendlyError(err));
    }
  }

  private friendlyError(err: unknown): string {
    const code =
      err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
        ? (err as { code: string }).code
        : '';
    if (code.startsWith('auth/')) {
      return classifyAuthError(err, this.getCurrentHost()).message;
    }
    const raw = err instanceof Error ? err.message : String(err || '');
    if (/Quota exceeded/i.test(raw)) {
      return 'Daily free Firestore quota reached — resets at midnight Pacific. Local edits stay safe.';
    }
    if (/Missing or insufficient permissions/i.test(raw)) {
      return 'Could not access that Trip Space. Make sure your Google account is verified and the code is correct.';
    }
    if (/offline/i.test(raw)) {
      return 'Offline — changes are saved locally and will sync automatically when online.';
    }
    return 'Cloud sync paused temporarily. Your edits stay safely saved on this device.';
  }
}
