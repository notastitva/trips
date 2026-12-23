import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  arrayRemove,
  arrayUnion,
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getFirestore,
  initializeFirestore,
  onSnapshot,
  persistentLocalCache,
  persistentMultipleTabManager,
  serverTimestamp,
  setDoc,
  updateDoc,
  type Firestore,
  type Unsubscribe,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';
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
  throw new Error(JSON.stringify(errInfo));
}

export interface MemberProfile {
  uid: string;
  displayName: string;
  color: string;
}

export interface CloudSyncStatus {
  signedIn: boolean;
  uid: string;
  displayName: string;
  email: string;
  tripCode: string;
  memberCount: number;
  members: MemberProfile[];
  tripIds: string[];
  isOwner: boolean;
  syncState: 'idle' | 'connecting' | 'synced' | 'saving' | 'offline' | 'error';
  message: string;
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
  private tripIds: string[] = [];
  private unsubs: Unsubscribe[] = [];
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastProgressDigest = '';
  private lastProgressState: Record<string, unknown> | null = null;
  private lastPlanDigest = '';
  private applyingRemote = false;
  private pendingJoinCode = '';

  constructor(callbacks: GroupCloudCallbacks) {
    this.cb = callbacks;
    this.detectPendingJoinFromUrl();

    onAuthStateChanged(auth, (u) => {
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

  private setCloudHint(signedIn: boolean): void {
    try {
      if (signedIn) window.localStorage.setItem(CLOUD_HINT_KEY, '1');
      else window.localStorage.removeItem(CLOUD_HINT_KEY);
    } catch {
      /* ignore */
    }
  }

  private detectPendingJoinFromUrl(): void {
    try {
      const params = new URLSearchParams(window.location.search);
      const joinParam = normalizeTripCode(params.get('join') || '');
      if (TRIP_CODE_RE.test(joinParam)) this.pendingJoinCode = joinParam;
    } catch {
      /* ignore */
    }
  }

  public getPendingJoinCode(): string {
    return this.pendingJoinCode;
  }

  public getCurrentTripCode(): string {
    return this.activeTripCode;
  }

  public getCurrentUser(): { uid: string; displayName: string } | null {
    if (!this.user) return null;
    return {
      uid: this.user.uid,
      displayName: (this.user.displayName || this.user.email || 'Traveler').slice(0, 80),
    };
  }

  private emit(syncState: CloudSyncStatus['syncState'], message: string): void {
    const members: MemberProfile[] = this.memberUids.map((uid, idx) => ({
      uid,
      displayName: this.memberProfiles[uid]?.displayName || 'Traveler',
      color: this.memberProfiles[uid]?.color || TRAVELER_COLORS[idx % TRAVELER_COLORS.length],
    }));

    this.cb.onStatus({
      signedIn: Boolean(this.user),
      uid: this.user?.uid || '',
      displayName: (this.user?.displayName || this.user?.email || '').slice(0, 80),
      email: this.user?.email || '',
      tripCode: this.activeTripCode,
      memberCount: this.memberUids.length,
      members,
      tripIds: this.tripIds,
      isOwner: Boolean(this.user && this.ownerUid && this.ownerUid === this.user.uid),
      syncState,
      message,
    });
  }

  private cleanupListeners(): void {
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
      this.emit('idle', 'Sign in with Google to sync trips, checklists & splits live with your group.');
      return;
    }

    this.emit('connecting', 'Connecting to your Trip Spaces…');

    try {
      if (this.pendingJoinCode) {
        const code = this.pendingJoinCode;
        this.pendingJoinCode = '';
        await this.joinTripSpace(code);
        try {
          const url = new URL(window.location.href);
          url.searchParams.delete('join');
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
        this.emit('idle', 'Signed in — publish your active trip to invite others, or join with a code.');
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
      const nextTripIds = new Set(this.tripIds);
      if (addTripCode && TRIP_CODE_RE.test(addTripCode)) nextTripIds.add(addTripCode);
      if (removeTripCode) nextTripIds.delete(removeTripCode);
      const tripIdsArr = Array.from(nextTripIds).slice(0, 20);
      this.tripIds = tripIdsArr;

      const existing = await getDoc(userRef);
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

  public async signIn(): Promise<void> {
    try {
      this.emit('connecting', 'Opening Google Sign-In…');
      await signInWithPopup(auth, googleProvider);
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code || '';
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        this.emit('idle', 'Sign-in cancelled. Your trips still work offline on this device.');
        return;
      }
      if (code === 'auth/unauthorized-domain') {
        this.emit(
          'error',
          'Add this domain to Firebase Console → Authentication → Settings → Authorized domains.'
        );
        return;
      }
      this.emit('error', this.friendlyError(err));
    }
  }

  public async signOutUser(): Promise<void> {
    this.cleanupListeners();
    await signOut(auth);
    this.emit('idle', 'Signed out. Local trips remain saved safely on this device.');
  }

  public async createTripSpace(planOverride?: TripDefinition): Promise<string> {
    if (!this.user) throw new Error('Sign in with Google first to share a trip.');
    const plan = planOverride || this.cb.getLocalPlan();
    if (!plan) throw new Error('Create a trip first before starting live sync.');

    const uid = this.user.uid;
    const displayName = (this.user.displayName || this.user.email || 'Organizer').slice(0, 60);
    const code = generateTripCode(slugifyPrefix(plan.title));
    const legsSummary = plan.legs.map((l) => l.name).join(' → ').slice(0, 160);
    const myColor = TRAVELER_COLORS[0];

    this.emit('saving', 'Creating shared Group Trip Space…');

    try {
      // 1. Metadata doc
      await setDoc(doc(db, 'trips', code), {
        ownerUid: uid,
        memberUids: [uid],
        memberProfiles: {
          [uid]: { displayName, color: myColor },
        },
        inviteCode: code,
        title: plan.title.slice(0, 100),
        dateLabel: plan.dateLabel.slice(0, 80),
        legsSummary,
        totalDays: plan.totalDays,
        travelers: plan.travelers.slice(0, 20),
        updatedBy: uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      // 2. Plan blueprint subdoc
      await setDoc(doc(db, 'trips', code, 'meta', 'plan'), {
        planPayload: plan,
        schemaVersion: 3,
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });
      this.lastPlanDigest = JSON.stringify(plan);

      // 3. Progress subdoc
      const progressRaw = this.cb.getLocalProgress() || {};
      const progressPayload = sanitizeProgressForFirestore(progressRaw);
      await setDoc(doc(db, 'trips', code, 'meta', 'progress'), {
        ...progressPayload,
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });
      this.lastProgressState = progressPayload;
      this.lastProgressDigest = JSON.stringify(progressPayload);

      // 4. Push existing local expenses & settlements into subcollections
      const expenses = this.cb.getLocalExpenses();
      for (const exp of Object.values(expenses)) {
        const clean = sanitizeExpenseForFirestore(exp, plan.totalDays);
        if (!clean) continue;
        await setDoc(doc(db, 'trips', code, 'expenses', clean.id), {
          ...clean,
          createdByUid: uid,
        });
      }

      const settlements = this.cb.getLocalSettlements();
      for (const st of Object.values(settlements)) {
        const clean = sanitizeSettlementForFirestore(st);
        if (!clean) continue;
        await setDoc(doc(db, 'trips', code, 'settlements', clean.id), {
          ...clean,
          createdByUid: uid,
        });
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `trips/${code}`);
    }

    await this.upsertUserProfile(code, code);
    this.attachTripListeners(code);
    return code;
  }

  public async joinTripSpace(rawCode: string): Promise<void> {
    if (!this.user) {
      const normalized = normalizeTripCode(rawCode);
      if (TRIP_CODE_RE.test(normalized)) this.pendingJoinCode = normalized;
      await this.signIn();
      return;
    }

    const code = normalizeTripCode(rawCode);
    if (!TRIP_CODE_RE.test(code)) {
      this.emit('error', 'Enter a valid Trip Code (e.g., JPR-XXXXXXXXXXXX).');
      return;
    }

    const uid = this.user.uid;
    const displayName = (this.user.displayName || this.user.email || 'Traveler').slice(0, 60);
    const tripRef = doc(db, 'trips', code);
    this.emit('connecting', `Joining Trip Space ${code}…`);

    let alreadyMember = false;
    try {
      const snap = await getDoc(tripRef);
      if (snap.exists()) {
        const members = snap.data().memberUids;
        if (Array.isArray(members) && members.includes(uid)) alreadyMember = true;
      }
    } catch {
      /* Expected when not yet a member — proceed to JoinTrip update */
    }

    if (!alreadyMember) {
      try {
        await updateDoc(tripRef, {
          memberUids: arrayUnion(uid),
          [`memberProfiles.${uid}`]: {
            displayName,
            color: TRAVELER_COLORS[Math.floor(Math.random() * TRAVELER_COLORS.length)],
          },
          updatedBy: uid,
          updatedAt: serverTimestamp(),
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/not-found|No document to update/i.test(msg)) {
          this.emit('error', `Trip Space "${code}" was not found. Double-check the code or QR.`);
          return;
        }
        handleFirestoreError(err, OperationType.UPDATE, `trips/${code}`);
      }
    }

    await this.upsertUserProfile(code, code);
    this.attachTripListeners(code);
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
        await deleteDoc(doc(db, 'trips', code));
      } catch (err) {
        handleFirestoreError(err, OperationType.DELETE, `trips/${code}`);
      }
      await this.upsertUserProfile('', undefined, code);
      this.activeTripCode = '';
      this.ownerUid = '';
      this.memberUids = [];
      this.emit('idle', `Deleted Trip Space ${code}. Local copy stays saved on this device.`);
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
