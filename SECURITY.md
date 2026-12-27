# Security Policy & Architecture — Trip Pocket Guide

Trip Pocket Guide is designed for private group travel planning with minimal PII storage, strict server-enforced Firestore Security Rules, and zero paid SMS infrastructure.

> **Prototype Review Notice:** The Firestore Security Rules (`firestore.rules`) are hardened prototype rules audited independently at **4/5** (zero Critical or Major findings). Always review, re-verify after changes, and test with real accounts before sharing broadly.

---

## 1. Security Goals & Design Decisions

| Goal | Implementation |
| --- | --- |
| **Strict identity verification** | Only verified Google Sign-In accounts (`email_verified == true` and `sign_in_provider == 'google.com'`) can read or write any cloud document. |
| **Zero open join-by-code** | Knowing a trip code or scanning a QR never grants access. Every join requires redeeming an owner-issued, unexpired, single-use invite atomically. |
| **Contact-number invites without SMS billing** | Avoids Firebase Blaze/SMS OTP fees and SMS-pumping risk by issuing a 256-bit CSPRNG fragment link (`#invite=...`) shared via WhatsApp or SMS; the recipient signs in with Google to redeem it once. |
| **Zero raw email/phone PII in Firestore** | Invite records store only domain-separated SHA-256 hashes and masked display hints (`pr•••@gmail.com`, `+91 ••••••3210`). |
| **No orphaned data hijacks** | Deleting a solo-owned trip removes all subcollections first and atomically creates a non-readable `/deletedTrips/{tripId}` tombstone so the code can never be recreated. |
| **Offline docs stay local** | Boarding passes, IDs, tickets, and PDFs live exclusively in browser IndexedDB (`docVault.ts`) — never uploaded to Firestore or serialized into JSON backups. |

---

## 2. Authentication & Invite Architecture

### Supported Providers & Planner Gate
- **Allowed:** Google Sign-In (`google.com`) with `email_verified == true` and a valid `email` claim (`3..320` chars).
- **Blocked (in client and Firestore Rules):** Anonymous auth, email/password, phone/SMS auth, unverified emails, and any other provider.
- **Mandatory Step 1 Planner Gate:** Creating a new trip (from bookings *or* text only) and running **Adapt Bookings** both require a verified Google session as Step 1 (`src/shared/wizardValidation.ts`). Wizard drafts are scoped to `ownerUid` to prevent leakage across accounts on shared devices, and newly created trips auto-create a private Firestore Trip Space when online. Existing saved trips remain readable offline so travelers are never locked out mid-trip.

### Two-Sided Atomic Invite Handshake

```mermaid
sequenceDiagram
    participant Owner as Trip Owner (Google)
    participant FS as Firestore (Rules Enforced)
    participant Guest as Invitee (Google)

    alt Google Email Invite
        Owner->>FS: Create /trips/{code}/invites/e_{sha256(code:email)} (status: pending, exp <= 30d)
        Owner-->>Guest: Share trip code or ?join={code} link/QR
        Guest->>FS: writeBatch: mark invite accepted + append uid to memberUids & lastInviteId
        FS-->>FS: Verify hashing.sha256(code:token.email.lower()) matches + get()/getAfter() both sides
    else Contact-Number Private Link
        Owner->>Owner: Generate 256-bit CSPRNG secretToken in browser
        Owner->>FS: Create /trips/{code}/invites/p_{sha256(code:phone:token)} (no raw phone/token)
        Owner-->>Guest: WhatsApp / SMS link with #invite={code}.{token} (fragment only)
        Guest->>Guest: Strip #invite= from URL immediately via history.replaceState
        Guest->>FS: writeBatch: mark invite accepted + append uid to memberUids & lastInviteId
        FS-->>FS: Verify pending + unexpired + get()/getAfter() atomic join
    end
```

### Why Fragments (`#invite=...`) Matter
- URL fragments are **never** transmitted to web servers, CDNs, proxies, or HTTP `Referer` headers.
- `GroupCloudSync` parses `#invite=` in memory on boot and immediately clears it from the address bar and browser history via `window.history.replaceState`.
- Generated one-time phone links live only in memory (`lastPhoneInviteUrl` in `src/main.ts`) and are cleared on modal close, `Escape`, sign-out, or leave.

---

## 3. Firestore Access Control Matrix (`firestore.rules`)

All unmatched paths fall through to global default deny (`allow read, write: if false;`).

| Path | `get` | `list` | `create` | `update` | `delete` |
| --- | --- | --- | --- | --- | --- |
| `/users/{userId}` | Self (verified Google) | Denied | Self, validated profile, `createdAt == updatedAt == request.time` | Self, immutable `uid`/`createdAt`, `updatedAt == request.time` | Self |
| `/trips/{tripId}` | Verified member, not tombstoned | Denied | Verified Google, sole member `[uid]`, not in `/deletedTrips` | Verified Google via strict Actions 1–4 (see below) | Owner only, atomic tombstone created in `/deletedTrips/{tripId}` |
| `/deletedTrips/{tripId}` | Denied | Denied | Owner only, atomic with deleting `/trips/{tripId}` | Denied | Denied |
| `/trips/{tripId}/invites/{inviteId}` | Owner, email-hash match, or `acceptedByUid` (no pending phone reads) | Owner only | Owner only, `pending`, `acceptedByUid == ''`, `expiresAt <= +30d` | Owner revoke/label edit **or** atomic single-use invite redemption | Owner only |
| `/trips/{tripId}/meta/{docId}` (`plan`, `progress`) | Verified member | Denied | Verified member, strict schema + `updatedBy == uid` + `updatedAt == request.time` | Same as `create` | Owner only |
| `/trips/{tripId}/expenses/{expenseId}` | Verified member | Verified member | Verified member, `createdByUid == uid`, valid epoch ms | Verified member, immutable `id`/`createdByUid`/`createdAt` | Verified member |
| `/trips/{tripId}/settlements/{settlementId}` | Verified member | Verified member | Verified member, `createdByUid == uid`, `from != to`, valid epoch ms | Verified member, immutable `id`/`createdByUid`/`settledAt` | Verified member |

### Trip Update Actions (`/trips/{tripId}`)
- **Action 1 (Member Edit):** Existing member updates `title`, `dateLabel`, `legsSummary`, `totalDays`, `travelers`, or **only their own** `memberProfiles[request.auth.uid]` entry.
- **Action 2 (Invite-Only Join):** Non-member joins up to the 12-member cap via `.toSet().union(...)`, writing only their own `memberProfiles[uid]` entry and referencing an unexpired `pending` invite doc transitioning atomically to `accepted` (`acceptedByUid == uid`).
- **Action 3 (Leave):** Non-owner removes their own UID via `.toSet().difference(...)` and **must delete** their own `memberProfiles[uid]` entry (`!(uid in incoming().memberProfiles)`).
- **Action 4 (Owner Remove):** Owner removes a non-owner member (keeping `ownerUid` in `memberUids`) and may remove at most the corresponding UID key from `memberProfiles`.

### Data Hygiene & Bounds
- `rules_version = '2';` with **zero ternary (`? :`) operators** and **zero backslash escapes**.
- `memberUids` (1..12) and `tripIds` (0..20) are unrolled and validated element-by-element; `memberUids` enforces uniqueness (`toSet().size() == size()`).
- `planPayload` validates exact keys (`TripDefinition`), `schemaVersion == 3`, `size() <= 30`, and array bounds (`days <= 60`, `bookings <= 120`, `stays <= 60`, `legs <= 20`, `travelers <= 20`).
- `progress` requires `updatedBy`/`updatedAt` server checks and bounds all maps/lists (`customStops`/`customPacking <= 120`).
- Epoch ms fields (`createdAt`, `updatedAt`, `settledAt` on expenses/settlements) are bounded to `2020–2100` (`1577836800000..4102444800000`).
- Client `handleFirestoreError()` omits user email and `providerData` from thrown payloads.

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

- **Latest Independent Audit:** `firebase-rules-auditor` scored **`4/5`** (zero Critical or Major findings; deployed live to `cloud.firestore/trip-pocket-guide-db` as ruleset `c1b32bf5-b5c8-4b2b-8396-4a7850d63c88`).
- **Live Cloud Hardening Applied:** Firebase Authentication authorized domains updated for all `trips` Vercel production domains; Firebase browser API key restricted by HTTP referrer; Vercel `ALLOWED_ORIGINS` set and verified live (`403` on unauthorized/missing origin).
- **Residual Trade-Offs (Intentional Free-Tier Choices):**
  - **Contact-number bearer links:** Without paid SMS OTP, a `#invite=` link acts as a single-use bearer capability redeemable by the first verified Google account that opens it before expiry. Owners should not forward links, and can inspect connected members, revoke pending links, or remove anyone anytime.
  - **Redirect sign-in invite handoff:** When users opt into redirect sign-in after a blocked popup, pending invite payloads are stored briefly in `sessionStorage` (10-minute TTL) and removed immediately upon return, sign-out, or cancellation — never written to `localStorage`. `parseJoinInput()` also rejects arbitrary non-invite URLs.
  - **Rules array-loop limit:** CEL cannot loop over arbitrary-length lists; large arrays (`customStops`, `customPacking`, `travelers`, `payers`, `participants`) validate size bounds and sampled entries (`first`/`middle`/`last`), while `memberUids` and `tripIds` are fully unrolled.
  - **In-memory rate limiting:** Protects warm serverless/Express instances at zero cost without external Redis/WAF. Setting `ALLOWED_ORIGINS` is strongly recommended for self-hosted deployments.
  - **Report-only CSP:** Shipped in report-only mode with `report-uri /api/report` first to validate Google Sign-In and PDF Blob previews before flipping to blocking mode.
  - **Minor backlog items:** Deeper nested element validation inside `planPayload`/`progress` dynamic maps, `resource != null` on `trips` `get` (currently fails closed as `permission-denied`), Action 4 profile-orphan cleanup guard, and clamping imported timestamps to `2020–2100` in `src/shared/tripModel.ts`.

---

## 7. Automated Verification

Run the full check suite locally before deploying any change:

```bash
npm test              # 70 unit tests (authHelpers, invites, telemetry, crypto, schema, vault, splits, planner, text parser, wizard validation, API guards)
npm run lint          # tsc --noEmit + eslint firestore.rules
npm run test:rules    # 9 static Firestore security rules invariant tests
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
