import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  getRedirectResult,
  GoogleAuthProvider,
  onAuthStateChanged,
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
  onSnapshot,
  persistentLocalCache,
  persistentMultipleTabManager,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
  type Firestore,
  type Unsubscribe,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';
import {
  classifyAuthError,
  type AuthErrorInfo,
  type AuthSignInResult,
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
  computePhoneInviteId,
  computePhoneInviteTargetHash,
  generateInviteSecretToken,
  maskEmail,
  maskPhone,
  normalizeInviteEmail,
  normalizePhoneE164,
  parseInviteFragment,
  parseJoinInput,
  parseJoinSearch,
  sanitizeInviteDoc,
  sanitizeInviteLabel,
  type PendingInvitePayload,
  type TripInviteRecord,
} from './shared/invites.ts';
import {
  TRIP_CODE_RE,
  computeStateDiff,
  generateTripCode,
  normalizeTripCode,
  sanitizeExpenseForFirestore,
  sanitizeProgressForFirestore,
  sanitizeSettlementForFirestore,
} from './shared/stateSchema.ts';
import {
  TRAVELER_COLORS,
  sanitizeTripDefinition,
  slugifyPrefix,
  type ExpenseEntry,
  type SettlementEntry,
  type Traveler,
  type TripDefinition,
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

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);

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
  recordClientError('firestore_error', errInfo.error, {
    code: errInfo.operationType,
    source: errInfo.path || '',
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
}

export class GroupCloudSync {
  private cb: GroupCloudCallbacks;
  private user: User | null = null;
  private activeTripCode = '';
  private ownerUid = '';
  private memberUids: string[] = [];
  private memberProfiles: Record<string, { displayName: string; color: string }> = {};
  private invites: TripInviteRecord[] = [];
  private invitesUnsub: Unsubscribe | null = null;
  private tripIds: string[] = [];
  private unsubs: Unsubscribe[] = [];
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastProgressDigest = '';
  private lastProgressState: Record<string, unknown> | null = null;
  private lastPlanDigest = '';
  private applyingRemote = false;
  private pendingInvite: PendingInvitePayload | null = null;
  private authResolved = false;
  private lastAuthError: AuthErrorInfo | null = null;

  constructor(callbacks: GroupCloudCallbacks) {
    this.cb = callbacks;
    this.detectPendingJoinFromUrl();

    // Surface errors from signInWithRedirect returns (e.g., unauthorized domain or account conflict)
    void getRedirectResult(auth).catch((err: unknown) => {
      const info = classifyAuthError(err, this.getCurrentHost());
      this.lastAuthError = info;
      this.clearRedirectPendingInvite();
      if (!info.isCancellation) {
        recordClientError('auth_error', info.message, { code: info.code, source: 'redirect' });
      }
      this.emit(info.isCancellation ? 'idle' : 'error', info.message);
    });

    onAuthStateChanged(auth, (u) => {
      this.authResolved = true;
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
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  private async handleAuthChanged(u: User | null): Promise<void> {
    this.cleanupListeners();
    this.user = u;
    this.activeTripCode = '';
    this.ownerUid = '';
    this.memberUids = [];
    this.memberProfiles = {};
    this.lastProgressDigest = '';
    this.lastProgressState = null;
    this.lastPlanDigest = '';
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
    const displayName = (this.user.displayName || this.user.email || 'Traveler').slice(0, 80);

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
      this.emit('connecting', 'Opening Google Sign-In…');
      // Call signInWithPopup immediately without awaiting anything prior so user activation is preserved
      const cred = await signInWithPopup(auth, googleProvider);
      if (cred?.user && this.isGoogleVerifiedUser(cred.user)) {
        this.lastAuthError = null;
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

  public async signInWithRedirectFlow(): Promise<AuthSignInResult> {
    try {
      this.lastAuthError = null;
      // Preserve single-use pending invite across the redirect reload in short-lived sessionStorage
      if (this.pendingInvite) {
        this.saveRedirectPendingInvite(this.pendingInvite);
      }
      this.emit('connecting', 'Redirecting to Google Sign-In…');
      await signInWithRedirect(auth, googleProvider);
      return { ok: true, redirected: true };
    } catch (err: unknown) {
      this.clearRedirectPendingInvite();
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
    const displayName = (this.user.displayName || this.user.email || 'Organizer').slice(0, 60);
    const code = generateTripCode(slugifyPrefix(plan.title));
    const legsSummary = plan.legs.map((l) => l.name).join(' → ').slice(0, 160);
    const myColor = TRAVELER_COLORS[0];

    this.emit('saving', 'Creating private Group Trip Space…');

    try {
      // Atomic initial batch: meta + plan + progress (no partial trip space on network drop)
      const initBatch = writeBatch(db);
      initBatch.set(doc(db, 'trips', code), {
        ownerUid: uid,
        memberUids: [uid],
        memberProfiles: {
          [uid]: { displayName, color: myColor },
        },
        inviteCode: code,
        lastInviteId: '',
        title: plan.title.slice(0, 100),
        dateLabel: plan.dateLabel.slice(0, 80),
        legsSummary,
        totalDays: plan.totalDays,
        travelers: plan.travelers.slice(0, 20),
        updatedBy: uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      initBatch.set(doc(db, 'trips', code, 'meta', 'plan'), {
        planPayload: plan,
        schemaVersion: 3,
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });

      const progressRaw = this.cb.getLocalProgress() || {};
      const progressPayload = sanitizeProgressForFirestore(progressRaw);
      initBatch.set(doc(db, 'trips', code, 'meta', 'progress'), {
        ...progressPayload,
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });

      await initBatch.commit();
      this.lastPlanDigest = JSON.stringify(plan);
      this.lastProgressState = progressPayload;
      this.lastProgressDigest = JSON.stringify(progressPayload);

      // 4. Batch-push existing local expenses & settlements into subcollections
      const ops: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
      for (const exp of Object.values(this.cb.getLocalExpenses())) {
        const clean = sanitizeExpenseForFirestore(exp, plan.totalDays);
        if (!clean) continue;
        ops.push((b) =>
          b.set(doc(db, 'trips', code, 'expenses', clean.id), {
            ...clean,
            createdByUid: uid,
          })
        );
      }
      for (const st of Object.values(this.cb.getLocalSettlements())) {
        const clean = sanitizeSettlementForFirestore(st);
        if (!clean) continue;
        ops.push((b) =>
          b.set(doc(db, 'trips', code, 'settlements', clean.id), {
            ...clean,
            createdByUid: uid,
          })
        );
      }
      for (let i = 0; i < ops.length; i += 400) {
        const batch = writeBatch(db);
        for (const fn of ops.slice(i, i + 400)) fn(batch);
        await batch.commit();
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `trips/${code}`);
    }

    await this.upsertUserProfile(code, code);
    this.attachTripListeners(code);
    return code;
  }

  public async createEmailInvite(rawEmail: string, rawLabel = ''): Promise<CreatedEmailInvite> {
    if (!this.user || !this.activeTripCode || this.ownerUid !== this.user.uid) {
      throw new Error('Only the trip owner can invite collaborators.');
    }
    const email = normalizeInviteEmail(rawEmail);
    if (!email) {
      throw new Error('Enter a valid Google email address.');
    }
    if (this.invites.filter((i) => i.status === 'pending').length >= MAX_PENDING_INVITES) {
      throw new Error(`Maximum of ${MAX_PENDING_INVITES} pending invites reached. Revoke an old invite first.`);
    }

    const code = this.activeTripCode;
    const targetHash = await computeEmailInviteTargetHash(code, email);
    const inviteId = `e_${targetHash}`;
    const displayHint = maskEmail(email);
    const label = sanitizeInviteLabel(rawLabel);
    const expiresAt = Timestamp.fromMillis(Date.now() + INVITE_DEFAULT_TTL_MS);

    try {
      await setDoc(doc(db, 'trips', code, 'invites', inviteId), {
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
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `trips/${code}/invites/${inviteId}`);
    }

    const shareUrl =
      typeof window !== 'undefined'
        ? buildEmailInviteUrl(window.location.origin, window.location.pathname, code)
        : `?join=${encodeURIComponent(code)}`;

    return { inviteId, shareUrl, displayHint };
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
      handleFirestoreError(err, OperationType.CREATE, `trips/${code}/invites/${inviteId}`);
    }

    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    const pathname = typeof window !== 'undefined' ? window.location.pathname : '/';
    const inviteUrl = buildPhoneInviteUrl(origin, pathname, code, secretToken);
    const tripTitle = this.cb.getLocalPlan()?.title || 'our trip';
    const whatsappUrl = buildWhatsAppInviteUrl(phoneE164, tripTitle, inviteUrl);
    const smsUrl = buildSmsInviteUrl(phoneE164, tripTitle, inviteUrl);

    return { inviteId, inviteUrl, whatsappUrl, smsUrl, displayHint };
  }

  public async revokeInvite(inviteId: string): Promise<void> {
    if (!this.user || !this.activeTripCode || this.ownerUid !== this.user.uid) return;
    if (!INVITE_ID_RE.test(inviteId)) return;
    try {
      await updateDoc(doc(db, 'trips', this.activeTripCode, 'invites', inviteId), {
        status: 'revoked',
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      this.emit('error', this.friendlyError(err));
    }
  }

  public async deleteInvite(inviteId: string): Promise<void> {
    if (!this.user || !this.activeTripCode || this.ownerUid !== this.user.uid) return;
    if (!INVITE_ID_RE.test(inviteId)) return;
    try {
      await deleteDoc(doc(db, 'trips', this.activeTripCode, 'invites', inviteId));
    } catch (err) {
      this.emit('error', this.friendlyError(err));
    }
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
    const displayName = (this.user.displayName || this.user.email || 'Traveler').slice(0, 60);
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
            color: TRAVELER_COLORS[Math.floor(Math.random() * TRAVELER_COLORS.length)],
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

    await this.upsertUserProfile(normalized, normalized);
    this.attachTripListeners(normalized);
    return { ok: true };
  }

  public async switchToTripSpace(code: string): Promise<void> {
    if (!this.user || !TRIP_CODE_RE.test(code)) return;
    await this.upsertUserProfile(code, code);
    this.attachTripListeners(code);
  }

  public async removeMember(memberUid: string): Promise<void> {
    if (!this.user || !this.activeTripCode || this.ownerUid !== this.user.uid) return;
    if (memberUid === this.ownerUid) return;
    try {
      await updateDoc(doc(db, 'trips', this.activeTripCode), {
        memberUids: arrayRemove(memberUid),
        [`memberProfiles.${memberUid}`]: deleteField(),
        updatedBy: this.user.uid,
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      this.emit('error', this.friendlyError(err));
    }
  }

  public async leaveTripSpace(): Promise<void> {
    if (!this.user || !this.activeTripCode) return;
    const uid = this.user.uid;
    const code = this.activeTripCode;

    if (this.ownerUid === uid && this.memberUids.length <= 1) {
      this.cleanupListeners();
      try {
        // Delete all subcollections first so no private trip data is ever orphaned
        const subcollections = ['expenses', 'settlements', 'invites'] as const;
        for (const sub of subcollections) {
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
      this.emit('idle', `Permanently deleted Trip Space ${code}. Local copy stays saved on this device.`);
      return;
    }

    if (this.ownerUid === uid) {
      this.cleanupListeners();
      await this.upsertUserProfile('');
      this.activeTripCode = '';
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
    try {
      await updateDoc(doc(db, 'trips', this.activeTripCode), {
        travelers: travelers.slice(0, 20),
        updatedBy: this.user.uid,
        updatedAt: serverTimestamp(),
      });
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
      await setDoc(doc(db, 'trips', code, 'meta', 'plan'), {
        planPayload: plan,
        schemaVersion: 3,
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });
      await updateDoc(doc(db, 'trips', code), {
        title: plan.title.slice(0, 100),
        dateLabel: plan.dateLabel.slice(0, 80),
        legsSummary: plan.legs.map((l) => l.name).join(' → ').slice(0, 160),
        totalDays: plan.totalDays,
        travelers: plan.travelers.slice(0, 20),
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      this.lastPlanDigest = '';
      this.emit('error', this.friendlyError(err));
    }
  }

  public async pushExpense(expense: ExpenseEntry): Promise<void> {
    if (!this.user || !this.activeTripCode) return;
    const plan = this.cb.getLocalPlan();
    const clean = sanitizeExpenseForFirestore(
      { ...expense, createdByUid: expense.createdByUid || this.user.uid },
      plan?.totalDays || 60
    );
    if (!clean) return;
    try {
      await setDoc(doc(db, 'trips', this.activeTripCode, 'expenses', clean.id), {
        ...clean,
        createdByUid: clean.createdByUid || this.user.uid,
      });
    } catch (err) {
      this.emit('error', this.friendlyError(err));
    }
  }

  public async deleteExpense(expenseId: string): Promise<void> {
    if (!this.user || !this.activeTripCode || !expenseId) return;
    try {
      await deleteDoc(doc(db, 'trips', this.activeTripCode, 'expenses', expenseId));
    } catch (err) {
      this.emit('error', this.friendlyError(err));
    }
  }

  public async pushSettlement(settlement: SettlementEntry): Promise<void> {
    if (!this.user || !this.activeTripCode) return;
    const clean = sanitizeSettlementForFirestore({
      ...settlement,
      createdByUid: settlement.createdByUid || this.user.uid,
    });
    if (!clean) return;
    try {
      await setDoc(doc(db, 'trips', this.activeTripCode, 'settlements', clean.id), {
        ...clean,
        createdByUid: clean.createdByUid || this.user.uid,
      });
    } catch (err) {
      this.emit('error', this.friendlyError(err));
    }
  }

  public async deleteSettlement(settlementId: string): Promise<void> {
    if (!this.user || !this.activeTripCode || !settlementId) return;
    try {
      await deleteDoc(doc(db, 'trips', this.activeTripCode, 'settlements', settlementId));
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
    this.emit('idle', 'Signed in — ready to plan or sync a trip.');
  }

  private attachTripListeners(code: string): void {
    this.cleanupListeners();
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
          this.ownerUid = typeof data.ownerUid === 'string' ? data.ownerUid : '';
          this.memberUids = Array.isArray(data.memberUids) ? data.memberUids : [];
          this.memberProfiles = (data.memberProfiles && typeof data.memberProfiles === 'object' ? data.memberProfiles : {}) as Record<
            string,
            { displayName: string; color: string }
          >;
          if (Array.isArray(data.travelers)) {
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

    // 2. Blueprint plan
    this.unsubs.push(
      onSnapshot(doc(db, 'trips', code, 'meta', 'plan'), (snap) => {
        if (!snap.exists()) return;
        const payload = snap.data().planPayload;
        const sanitized = sanitizeTripDefinition(payload);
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
      })
    );

    // 3. Progress state (checks, notes, wallet, skips, order)
    this.unsubs.push(
      onSnapshot(doc(db, 'trips', code, 'meta', 'progress'), (snap) => {
        if (!snap.exists()) return;
        const raw = snap.data() as Record<string, unknown>;
        const sanitized = sanitizeProgressForFirestore(raw);
        const digest = JSON.stringify(sanitized);
        if (digest === this.lastProgressDigest) return;
        this.lastProgressState = sanitized;
        this.lastProgressDigest = digest;
        this.applyingRemote = true;
        try {
          this.cb.applyRemoteProgress(sanitized);
        } finally {
          this.applyingRemote = false;
        }
      })
    );

    // 4. Expenses collection (live merge — zero concurrent overwrite!)
    this.unsubs.push(
      onSnapshot(collection(db, 'trips', code, 'expenses'), (snap) => {
        const map: Record<string, ExpenseEntry> = {};
        snap.forEach((d) => {
          const clean = sanitizeExpenseForFirestore({ ...d.data(), id: d.id });
          if (clean) map[clean.id] = clean;
        });
        this.applyingRemote = true;
        try {
          this.cb.applyRemoteExpenses(map);
        } finally {
          this.applyingRemote = false;
        }
      })
    );

    // 5. Settlements collection
    this.unsubs.push(
      onSnapshot(collection(db, 'trips', code, 'settlements'), (snap) => {
        const map: Record<string, SettlementEntry> = {};
        snap.forEach((d) => {
          const clean = sanitizeSettlementForFirestore({ ...d.data(), id: d.id });
          if (clean) map[clean.id] = clean;
        });
        this.applyingRemote = true;
        try {
          this.cb.applyRemoteSettlements(map);
        } finally {
          this.applyingRemote = false;
        }
      })
    );
  }

  private attachInvitesListener(code: string): void {
    this.cleanupInvitesListener();
    this.invitesUnsub = onSnapshot(
      collection(db, 'trips', code, 'invites'),
      (snap) => {
        const list: TripInviteRecord[] = [];
        snap.forEach((d) => {
          const clean = sanitizeInviteDoc(d.id, d.data());
          if (clean) list.push(clean);
        });
        list.sort((a, b) => b.createdAtMs - a.createdAtMs);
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
    const payload = sanitizeProgressForFirestore(raw);
    const digest = JSON.stringify(payload);
    if (digest === this.lastProgressDigest) return;

    const uid = this.user.uid;
    const code = this.activeTripCode;
    const prev = this.lastProgressState;
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;

    try {
      const ref = doc(db, 'trips', code, 'meta', 'progress');
      if (prev) {
        const diff = computeStateDiff(prev, payload);
        if (!diff.length) return;
        const body: Record<string, unknown> = {
          updatedBy: uid,
          updatedAt: serverTimestamp(),
        };
        for (const entry of diff) {
          body[entry.path] = entry.isDelete ? deleteField() : entry.value;
        }
        this.lastProgressState = payload;
        this.lastProgressDigest = digest;
        await updateDoc(ref, body);
      } else {
        this.lastProgressState = payload;
        this.lastProgressDigest = digest;
        await setDoc(ref, { ...payload, updatedBy: uid, updatedAt: serverTimestamp() });
      }
      if (!isOffline) {
        this.emit('synced', `Live synced · ${this.memberUids.length || 1} ${(this.memberUids.length || 1) === 1 ? 'person' : 'people'} connected`);
      }
    } catch (err) {
      this.lastProgressState = prev;
      this.lastProgressDigest = '';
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
