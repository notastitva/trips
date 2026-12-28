# Security Specification — Trip Pocket Guide

## 1. Authentication Model (Strict Google Sign-In Only, Free Starter Tier)
- **Single Auth Provider**: Only verified Google Sign-In accounts are permitted (`request.auth != null`, `request.auth.token.email_verified == true`, `request.auth.token.firebase.sign_in_provider == 'google.com'`). Anonymous, email/password, phone/SMS, and unverified accounts are rejected at both the client (`src/firebaseCloud.ts`) and Firestore Rules (`firestore.rules`).
- **Mandatory Step 1 Planner Gate**: Both new trip creation (bookings or text-only) and **Adapt Bookings** require verified Google Sign-In before advancing past Step 1 (`src/shared/wizardValidation.ts`), and newly created trips auto-create a private Firestore Trip Space when online. Existing local trips remain readable offline.
- **Strict Verified Google Email Invites Only**: Contact-number / phone (`p_<hash>`) bearer links have been **removed completely** from Firestore Rules, client code, UI, and tests. Every collaborator must be invited by email and sign in with that exact verified Google account (`e_<sha256(tripId:email)>`).
- **Always-Locked on Sign-Out & Per-UID Isolation**: The UI starts locked until Firebase Auth confirms a verified Google user. **Sign Out** (available in header `⋯` Options, Welcome hero, Trip Switcher, Wizard Step 1, and Group modal) immediately clears active trip state, bookings, PNRs, expenses, and private modals without deleting offline caches. `filterTripsForUser()` prevents switching Google accounts from exposing another user's cached trips.
- **Read-Only Referenced Legacy Guests**: Text parsing no longer creates unverified placeholder travelers (`travelerCountHint` / `travelerNamesHint` only). JSON backup restore runs `pruneUnreferencedGuestTravelers()`, keeping legacy unverified entries read-only as `Former` *only* when referenced in historical expenses or settlements.

## 2. Firestore Data Invariants (`firestore.rules`)
1. **Default Deny**: All unmatched paths are explicitly denied (`allow read, write: if false`).
2. **Private Profile Isolation (`/users/{userId}`)**: Strict `isVerifiedGoogleUser()` + `request.auth.uid == userId` on `get`, `create`, `update`, and `delete`. Zero raw email/phone PII stored. Collection `list` is disabled (`allow list: if false`).
3. **Private Invite-Only Group Trip Space (`/trips/{tripId}`)**:
   - `tripId` must match `^[A-Z0-9-]{6,32}$`; generated client-side using CSPRNG (`crypto.getRandomValues()`) with a 12-char suffix (`~60 bits` entropy).
   - `inviteCode == tripId` and `ownerUid == request.auth.uid` on create; both immutable thereafter along with `createdAt`.
   - `memberUids` is bounded (`1..12`), validated element-by-element via `isValidMemberUids()`, and duplicate-free (`list.toSet().size() == list.size()`).
   - `get` restricted solely to verified Google members in `resource.data.memberUids`; `list` completely disabled.
   - **No Open Join-by-Code**: Joining requires a **two-sided atomic `writeBatch`** redeeming an unexpired, `status == 'pending'` owner-issued email invite doc under `/trips/{tripId}/invites/e_<hash>` (verified via `get()` + `getAfter()` on both documents).
   - **Equal Edit Access / Owner-Only Membership**: All verified members can edit trip metadata (`travelerCount`), `/meta/plan`, `/meta/progress`, flat per-item subcollections (`planEntries`, `planStops`, `stopNotes`, `wallet`, `customStops`, `customPacking`, `progressFlags`), `/expenses`, and `/settlements` (with `memberProfiles` edits restricted to the caller's own UID key with non-empty `displayName` and hex `color`; departing members must remove their own profile entry; owner removals bind removed profile key to removed UID). Only the owner can create/list/revoke/delete invites, remove non-owner members, transfer ownership (`ownerUid`), or delete the trip space.
   - **Permanent Deletion Tombstone (`/deletedTrips/{tripId}`)**: Solo-owner deletion (`memberUids.size() <= 1`) wipes all subcollections first, then atomically writes a non-readable tombstone in `/deletedTrips/{tripId}` and deletes `/trips/{tripId}` so a deleted trip code can never be recreated to hijack orphaned data.
4. **Zero-PII Email-Only Invite Allowlist (`/trips/{tripId}/invites/{inviteId}`)**:
   - `inviteId` must match `^e_[a-f0-9]{64}$` and `kind == 'email'` exclusively (phone/`p_` invites removed). Stores only domain-separated SHA-256 hashes (`e_<sha256(tripId:email)>`) plus masked hints (`pr•••@gmail.com`) — **never** raw email addresses.
   - `allow list`: **owner only** (prevents enumeration of invite hashes).
   - `allow get`: owner, matching verified Google email invitee (only while `pending` + unexpired **or** active member), or the user who redeemed it (only while an active member); non-owner reads and invite updates are blocked when `/deletedTrips/{tripId}` exists (and non-owner `get` also requires `/trips/{tripId}` to exist).
   - Single-use redemption transitions `status` from `'pending'` → `'accepted'` (immutable thereafter) with `expiresAt > request.time` (`<= 30 days` max TTL on create; client default `7 days`).
   - Owners can revoke pending invites (`'pending'` → `'revoked'`) or delete invite docs anytime. Client checks remote `inviteRef` directly via `getDoc` before creating so prior revoked/accepted/expired email invite docs (even outside the cached `limit(50)` window) are deleted first.
5. **Subcollection Protection & Owner Conflict Control (Option 2 Flat Model)**:
   - `/meta/plan`: `allow list: if false`; `allow create` permits `isTripOwner(tripId)` or `isCreatorInitTrip(tripId)`; `allow update`/`delete`: **owner only** (immutable `id`/`createdAt`, monotonic `updatedAt`).
   - `/meta/progress`: `allow list: if false`; `allow create` permits `isTripOwner(tripId)` or `isCreatorInitTrip(tripId)`; `allow update` permits verified members for non-budget fields while gating `budgetCap`/`cashBuffer` mutations strictly to `isTripOwner(tripId)`.
   - `/planEntries` & `/planStops`: `allow get, list` for verified members; `allow create` permits `isTripOwner(tripId)` or `isCreatorInitTrip(tripId)`; `allow update`/`delete` are **owner only** (`kind` immutable on `planEntries`). Non-owners propose changes via `/changeRequests`.
   - `/changeRequests/{reqId}`: `allow get, list` for verified members; `allow create` for verified members with `status == 'pending'` and 16 validated/bounded fields (`baseJson`/`currentJson`/`proposedJson`); `allow update` strictly for `isTripOwner(tripId)` transitioning `'pending'` → `'accepted' | 'rejected' | 'kept_both'` with immutable proposal fields; `allow delete` for owner or proposer while `pending`.
   - Flat collaborative subcollections (`stopNotes`, `wallet`, `customStops`, `customPacking`, `progressFlags`): `isTripMember(tripId)` required with per-document schema/size validators, trimmed non-blank required strings (`isBoundedStr`), and immutable `kind` on `progressFlags` updates.
   - `/expenses/{expenseId}` and `/settlements/{settlementId}`: `isTripMember(tripId)` required for all reads/writes (direct edits allowed with automatic 3-way conflict detection routing overlaps to `/changeRequests`); `createdByUid == request.auth.uid` on create; optional `updatedByUid == request.auth.uid`; `id`, `createdByUid`, `createdAt`/`settledAt`, and `serverCreatedAt` immutable on update; `updatedAt >= createdAt` on expenses; `serverCreatedAt`/`serverUpdatedAt == request.time`.
6. **Error Privacy**: `handleFirestoreError()` omits user email and `providerData` and redacts `/invites/e_<64-hex>` hashes from telemetry paths.

## 3. Client & URL Hygiene
- **Safe Redirect Handoff & Join Parsing**: Pending `?join=` codes carry no secret token and live in `sessionStorage` (10-minute TTL, immediately consumed and deleted) only during opt-in redirect sign-in. `parseJoinInput()` accepts bare trip codes and `?join=` URLs only, rejecting `#invite=` fragment links and arbitrary URLs.
- **No Unescaped HTML**: All invite labels, masked hints, member names, conflict diff summaries, and trip strings pass through `escapeHtml()`.
- **External Links**: `target="_blank"` links include `rel="noopener noreferrer"`.
- **Owner-Scoped Drafts, Offline Outbox & Cloud Reset Hygiene**: Unfinished wizard drafts record `ownerUid`; offline mutations queue in a per-UID/per-trip outbox (`tpg_outbox_v1_<uid>_<tripCode>`, max 200 ops) with coalesced `baseValue` preservation and idempotent `opId` deduplication (`tpg_applied_ops_v1_<tripCode>`, max 500 IDs). `.tpg-updates.json` delta bundles exclude Vault docs/raw emails, cap at 512 KB, enforce matching `tripCode`, and require owner preview confirmation before applying. Resetting logged expenses/settlements on a synced trip also clears their Firestore subcollections in chunked batches (`clearTripExpensesAndSettlements()`).
- **Local-Only Document Vault (`src/shared/docVault.ts`)**: Tickets/IDs stay strictly in IndexedDB with pre-upload MIME/size checks (`validateVaultInput`, `<= 5 MB`), strict `data:` URL MIME validation, and revocable `Blob` URLs for PDF previews.
- **PII-Scrubbed Telemetry (`src/shared/telemetry.ts`)**: Global `error`/`unhandledrejection` hooks plus auth/Firestore/SDK-load/SW error capture scrub emails, phone numbers, `#invite=`/`?join=`, API keys, bearer tokens, and URL query/hash strings into a 30-entry `sessionStorage` ring buffer (30s dedup, max 10 beacons/session).

## 4. API, Observability & HTTP Header Hardening (`api/ai.ts`, `api/invite-email.ts`, `api/report.ts`, `server.ts`, `vercel.json`)
- Minimal AI surface (`POST` only, 5 allowed modes: `expense`, `wallet_scan`, `booking_parse`, `generate_trip_plan`, `text_to_trip`; text-to-trip input clamped to `15..12,000` chars with full sanitization of parsed bookings/stops; 5 MB body cap, strict `Origin` / `Sec-Fetch-Site` check via `ALLOWED_ORIGINS`, per-IP rate limiting `20/min`, structured JSON logs without prompts/files/keys, `@vercel/functions` metrics `ai.request` / `ai.duration_ms`).
- Hardened invite email endpoint (`POST /api/invite-email`, `4 KB` cap, `20/10m/IP` + `10/10m/UID` rate limits, RS256 Firebase ID-token verification, Firestore REST owner & active pending invite check with fail-closed expiry, explicit HTTPS origin allowlist via `ALLOWED_APP_ORIGINS`, server-derived `ownerDisplayName`, Brevo REST sender with HTML escaping and PII-free logs, metric `invite.email`, graceful `not_configured` fallback).
- Hardened report endpoint (`POST /api/report` only, `16 KB` cap, `30/min/IP` rate limit, `Sec-Fetch-Site: cross-site` block, strict `Origin` check on app reports, server-side PII scrubbing, structured JSON logs for client errors & CSP violations, metrics `client.report` / `csp.violation`).
- Security headers on both Express and Vercel:
  - `X-Content-Type-Options: nosniff`
  - `Referrer-Policy: strict-origin-when-cross-origin`
  - `X-Frame-Options: DENY`
  - `Permissions-Policy: camera=(), microphone=(), geolocation=()`
  - `Cross-Origin-Opener-Policy: same-origin-allow-popups` (popup-safe for Google Sign-In)
  - `Strict-Transport-Security: max-age=31536000; includeSubDomains` (production/HTTPS)
  - `Content-Security-Policy-Report-Only` with `report-uri /api/report` (tailored strictly to `'self'`, Firebase Auth/Firestore, and Open-Meteo).

## 5. Automated Verification
- Static rules invariants: `npm run test:rules` (`firestore.rules.test.ts`, 14 checks including email-only enforcement, owner-only plan/budget control, and `/changeRequests`).
- Rules lint: `npm run lint:rules` (`eslint firestore.rules`).
- Unit tests (`102` total via `npm test`, 23 suites including `tests/syncMerge.test.ts`, `tests/syncOutbox.test.ts`, `tests/accountIsolation.test.ts`, `tests/inviteEmail.test.ts`, `tests/firestoreSubcollections.test.ts`, `tests/authHelpers.test.ts`, `tests/invites.test.ts`, `tests/splits.test.ts`, `tests/telemetry.test.ts`, `tests/ai.test.ts`, `tests/textItineraryParser.test.ts`, and `tests/wizardValidation.test.ts`).
- Production build + precache manifest: `npm run build` (`bc7f7747`, fixed SW `CACHE_NAME` rotation regex).
- Live deployed ruleset: `49c85a60-e5e3-45b5-bcd6-c069c4ba84d3` on `cloud.firestore/trip-pocket-guide-db` (audited independently by `firebase-rules-auditor`: **4/5**, zero Critical/Major/Moderate findings).
