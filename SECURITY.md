# Security Policy & Architecture — Trip Pocket Guide

Trip Pocket Guide is designed for private group travel planning with minimal PII storage, strict server-enforced Firestore Security Rules, and zero paid SMS infrastructure.

> **Prototype Review Notice:** Live ruleset `86b8a5d6-452b-471e-881f-926fff77cfad` (deployed on `trip-pocket-guide-db`, succeeding `5204b641-3e94-4d38-91d8-643e700140e8`) enforces email-only invites, 3-way atomic join/inbox acceptance (refactored well under the 1,000-expression CEL limit and verified **17/17** against `firebaserules.googleapis.com:test`), append-only per-trip `/activityLog` (`actorUid` + `memberProfiles[uid].displayName` verified), `updatedAt` skew upper bounds, owner-only `meta/progress.version` & trip/plan/budget control (`meta/plan`, `planEntries`, `planStops`, `budgetCap`/`cashBuffer`), `/changeRequests` conflict review, mandatory `updatedByUid` attribution, and immutable logical keys — independently audited by `firebase-rules-auditor` at **4/5** with **zero Critical, zero Major, and zero Moderate findings**.

---

## 1. Security Goals & Design Decisions

| Goal | Implementation |
| --- | --- |
| **Strict identity verification** | Only verified Google Sign-In accounts (`email_verified == true` and `sign_in_provider == 'google.com'`) can read or write any cloud document. |
| **Zero open join-by-code** | Knowing a trip code or scanning a QR never grants access. Every join requires redeeming an owner-issued, unexpired, single-use invite atomically. |
| **Strict email-only invites** | Contact-number / phone (`p_<hash>`) bearer links are completely removed from Firestore Rules, client code, UI, and tests; every collaborator must be invited by email and sign in with that exact verified Google account. |
| **Always-locked on sign-out & per-UID isolation** | Private trips, bookings, PNRs, and expenses are locked and hidden whenever signed out (`filterTripsForUser`) without deleting offline caches; switching Google accounts never exposes another user's trips. |
| **Zero raw email PII in Firestore** | Invite records and `/emailInboxes/` cards store only domain-separated SHA-256 hashes and masked display hints (`pr•••@gmail.com`). |
| **No orphaned data hijacks** | Deleting a solo-owned trip removes known inbox cards and all subcollections first and atomically creates a non-readable `/deletedTrips/{tripId}` tombstone so the code can never be recreated. |
| **Offline docs stay local** | Boarding passes, IDs, tickets, and PDFs live exclusively in browser IndexedDB (`docVault.ts`) — never uploaded to Firestore or serialized into JSON backups. |

---

## 2. Authentication & Invite Architecture

### Supported Providers & Planner Gate
- **Allowed:** Google Sign-In (`google.com`) with `email_verified == true` and a valid `email` claim (`3..320` chars).
- **Blocked (in client and Firestore Rules):** Anonymous auth, email/password, phone/SMS auth, unverified emails, and any other provider.
- **Mandatory Step 1 Planner Gate:** Creating a new trip (from bookings *or* text only) and running **Adapt Bookings** both require a verified Google session as Step 1 (`src/shared/wizardValidation.ts`). Wizard drafts are scoped to `ownerUid`, and newly created trips auto-create a private Firestore Trip Space when online.
- **Shared-Device Sign-Out Locking:** **Sign Out** is accessible in the header `⋯` **Options** menu, Welcome hero, **Trip Switcher**, **Wizard Step 1**, and the Group modal. Signing out immediately clears in-memory trip data, closes private modals, and hides cached trips via `filterTripsForUser()` until the owner signs back in.

### Two-Sided Atomic Email-Only Invite Handshake

```mermaid
sequenceDiagram
    participant Owner as Trip Owner (Google)
    participant FS as Firestore (Rules Enforced)
    participant Guest as Invitee (Google)

    Owner->>FS: writeBatch: /trips/{code}/invites/e_{sha256(code:email)} + /emailInboxes/{sha256('tpg-inbox-v1:' + email)}/invites/{code}
    Owner-->>Guest: Optional Brevo email via POST /api/invite-email (or mailto: fallback) + In-App Inbox
    Guest->>FS: writeBatch: mark invite & inbox accepted + append uid to memberUids & lastInviteId
    FS-->>FS: Verify hashing.sha256(code:token.email.lower()) matches + get()/getAfter() all sides
```

### Safe Join Handling & Legacy Guest Hygiene
- `?join=` links carry only the trip code (never a bearer secret). The invitee's verified Google email is always verified server-side by Firestore Rules against `e_<sha256(tripCode:email)>`.
- Text itinerary parsing no longer constructs unverified `isGuest: true` placeholder travelers; JSON backup restore uses `pruneUnreferencedGuestTravelers()` to keep legacy unverified travelers read-only as `Former` *only* when referenced by existing expenses or settlements.

---

## 3. Firestore Access Control Matrix (`firestore.rules`)

All unmatched paths fall through to global default deny (`allow read, write: if false;`).

| Path | `get` | `list` | `create` | `update` | `delete` |
| --- | --- | --- | --- | --- | --- |
| `/users/{userId}` | Self (verified Google) | Denied | Self, validated profile, `createdAt == updatedAt == request.time` | Self, immutable `uid`/`createdAt`, `updatedAt == request.time` | Self |
| `/emailInboxes/{emailHash}` | Denied | Denied | Denied | Denied | Denied |
| `/emailInboxes/{emailHash}/invites/{tripCode}` | Email hash owner only | Email hash owner only | Trip owner (trip-bound metadata + atomic pending email invite) | Owner (atomic revoke / email-only re-invite) **or** email owner (atomic accept / decline) | Email owner (dismiss) or trip owner (cleanup) |
| `/trips/{tripId}` | Verified member, not tombstoned | Denied | Verified Google, sole member `[uid]`, not in `/deletedTrips` | Verified Google via strict Actions 1–5 (see below) | Owner only, atomic tombstone created in `/deletedTrips/{tripId}` |
| `/deletedTrips/{tripId}` | Denied | Denied | Owner only, atomic with deleting `/trips/{tripId}` | Denied | Denied |
| `/trips/{tripId}/invites/{inviteId}` | Owner, email-hash match (active pending or member, non-deleted trip), or `acceptedByUid` (active member, non-deleted trip) | Owner only | Owner only, `pending`, `acceptedByUid == ''`, `expiresAt <= +30d` | Owner revoke/label/email-only re-invite, invitee atomic decline (email), **or** atomic single-use redemption | Owner only |
| `/trips/{tripId}/meta/{docId}` (`plan`, `progress`) | Verified member (legacy docs readable) | Denied | Owner or atomic creator-init (`isCreatorInitTrip`) with strict scalar schema | `plan`: owner only, immutable `id`/`createdAt`, monotonic `updatedAt >= createdAt`; `progress`: members on non-budget fields, `budgetCap`/`cashBuffer` gated to owner only | Owner only |
| `/trips/{tripId}/{planEntries,planStops}/{docId}` | Verified member | Verified member | Owner or atomic creator-init (`isCreatorInitTrip`), strict per-item schema | Owner only (`kind` immutable on `planEntries`) | Owner only |
| `/trips/{tripId}/changeRequests/{reqId}` | Verified member | Verified member | Verified member, `status == 'pending'`, 16 validated fields (`baseJson`/`currentJson`/`proposedJson` bounded) | Owner only: `'pending'` → `'accepted' \| 'rejected' \| 'kept_both'`, proposal fields immutable | Owner or proposer while `pending` |
| `/trips/{tripId}/{stopNotes,wallet,customStops,customPacking,progressFlags}/{docId}` | Verified member | Verified member | Verified member, strict per-item schema, trimmed non-blank strings & size bounds | Same as `create` (`kind` immutable on `progressFlags`) | Verified member |
| `/trips/{tripId}/expenses/{expenseId}` | Verified member | Verified member | Verified member, `createdByUid == uid`, optional `updatedByUid == uid`, `updatedAt >= createdAt`, server timestamps | Verified member, immutable `id`/`createdByUid`/`createdAt`/`serverCreatedAt`, optional `updatedByUid == uid`, monotonic `updatedAt >= createdAt` | Verified member |
| `/trips/{tripId}/settlements/{settlementId}` | Verified member | Verified member | Verified member, `createdByUid == uid`, optional `updatedByUid == uid`, `from != to`, server timestamps | Verified member, immutable `id`/`createdByUid`/`settledAt`/`serverCreatedAt`, optional `updatedByUid == uid` | Verified member |

### Trip Update Actions (`/trips/{tripId}`)
- **Action 1 (Member Edit):** Existing member updates `title`, `dateLabel`, `legsSummary`, `totalDays`, `travelerCount`, or **only their own** `memberProfiles[request.auth.uid]` entry (`displayName` 1..80, hex `color`); `ownerUid` unchanged.
- **Action 2 (Invite-Only Join):** Non-member joins up to the 12-member cap via `.toSet().union(...)`, writing only their own `memberProfiles[uid]` entry and referencing an unexpired `pending` invite doc transitioning atomically to `accepted` (`acceptedByUid == uid`); `ownerUid` unchanged.
- **Action 3 (Leave):** Non-owner removes their own UID via `.toSet().difference(...)` and **must delete** their own `memberProfiles[uid]` entry (`!(uid in incoming().memberProfiles)`); `ownerUid` unchanged.
- **Action 4 (Owner Remove):** Owner removes a non-owner member (keeping `ownerUid` in `memberUids`) and may remove at most the corresponding UID key from `memberProfiles`; `ownerUid` unchanged.
- **Action 5 (Transfer Ownership):** Current owner transfers `ownerUid` to a different existing member in `memberUids`, keeping `memberUids` unchanged (`affectedKeys().hasOnly(['ownerUid', 'updatedBy', 'updatedAt'])`).

### Data Hygiene & Bounds
- `rules_version = '2';` with **zero ternary (`? :`) operators** and **zero backslash escapes**.
- `memberUids` (1..12) and `tripIds` (0..20) are unrolled and validated element-by-element; `memberUids` enforces uniqueness (`toSet().size() == size()`).
- Plan & progress data are split across flat per-item subcollections (`src/shared/firestoreSubcollections.ts`) with strict per-document validators (keeping legacy `planPayload` / map docs readable via `get` for smooth upgrades).
- `meta/plan` enforces immutable `id`/`createdAt` and monotonic `updatedAt` on update (with client cold-cache hydration + `Math.max` clamping); `planEntries` skips records > 8,000 chars instead of truncating mid-JSON.
- `memberProfiles` enforces non-empty `displayName` (`1..80`) and hex color (`^#[0-9a-fA-F]{3,8}$`).
- Epoch ms fields (`createdAt`, `updatedAt`, `settledAt` on expenses/settlements) are bounded to `2020–2100` (`1577836800000..4102444800000`), paired with server timestamps (`serverCreatedAt`/`serverUpdatedAt`).
- Client `handleFirestoreError()` omits user email and `providerData` and redacts `/invites/[ep]_<64-hex>` hashes from telemetry paths.

---

## 4. Client, Vault & Browser Hygiene

- **XSS Prevention:** All dynamic itinerary, checklist, wallet, route, member, and invite strings pass through `escapeHtml()`.
- **External Links & Phone Actions:** `target="_blank"` links include `rel="noopener noreferrer"`; phone actions strip non-dialable characters via `sanitizePhoneForTel()`.
- **Local Document Vault (`src/shared/docVault.ts`):**
  - Stored solely in browser IndexedDB (`<= 5 MB`, allowed MIME types: `image/jpeg`, `image/png`, `image/webp`, `application/pdf`).
  - Pre-upload validation via `validateVaultInput()` runs before saving or sending files to `/api/ai`; strict `data:` URL MIME validation runs on save and before display.
  - PDFs render via **revocable `Blob` URLs** inside `<iframe>` and are revoked immediately on close/switch.
- **No Third-Party Maps JS / Font CDN:** Offline Route Directory links out to Google Maps search URLs without loading map SDK scripts or exposing Maps API keys.

---

## 5. API & HTTP Header Hardening

### `POST /api/ai` (`api/ai.ts`)
- **Minimal Allowed Modes:** `expense`, `wallet_scan`, `booking_parse`, `generate_trip_plan`, and `text_to_trip` only (all other modes return HTTP `400`).
- **Input Bounds & Sanitization:** `text_to_trip` requires `15..12,000` characters, explicitly flags omitted required fields in `missingFields` instead of guessing, and passes all extracted bookings and stops through strict sanitizers (`sanitizeBookingItem`, `clampText`, `safeInt`). `generate_trip_plan` also clamps/sanitizes optional `perLegNotes`.
- **Method & Size Guards:** `POST` only (`405` otherwise); `5 MB` max body enforced in both Express middleware and streaming reads (`413`).
- **Origin Guard:** Rejects `Sec-Fetch-Site: cross-site` (`403`). When `ALLOWED_ORIGINS` is set (configured on Vercel production for `trips-one-brown.vercel.app`, `trips-ark-06a6.vercel.app`, and `trips-git-main-ark-06a6.vercel.app`), requires an exact allowlisted `Origin` (or `Sec-Fetch-Site: same-origin` when `Origin` is absent).
- **Rate Limiting:** Best-effort per-IP limiter (`20 requests / minute`, HTTP `429`) preferring `x-vercel-forwarded-for`, `x-real-ip`, then the rightmost `X-Forwarded-For` entry.
- **Privacy-Safe Structured Logging & Metrics:** Emits single-line JSON logs (`mode`, `status`, `outcome`, `durationMs`, error class name only — never prompts, files, or keys) and low-cardinality `@vercel/functions` metrics (`ai.request`, `ai.duration_ms`).

### `GET /api/health` (`api/health.ts`)
- Returns only `{ ok, aiConfigured }` without leaking keys or environment values.

### `POST /api/report` (`api/report.ts`) & Client Telemetry (`src/shared/telemetry.ts`)
- Collects global JS errors, unhandled rejections, non-cancellation auth errors, sanitized Firestore operation errors, SW failures, and browser CSP violation reports (`report-uri /api/report`).
- Strictly scrubs emails, phone numbers, `#invite=` tokens, `?join=` codes, API keys, bearer tokens, and URL query/hash strings on **both** client and server before storing in the 30-entry `sessionStorage` ring buffer or emitting single-line structured JSON logs.
- Enforces `POST` only (`405`), `16 KB` body cap (`413`), `Sec-Fetch-Site: cross-site` block (`403`), strict `Origin` check on app reports, and per-IP rate limiting (`30/min`, `429`), plus client-side 30s deduplication and 10 reports/session cap.
- Emits low-cardinality `@vercel/functions` metrics (`client.report`, `csp.violation`).

### HTTP Security Headers (`server.ts` & `vercel.json`)
- `X-Content-Type-Options: nosniff`
- `Referrer-Policy: strict-origin-when-cross-origin`
- `X-Frame-Options: DENY`
- `Permissions-Policy: camera=(), microphone=(), geolocation=()`
- `Cross-Origin-Opener-Policy: same-origin-allow-popups` (preserves Google Sign-In popup messaging while isolating tabs)
- `Strict-Transport-Security: max-age=31536000; includeSubDomains` (production/HTTPS)
- `Content-Security-Policy-Report-Only` (scoped to `'self'`, Firebase Auth/Firestore, Google Sign-In popup/script origins, and Open-Meteo, reporting violations to `/api/report`). Once zero violations are confirmed in live sessions, rename the header key to `Content-Security-Policy` to enforce blocking mode.

---

## 6. Independent Audit Status & Known Trade-Offs

- **Latest Independent Audit:** `firebase-rules-auditor` scored **`4/5`** (zero Critical, Major, or Moderate findings; deployed live to `cloud.firestore/trip-pocket-guide-db` as ruleset `86b8a5d6-452b-471e-881f-926fff77cfad`, verified **17/17** against `firebaserules.googleapis.com:test` including 2-member and 12-member joins).
- **Hardening Highlights Verified Live:** Safe `.get()` token checks on `email_verified`/`email`, trimmed non-blank string validators (`isBoundedStr`), unique `tripIds`/`memberUids`, exact 3/4/6/8-digit hex `memberProfiles.color`, ISO-date & digits-only `defaultCashBuffer`/`cashBuffer` regexes, atomic `createTripSpace()` creator-init batch via `existsAfter`/`getAfter`, post-removal invite receipt cutoffs (both email & phone invites), immutable `kind` on `planEntries`/`progressFlags`, `updatedAt >= createdAt` on `meta/plan` and `expenses`, bounded listener `limit()` caps, and cold-cache `getDoc` guards on `pushPlan`/`pushExpense`/`pushSettlement`/`createEmailInvite`.
- **Live Cloud Hardening Applied:** Firebase Authentication authorized domains updated for all `trips` Vercel production domains; Firebase browser API key restricted by HTTP referrer; Vercel `ALLOWED_ORIGINS` set and verified live (`403` on unauthorized/missing origin).
- **Residual Trade-Offs (Intentional Free-Tier Choices):**
  - **Contact-number bearer links:** Without paid SMS OTP, a `#invite=` link acts as a single-use bearer capability redeemable by the first verified Google account that opens it before expiry. Owners should not forward links, and can inspect connected members, revoke pending links, or remove anyone anytime.
  - **Redirect sign-in invite handoff & storage partitioning:** When users opt into redirect sign-in, pending invite payloads and a `tpg_redirect_in_progress_v1` resume target are stored briefly in `sessionStorage` (10-minute TTL) and cleared immediately upon return, sign-out, or cancellation — never written to `localStorage`. On boot, `GroupCloudSync` awaits `getRedirectResult()` before resolving signed-out state and surfaces an explicit error pointing to popup sign-in if third-party storage partitioning silently drops the session. `vercel.json` transparently proxies `/__/auth/` and `/__/firebase/` (bypassed by `public/sw.js`) so setting `VITE_SAME_ORIGIN_AUTH=true` after adding the OAuth redirect URI enables first-party redirect auth.
  - **Inherent Starter Tier limits (no Cloud Functions):** `planEntries.payloadJson` validates bounds (`2..8000` chars) and outer braces (`^[{].*[}]$`) with full client-side sanitization (no JSON parser in CEL); Firestore rules cannot count total subcollection docs, enforce `sum(payers.amount) == amount`, or run server-side cascading deletes. Moving to a strict **5/5** would require Blaze billing/Cloud Functions plus splitting all 14 `PlanEntryKind` shapes into separate typed subcollections.
  - **In-memory rate limiting:** Protects warm serverless/Express instances at zero cost without external Redis/WAF. Setting `ALLOWED_ORIGINS` is strongly recommended for self-hosted deployments.
  - **Report-only CSP:** Shipped in report-only mode with `report-uri /api/report` first to validate Google Sign-In and PDF Blob previews before flipping to blocking mode.
  - **Minor backlog items:** Optional `updatedByUid` attribution on `expenses`/`settlements`, locking natural keys (`stopId`/`fieldKey`/`key`) on update for `stopNotes`/`wallet`/`progressFlags`, and emulator testing of a worst-case 20-payer + 20-participant expense against the 1,000-expression CEL budget.

---

## 7. Automated Verification

- **Automated Verification:**

```bash
npm test              # 79 unit tests (firestoreSubcollections, authHelpers, invites, telemetry, crypto, schema, vault, splits, planner, text parser, wizard validation, API guards)
npm run lint          # tsc --noEmit + eslint firestore.rules
npm run test:rules    # 10 static Firestore security rules invariant tests
npm run build         # Production Vite build + service worker precache manifest
```

For production Firestore rules deployment, follow the checklist in [`README.md`](README.md#firebase-setup--rollout) and keep [`security_spec.md`](security_spec.md) in sync.

---

## 8. Reporting a Vulnerability

If you discover a security issue in this repository:

1. **Do not** open a public GitHub issue containing exploit details, invite tokens, or private trip codes.
2. Report it privately via **GitHub Security Advisories** (**Security → Report a vulnerability**) on this repository or directly to the repository maintainer.
3. Include steps to reproduce, the affected path/file, and potential impact. We aim to acknowledge and triage reports promptly.

Never commit `.env`, API keys, service-account JSON files, or real invite links/tokens to the repository.
