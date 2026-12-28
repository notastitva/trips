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
  getDocs,
  getFirestore,
  initializeFirestore,
  limit,
  onSnapshot,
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
import { recordClientError } from './shared/telemetry.ts';
import {
  INVITE_DEFAULT_TTL_MS,
  INVITE_ID_RE,
  INVITE_TOKEN_RE,
  MAX_PENDING_INVITES,
  buildEmailInviteUrl,
  buildPhoneInviteUrl,
  buildSmsInviteUrl,
  buildWhatsAppInviteUrl,
  computeEmailInviteId,
  computeEmailInviteTargetHash,
  computeInboxEmailHash,
  computePhoneInviteId,
  computePhoneInviteTargetHash,
  generateInviteSecretToken,
  isInviteAlreadyActiveMember,
  maskEmail,
  maskPhone,
  normalizeInviteEmail,
  normalizePhoneE164,
  parseInviteFragment,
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
import { CLOUD_HINT_KEY } from './shared/tripStore.ts';

export { normalizeTripCode, sanitizeProgressForFirestore };
export type { AuthErrorInfo, AuthSignInResult };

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
  reason?: 'not_configured' | 'provider_error' | 'offline' | 'error';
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
  hasPendingInviteLink: boolean;
  pendingInviteKind: '' | 'email' | 'phone';
  pendingInviteCode: string;
  tripIds: string[];
  isOwner: boolean;
  syncState: 'idle' | 'connecting' | 'synced' | 'saving' | 'offline' | 'error';
  message: string;
  authError: AuthErrorInfo | null;
}

export interface CreatedEmailInvite {
  inviteId: string;
  shareUrl: string;
  displayHint: string;
  inboxHash: string;
  emailSent?: boolean;
  emailReason?: InviteEmailDeliveryResult['reason'];
}

export interface CreatedPhoneInvite {
  inviteId: string;
  inviteUrl: string;
  whatsappUrl: string;
  smsUrl: string;
  displayHint: string;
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
}

export class GroupCloudSync {
  private cb: GroupCloudCallbacks;
  private user: User | null = null;
  private activeTripCode = '';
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
  private knownSettlementIds = new Set<string>();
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
    this.knownSettlementIds.clear();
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
          ...(invite.secretToken && INVITE_TOKEN_RE.test(invite.secretToken)
            ? { secretToken: invite.secretToken }
            : {}),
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
      const parsed = JSON.parse(raw) as { tripCode?: unknown; secretToken?: unknown; savedAt?: unknown };
      const savedAt = typeof parsed.savedAt === 'number' ? parsed.savedAt : 0;
      if (!savedAt || Date.now() - savedAt > PENDING_INVITE_SESSION_TTL_MS) return null;
      const tripCode = typeof parsed.tripCode === 'string' ? normalizeTripCode(parsed.tripCode) : '';
      if (!TRIP_CODE_RE.test(tripCode)) return null;
      const tok = typeof parsed.secretToken === 'string' ? parsed.secretToken.trim().toLowerCase() : '';
      return {
        tripCode,
        ...(tok && INVITE_TOKEN_RE.test(tok) ? { secretToken: tok } : {}),
      };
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
      const fromFragment = parseInviteFragment(window.location.hash || '');
      if (fromFragment) {
        this.pendingInvite = fromFragment;
        // Strip secret invite token from address bar & history immediately
        const url = new URL(window.location.href);
        url.hash = '';
        window.history.replaceState(null, '', url.toString());
        return;
      }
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
      hasPendingInviteLink: Boolean(this.pendingInvite?.tripCode),
      pendingInviteKind: this.pendingInvite
        ? this.pendingInvite.secretToken
          ? 'phone'
          : 'email'
        : '',
      pendingInviteCode: this.pendingInvite?.tripCode || '',
      tripIds: this.tripIds,
      isOwner: Boolean(this.user && this.ownerUid && this.ownerUid === this.user.uid),
      syncState,
      message,
      authError: this.lastAuthError,
    });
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

  private cleanupListeners(): void {
    this.cleanupInvitesListener();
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

  private async handleAuthChanged(u: User | null): Promise<void> {
    this.cleanupListeners();
    this.cleanupInboxListener();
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
          ? 'Sign in with your verified Google account to accept this private trip invite.'
          : 'Sign in with Google to sync trips live. Only invited Google accounts or single-use contact links can join.'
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
      if (this.pendingInvite) {
        const pending = this.pendingInvite;
        this.pendingInvite = null;
        await this.joinTripSpace(pending.tripCode, pending.secretToken);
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

      if (savedCode) {
        this.attachTripListeners(savedCode);
      } else {
        this.emit('idle', 'Signed in — share your trip and invite people by Google email or contact number.');
      }
    } catch (err) {
      this.emit('error', this.friendlyError(err));
    }
  }

  private async upsertUserProfile(activeTripCode: string, addTripCode?: string, removeTripCode?: string): Promise<void> {
    if (!this.user) return;
    const uid = this.user.uid;
    const userRef = doc(db, 'users', uid);
    const displayName = (this.user.displayName || this.user.email || 'Traveler').trim().slice(0, 80) || 'Traveler';

    try {
      const existing = await getDoc(userRef);
      const nextTripIds = new Set<string>(this.tripIds);
      if (existing.exists() && Array.isArray(existing.data().tripIds)) {
        for (const c of existing.data().tripIds) {
          if (typeof c === 'string' && TRIP_CODE_RE.test(c)) nextTripIds.add(c);
        }
      }
      if (addTripCode && TRIP_CODE_RE.test(addTripCode)) nextTripIds.add(addTripCode);
      if (removeTripCode) nextTripIds.delete(removeTripCode);
      const tripIdsArr = Array.from(nextTripIds).slice(0, 20);
      this.tripIds = tripIdsArr;

      if (existing.exists()) {
        await updateDoc(userRef, {
          activeTripCode,
          displayName,
          tripIds: tripIdsArr,
          updatedAt: serverTimestamp(),
        });
      } else {
        await setDoc(userRef, {
          uid,
          activeTripCode,
          displayName,
          tripIds: tripIdsArr,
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
    this.lastAuthError = null;
    await signOut(auth);
    this.emit('idle', 'Signed out. Local trips remain saved safely on this device.');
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
    const legsSummary = plan.legs.map((l) => l.name).join(' → ').slice(0, 160);
    const myColor = TRAVELER_COLORS[0];

    this.emit('saving', 'Creating private Group Trip Space…');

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
            ...clean,
            createdByUid: uid,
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
      handleFirestoreError(err, OperationType.CREATE, `trips/${code}`);
    }

    await this.upsertUserProfile(code, code);
    this.attachTripListeners(code);
    return code;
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
    return this.sendInviteEmailViaApi(code, email, shareUrl);
  }

  public async createPhoneInvite(rawPhone: string, rawLabel = ''): Promise<CreatedPhoneInvite> {
    if (!this.user || !this.activeTripCode || this.ownerUid !== this.user.uid) {
      throw new Error('Only the trip owner can invite collaborators.');
    }
    const phoneE164 = normalizePhoneE164(rawPhone);
    if (!phoneE164) {
      throw new Error('Enter a valid contact number (e.g., 9876543210 or +1 415 555 2671).');
    }
    if (this.invites.filter((i) => i.status === 'pending').length >= MAX_PENDING_INVITES) {
      throw new Error(`Maximum of ${MAX_PENDING_INVITES} pending invites reached. Revoke an old invite first.`);
    }

    const code = this.activeTripCode;
    const secretToken = generateInviteSecretToken();
    const targetHash = await computePhoneInviteTargetHash(code, secretToken);
    const inviteId = `p_${targetHash}`;
    const displayHint = maskPhone(phoneE164);
    const label = sanitizeInviteLabel(rawLabel);
    const expiresAt = Timestamp.fromMillis(Date.now() + INVITE_DEFAULT_TTL_MS);

    // Raw phone number & raw secretToken are NEVER written to Firestore!
    try {
      await setDoc(doc(db, 'trips', code, 'invites', inviteId), {
        id: inviteId,
        kind: 'phone',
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
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `trips/${code}/invites/[REDACTED]`);
    }

    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    const pathname = typeof window !== 'undefined' ? window.location.pathname : '/';
    const inviteUrl = buildPhoneInviteUrl(origin, pathname, code, secretToken);
    const tripTitle = this.cb.getLocalPlan()?.title || 'our trip';
    const whatsappUrl = buildWhatsAppInviteUrl(phoneE164, tripTitle, inviteUrl);
    const smsUrl = buildSmsInviteUrl(phoneE164, tripTitle, inviteUrl);

    return { inviteId, inviteUrl, whatsappUrl, smsUrl, displayHint };
  }

  public async revokeInvite(inviteId: string, inboxHash?: string): Promise<void> {
    if (!this.user || !this.activeTripCode || this.ownerUid !== this.user.uid) return;
    if (!INVITE_ID_RE.test(inviteId)) return;
    const code = this.activeTripCode;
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
    } catch (err) {
      this.emit('error', this.friendlyError(err));
    }
  }

  public async deleteInvite(inviteId: string, inboxHash?: string): Promise<void> {
    if (!this.user || !this.activeTripCode || this.ownerUid !== this.user.uid) return;
    if (!INVITE_ID_RE.test(inviteId)) return;
    const code = this.activeTripCode;
    try {
      const batch = writeBatch(db);
      batch.delete(doc(db, 'trips', code, 'invites', inviteId));
      if (inboxHash && INVITE_TOKEN_RE.test(inboxHash)) {
        batch.delete(doc(db, 'emailInboxes', inboxHash, 'invites', code));
      }
      await batch.commit();
    } catch (err) {
      this.emit('error', this.friendlyError(err));
    }
  }

  public async acceptInboxInvite(tripCode: string): Promise<{ ok: boolean; error?: string }> {
    return this.joinTripSpace(tripCode);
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

  public async listCloudTripSummaries(): Promise<CloudTripSummary[]> {
    if (!this.user || !this.tripIds.length) return [];
    const uid = this.user.uid;
    const codes = this.tripIds.slice(0, 20);
    const results = await Promise.allSettled(
      codes.map(async (code): Promise<CloudTripSummary | null> => {
        const snap = await getDoc(doc(db, 'trips', code));
        if (!snap.exists()) return null;
        const d = snap.data();
        const members = Array.isArray(d.memberUids) ? d.memberUids : [];
        return {
          code,
          title: typeof d.title === 'string' ? d.title : code,
          dateLabel: typeof d.dateLabel === 'string' ? d.dateLabel : '',
          legsSummary: typeof d.legsSummary === 'string' ? d.legsSummary : '',
          totalDays: typeof d.totalDays === 'number' ? d.totalDays : 1,
          travelerCount: typeof d.travelerCount === 'number' ? d.travelerCount : 1,
          memberCount: members.length || 1,
          isOwner: d.ownerUid === uid,
        };
      })
    );
    const out: CloudTripSummary[] = [];
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value) out.push(r.value);
    }
    return out;
  }

  public async joinTripSpace(
    rawInput: string,
    secretToken?: string
  ): Promise<{ ok: boolean; error?: string }> {
    const parsedInput = parseJoinInput(rawInput);
    const normalized = parsedInput ? parsedInput.tripCode : normalizeTripCode(rawInput);
    const rawTok = secretToken || parsedInput?.secretToken;
    const cleanToken = rawTok ? String(rawTok).trim().toLowerCase() : undefined;

    if (!this.user) {
      if (TRIP_CODE_RE.test(normalized)) {
        this.pendingInvite = {
          tripCode: normalized,
          secretToken: cleanToken && INVITE_TOKEN_RE.test(cleanToken) ? cleanToken : undefined,
        };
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
      const msg = 'Enter a valid Trip Code (e.g., JPR-XXXXXXXXXXXX) or paste your private invite link.';
      this.emit('error', msg);
      return { ok: false, error: msg };
    }

    const uid = this.user.uid;
    const displayName = (this.user.displayName || this.user.email || 'Traveler').trim().slice(0, 60) || 'Traveler';
    const tripRef = doc(db, 'trips', normalized);
    this.emit('connecting', `Verifying invite for ${normalized}…`);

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
      try {
        if (cleanToken && INVITE_TOKEN_RE.test(cleanToken)) {
          inviteId = await computePhoneInviteId(normalized, cleanToken);
        } else if (this.user.email) {
          inviteId = await computeEmailInviteId(normalized, this.user.email);
        } else {
          const msg = 'You need an email invite or a single-use contact invite link to join this trip.';
          this.emit('error', msg);
          return { ok: false, error: msg };
        }
      } catch (err) {
        const msg = this.friendlyError(err);
        this.emit('error', msg);
        return { ok: false, error: msg };
      }

      try {
        assignedColor = TRAVELER_COLORS[Math.floor(Math.random() * TRAVELER_COLORS.length)];
        // Two-sided atomic batch: Rules enforce both sides together (no replay, no open join!)
        const batch = writeBatch(db);
        const inviteRef = doc(db, 'trips', normalized, 'invites', inviteId);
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
        await batch.commit();
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/not-found|No document to update/i.test(msg)) {
          const friendly =
            'No active invite found for your account or link. Ask the trip owner to invite your Google email or send a fresh private contact link.';
          this.emit('error', friendly);
          return { ok: false, error: friendly };
        }
        if (/Missing or insufficient permissions/i.test(msg)) {
          const friendly =
            'Invite denied — this trip is invite-only. Your Google email must be invited or you must open an unexpired, unused private invite link.';
          this.emit('error', friendly);
          return { ok: false, error: friendly };
        }
        const friendly = this.friendlyError(err);
        this.emit('error', friendly);
        return { ok: false, error: friendly };
      }
    }

    // Only once verified & joined do we add the collaborator as a trip traveler
    if (!alreadyMember) {
      await this.ensureVerifiedTravelerEntry(normalized, uid, displayName, assignedColor);
    }

    await this.upsertUserProfile(normalized, normalized);
    this.attachTripListeners(normalized);
    return { ok: true };
  }

  private async ensureVerifiedTravelerEntry(
    tripCode: string,
    uid: string,
    displayName: string,
    color: string
  ): Promise<void> {
    try {
      const entriesSnap = await getDocs(query(collection(db, 'trips', tripCode, 'planEntries'), limit(500)));
      let travelerCount = 0;
      let alreadyListed = false;
      entriesSnap.forEach((d) => {
        const raw = d.data() as { kind?: unknown; payloadJson?: unknown };
        if (raw.kind !== 'traveler' || typeof raw.payloadJson !== 'string') return;
        travelerCount += 1;
        try {
          const parsed = JSON.parse(raw.payloadJson) as { uid?: unknown };
          if (parsed && parsed.uid === uid) alreadyListed = true;
        } catch {
          /* skip malformed legacy JSON */
        }
      });
      if (alreadyListed || travelerCount >= 20) return;
      const id = toSafeDocId('tr', uid);
      const traveler: Traveler = {
        id,
        name: displayName.trim().slice(0, 40) || 'Traveler',
        uid,
        color,
        isGuest: false,
      };
      const json = JSON.stringify(traveler);
      if (json.length > 8000) return;
      const batch = writeBatch(db);
      batch.set(doc(db, 'trips', tripCode, 'planEntries', id), {
        id,
        kind: 'traveler',
        sortOrder: travelerCount,
        payloadJson: json,
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });
      batch.update(doc(db, 'trips', tripCode), {
        travelerCount: Math.max(1, Math.min(20, travelerCount + 1)),
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
    } catch {
      /* Non-fatal: collaborator is already a verified member; traveler entry syncs on next update */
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
      const plan = this.cb.getLocalPlan();
      if (plan) {
        const nextTravelers = plan.travelers.map((t) =>
          t.uid === memberUid ? { ...t, uid: undefined, isFormer: true } : t
        );
        nextTravelers.forEach((t, i) => {
          const orig = plan.travelers[i];
          if (orig && orig.uid === memberUid) {
            const json = JSON.stringify(t);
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
      await updateDoc(doc(db, 'trips', this.activeTripCode), {
        ownerUid: newOwnerUid,
        updatedBy: this.user.uid,
        updatedAt: serverTimestamp(),
      });
      this.ownerUid = newOwnerUid;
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

    if (this.ownerUid === uid && this.memberUids.length <= 1) {
      this.cleanupListeners();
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
        handleFirestoreError(err, OperationType.DELETE, `trips/${code}`);
      }
      await this.upsertUserProfile('', undefined, code);
      this.activeTripCode = '';
      this.ownerUid = '';
      this.memberUids = [];
      this.resetSubcollectionCaches();
      this.emit('idle', `Permanently deleted Trip Space ${code}. Local copy stays saved on this device.`);
      return;
    }

    if (this.ownerUid === uid) {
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
      handleFirestoreError(err, OperationType.UPDATE, `trips/${code}`);
    }
    await this.upsertUserProfile('', undefined, code);
    this.activeTripCode = '';
    this.ownerUid = '';
    this.memberUids = [];
    this.resetSubcollectionCaches();
    this.emit('idle', 'Left that shared trip.');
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
    const cleanList = travelers.slice(0, 20);
    const nextTravelerEntries: Record<string, PlanEntryDoc> = {};
    cleanList.forEach((t, i) => {
      const json = JSON.stringify(t);
      if (json.length > 8000) return;
      const id = toSafeDocId('tr', t.id || String(i));
      nextTravelerEntries[id] = {
        id,
        kind: 'traveler',
        sortOrder: i,
        payloadJson: json,
      };
    });
    const prevTravelerEntries: Record<string, PlanEntryDoc> = {};
    for (const [id, entry] of Object.entries(this.lastPlanEntries)) {
      if (entry.kind === 'traveler') prevTravelerEntries[id] = entry;
    }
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

  public async pushPlan(plan: TripDefinition): Promise<void> {
    if (!this.user || !this.activeTripCode || this.applyingRemote) return;
    const digest = JSON.stringify(plan);
    if (digest === this.lastPlanDigest) return;
    this.lastPlanDigest = digest;
    const uid = this.user.uid;
    const code = this.activeTripCode;

    try {
      if (!this.lastPlanCore) {
        const metaSnap = await getDoc(doc(db, 'trips', code, 'meta', 'plan'));
        if (metaSnap.exists()) {
          this.lastPlanCore = metaSnap.data() as Record<string, unknown>;
        }
      }

      const splitPlan = splitPlanForSubcollections(plan);
      const nextEntries: Record<string, PlanEntryDoc> = {};
      for (const e of splitPlan.entries) nextEntries[e.id] = e;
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
      this.lastPlanCore = coreToWrite as unknown as Record<string, unknown>;
      this.lastPlanEntries = nextEntries;
      this.lastPlanStops = nextStops;
      this.hasSubcollectionPlan = true;
    } catch (err) {
      this.lastPlanDigest = '';
      this.emit('error', this.friendlyError(err));
    }
  }

  public async pushExpense(expense: ExpenseEntry): Promise<void> {
    if (!this.user || !this.activeTripCode) return;
    const plan = this.cb.getLocalPlan();
    const clean = sanitizeExpenseForFirestore(
      { ...expense, createdByUid: expense.createdByUid || this.user.uid, updatedByUid: this.user.uid },
      plan?.totalDays || 60
    );
    if (!clean) return;
    const ref = doc(db, 'trips', this.activeTripCode, 'expenses', clean.id);
    let prevUpdatedAt = this.knownExpenseUpdatedAt.get(clean.id);
    try {
      if (prevUpdatedAt === undefined) {
        const snap = await getDoc(ref);
        if (snap.exists()) {
          const remoteUpdatedAt = snap.data().updatedAt;
          prevUpdatedAt = typeof remoteUpdatedAt === 'number' ? remoteUpdatedAt : clean.createdAt;
        }
      }
      if (prevUpdatedAt !== undefined) {
        const nextUpdatedAt = Math.max(clean.updatedAt, prevUpdatedAt);
        const { id: _id, createdByUid: _cby, createdAt: _cat, ...mutable } = clean;
        await updateDoc(ref, {
          ...mutable,
          updatedByUid: this.user.uid,
          updatedAt: nextUpdatedAt,
          serverUpdatedAt: serverTimestamp(),
        });
        this.knownExpenseUpdatedAt.set(clean.id, nextUpdatedAt);
      } else {
        await setDoc(ref, {
          ...clean,
          createdByUid: clean.createdByUid || this.user.uid,
          updatedByUid: this.user.uid,
          serverCreatedAt: serverTimestamp(),
          serverUpdatedAt: serverTimestamp(),
        });
        this.knownExpenseUpdatedAt.set(clean.id, clean.updatedAt);
      }
    } catch (err) {
      this.emit('error', this.friendlyError(err));
    }
  }

  public async deleteExpense(expenseId: string): Promise<void> {
    if (!this.user || !this.activeTripCode || !expenseId) return;
    try {
      await deleteDoc(doc(db, 'trips', this.activeTripCode, 'expenses', expenseId));
      this.knownExpenseUpdatedAt.delete(expenseId);
    } catch (err) {
      this.emit('error', this.friendlyError(err));
    }
  }

  public async pushSettlement(settlement: SettlementEntry): Promise<void> {
    if (!this.user || !this.activeTripCode) return;
    const clean = sanitizeSettlementForFirestore({
      ...settlement,
      createdByUid: settlement.createdByUid || this.user.uid,
      updatedByUid: this.user.uid,
    });
    if (!clean) return;
    const ref = doc(db, 'trips', this.activeTripCode, 'settlements', clean.id);
    try {
      if (!this.knownSettlementIds.has(clean.id)) {
        const snap = await getDoc(ref);
        if (snap.exists()) {
          this.knownSettlementIds.add(clean.id);
        }
      }
      if (this.knownSettlementIds.has(clean.id)) {
        const { id: _id, createdByUid: _cby, settledAt: _sat, ...mutable } = clean;
        await updateDoc(ref, {
          ...mutable,
          updatedByUid: this.user.uid,
          serverUpdatedAt: serverTimestamp(),
        });
      } else {
        await setDoc(ref, {
          ...clean,
          createdByUid: clean.createdByUid || this.user.uid,
          updatedByUid: this.user.uid,
          serverCreatedAt: serverTimestamp(),
          serverUpdatedAt: serverTimestamp(),
        });
        this.knownSettlementIds.add(clean.id);
      }
    } catch (err) {
      this.emit('error', this.friendlyError(err));
    }
  }

  public async deleteSettlement(settlementId: string): Promise<void> {
    if (!this.user || !this.activeTripCode || !settlementId) return;
    try {
      await deleteDoc(doc(db, 'trips', this.activeTripCode, 'settlements', settlementId));
      this.knownSettlementIds.delete(settlementId);
    } catch (err) {
      this.emit('error', this.friendlyError(err));
    }
  }

  public async clearTripExpensesAndSettlements(): Promise<void> {
    if (!this.user || !this.activeTripCode) return;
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
    this.resetSubcollectionCaches();
    this.activeTripCode = code;

    // 1. Metadata & Members
    this.unsubs.push(
      onSnapshot(
        doc(db, 'trips', code),
        (snap) => {
          if (!snap.exists()) {
            this.emit('error', `Trip Space ${code} no longer exists.`);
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
          snap.forEach((d) => {
            const clean = sanitizeExpenseForFirestore({ ...d.data(), id: d.id });
            if (clean) {
              map[clean.id] = clean;
              seen.set(clean.id, clean.updatedAt);
            }
          });
          this.knownExpenseUpdatedAt = seen;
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
          snap.forEach((d) => {
            const clean = sanitizeSettlementForFirestore({ ...d.data(), id: d.id });
            if (clean) {
              map[clean.id] = clean;
              seen.add(clean.id);
            }
          });
          this.knownSettlementIds = seen;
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
  }

  private async pushProgressNow(): Promise<void> {
    if (!this.user || !this.activeTripCode || this.applyingRemote) return;
    const raw = this.cb.getLocalProgress();
    if (!raw) return;
    const split = splitProgressForSubcollections(raw as unknown as TripProgress);
    const digest = JSON.stringify(split);
    if (digest === this.lastProgressDigest) return;

    const uid = this.user.uid;
    const code = this.activeTripCode;
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;

    const ops: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
    if (!this.lastProgressCore || JSON.stringify(this.lastProgressCore) !== JSON.stringify(split.core)) {
      ops.push((b) =>
        b.set(doc(db, 'trips', code, 'meta', 'progress'), {
          ...split.core,
          updatedBy: uid,
          updatedAt: serverTimestamp(),
        })
      );
    }

    const pushDiff = <T extends Record<string, unknown>>(
      sub: string,
      prev: Record<string, T>,
      next: Record<string, T>
    ) => {
      const { upserts, deletes } = diffRecordMap(prev, next);
      for (const [id, val] of upserts) {
        ops.push((b) =>
          b.set(doc(db, 'trips', code, sub, id), {
            ...val,
            updatedBy: uid,
            updatedAt: serverTimestamp(),
          })
        );
      }
      for (const id of deletes) {
        ops.push((b) => b.delete(doc(db, 'trips', code, sub, id)));
      }
    };

    pushDiff('stopNotes', this.lastStopNotes as unknown as Record<string, Record<string, unknown>>, split.stopNotes as unknown as Record<string, Record<string, unknown>>);
    pushDiff('wallet', this.lastWallet as unknown as Record<string, Record<string, unknown>>, split.wallet as unknown as Record<string, Record<string, unknown>>);
    pushDiff('customStops', this.lastCustomStops as unknown as Record<string, Record<string, unknown>>, split.customStops as unknown as Record<string, Record<string, unknown>>);
    pushDiff('customPacking', this.lastCustomPacking as unknown as Record<string, Record<string, unknown>>, split.customPacking as unknown as Record<string, Record<string, unknown>>);
    pushDiff('progressFlags', this.lastProgressFlags as unknown as Record<string, Record<string, unknown>>, split.flags as unknown as Record<string, Record<string, unknown>>);

    if (!ops.length) return;

    const prevSnapshot = {
      core: this.lastProgressCore,
      stopNotes: this.lastStopNotes,
      wallet: this.lastWallet,
      customStops: this.lastCustomStops,
      customPacking: this.lastCustomPacking,
      flags: this.lastProgressFlags,
      digest: this.lastProgressDigest,
    };

    this.lastProgressCore = split.core;
    this.lastStopNotes = split.stopNotes;
    this.lastWallet = split.wallet;
    this.lastCustomStops = split.customStops;
    this.lastCustomPacking = split.customPacking;
    this.lastProgressFlags = split.flags;
    this.lastProgressDigest = digest;

    try {
      for (let i = 0; i < ops.length; i += 400) {
        const batch = writeBatch(db);
        for (const fn of ops.slice(i, i + 400)) fn(batch);
        await batch.commit();
      }
      if (!isOffline) {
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
