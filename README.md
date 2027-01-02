# Trip Pocket Guide

A calm, private, offline-first Progressive Web App (PWA) for planning single- and multi-location trips — starting from your bookings, adapting automatically to dates and destinations, generating phased checklists, and tracking **"Who Paid What"** in real time with invited collaborators.

## What's Inside

- **5-Step Google-Gated Creation & Adaptation Wizard:**
  1. **Account (Google Sign-In Required):** Verified Google Sign-In is mandatory as Step 1 before planning a new trip (from bookings *or* text only) or using **Adapt Bookings**, linking your account as the trip organizer.
  2. **Trip Input (`Bookings & Details` or `Paste Text Only`):**
     - **Bookings & Details:** Drag-and-drop or upload flight/train/bus/ferry/hotel PDFs or screenshots (validated client-side for type/5 MB size, saved privately offline, auto-parsed via `/api/ai`), paste confirmation text, or add/edit bookings manually with type-aware fields and interactive destination chips.
     - **Paste Text Only:** Paste either a short prompt (e.g., *"5 days in Goa for 4 friends, ₹48k budget, beaches & nightlife"*) **or** a full `Day 1..N` itinerary. Extracts details and preserves parsed day stops online with AI (`text_to_trip`) or offline with the built-in deterministic parser (`src/shared/textItineraryParser.ts`), explicitly flagging any missing required details as stop checks.
  3. **Budget (₹ INR) & Group:** Visual booked-vs-remaining budget meter, hard stop check preventing `budgetCap` below `₹1,000` or the already-booked total (with quick-fill pills), cash-heavy flags, and **verified email-only invites** (with locally remembered suggested email IDs — bare names are rejected; invitees stay **Pending** until they confirm and join via Google Sign-In).
  4. **Things to Do & Notes:** Require at least 1 vibe, pick a pace (`Relaxed`, `Balanced`, `Packed`), add must-dos/constraints, and add optional per-leg notes on multi-destination trips.
  5. **Review & Create:** Shows AI host availability honestly, previews **all** generated/imported days in a scrollable list, creates the tracker, and **auto-syncs a private Firestore Trip Space** (creating pending zero-PII email invite requests for everyone you added).
  - **Strict Stop Checks:** Cannot advance via `Next →` or the stepper past incomplete steps (Step 2 requires either ≥ 1 valid booking *or* Trip Name + valid Start/Return Dates). Unfinished drafts are scoped by `ownerUid` and offered for resume instead of being wiped.
  - Use **Adapt Bookings** anytime later to update bookings, dates, or destinations without losing notes, checks, or logged expenses.
- **Calm 4-Tab Trip Workspace (`Trip · Bookings · Budget · Group`):**
  - **Trip Tab:** Editorial day cards with a **clean, slot-free chronological timeline** (no `Morning / Afternoon / Evening / Night` headings or reorder arrows — stops auto-sort by 12-hour AM/PM start time with `Flexible` at the bottom), **past-midnight next-day carry-over** (`Continues past 12 AM` shows a linked `From Day N` card at the top of Day N+1 without duplicating data), route transition ribbons (`Delhi → Jaipur`), day-strip progress fills & completed checks, `‹ Day N` / `Day N ›` navigation, tappable mobile sticky daybar with progress bar, distinct `~₹` estimate vs. bold `₹` actual spend, **streamlined Stop Editor modal** for adding and editing **any** stop (single **Place or activity name** input with online-only **Mappls Autosuggest** via `/api/places` when `MAPPLS_API_KEY` is configured + Google Maps URL paste, full-width `Day`, 12-hr AM/PM timing with live duration/overnight preview, estimates, collapsible **More details** for Maps link/notes/opening-hours warnings, and collaborator **Propose Change** routing to **Group → Conflicts**), uniform `UI_GUIDELINES.md` card actions (`Log Spend`, `Edit`, `Skip`/`Restore`, `Remove`), inline `↳ transit` connectors, map-pin icon buttons, live multi-location Open-Meteo weather, search/vibe filters, and free offline Route Directory.
  - **Bookings Tab (3 Sub-Tabs — `Passes` | `Checklist` | `Rules`):** Segmented top switcher separates **Passes** (boarding-pass style ticket cards with inline SVG type icons, monospace routes, dashed perforation footers, **one-tap Copy PNR**, `Prepaid`/cost badges, empty-state `+ Add Booking` button, and local-only IndexedDB **Tickets & Documents** vault), **Checklist** (dynamic **Pre-Trip / Mid-Trip / End of Trip** checklist grouped by leg with next milestone deadline and inline duplicate/empty validation), and **Rules** (clean open **Important Rules & Weather Backup** card).
  - **Budget Tab (3 Sub-Tabs — `Expenses` | `Balances` | `Insights`):** Matches **Trip**, **Bookings**, and **Group** with the canonical pill-track switcher right at the top, followed by a compact centered summary card (inline spend vs. cap, `≈ ₹X / person`, slim progress bar, category strip, 3-column KPI tiles, live sync pill, and equal-width **`+ Log Expense`** / **`Edit Cap`** actions). **Expenses** features a compact 1-row **Quick Add** bar (offline parsing + receipt camera scan), rounded-rectangle filters (`All · I Paid · My Share`), and a flat chronological feed of **individual logged expenses** (`36×36px` category icon badges, per-item day/date, payer, optional linked itinerary stop, `you lent` / `you borrowed` / `not involved` impact, and modal **`Delete`** button). **Balances** leads with a centered personal balance banner (`You are owed ₹X` / `You owe ₹X` / `All settled up`), symmetric per-member cards, and aligned **Settle Up** suggestions. **Insights** opens directly to the daily SVG pacing chart, category breakdown, 2-column payment buckets, and cash buffer control.
  - **Group Tab (4 Sub-Tabs — `Members` | `Conflicts` | `History` | `Offline`):** Matches the **Trip** tab's horizontally scrollable pill strip (no 2×2 mobile wrapping). Streamlined **Members** view (strict per-trip isolation, one primary **`Send Invite`** action, collapsed **Join another trip with a code** and **Trip Details & Permissions** disclosures containing QR code, Role Permissions, and Trip Expense Roster — auto-opened when any legacy `Former` traveler exists; `Sign Out` consolidated in `Options (⋯)`, Welcome hub, signed-out pane, and Trip Switcher), honest invite email delivery warnings, ownership transfer (**Make Owner**), side-by-side owner conflict review (**Accept**, **Reject**, **Keep Both**), append-only filterable **History** (`All · People · Expenses · Plan & Budget · Conflicts · Sync`, natural-language labels grouped by date), queued offline changes with **Discard** for permanently failed items, and **Sync Now**.
  - **Compact Header, Dual-State Landing Page & Direct Trip Deletion:** Compact 2-row header (clickable title `▾` opens **Your Trips**, slim sync status chip, `⋯` icon menu), distinct **Signed-Out** editorial landing page (`Continue with Google`) and **Signed-In Travel Hub** (`Welcome back`, pending invites, quick-open saved/cloud trips, 3 clear start cards), and clear trash-icon delete controls inside **Your Trips** supporting both **Remove Local** and **Delete All / Leave & Remove** (plus deleting/leaving recoverable cloud trips directly).
  - **Design Uniformity:** Follows [`UI_GUIDELINES.md`](UI_GUIDELINES.md) across every view and modal (3 button sizes, 4 semantic variants with max 1 primary per card/footer, unified `18×18` rounded-square checkboxes, canonical segmented controls, scrollable pill strips, filter chips, and strict CSS theme token hygiene).
  - **Unified Share & Export (`Options (⋯) → Share & Export…`):** Single bottom-sheet / modal grouping **Share with People** (Trip Summary, Who Paid What), **Export Files** (Calendar `.ics`/Google Calendar, Print / Save PDF keepsake & cheat sheet, Expenses CSV), and **Offline & Full Backup** (`.tpg-updates.json` export/import preview, full `.json` backup/restore).
- **Single-Active-Device Lease, Offline-First Continuation & 3-Way Auto-Merge:**
  - **One Active Device per User:** Signing in with Google on Device B claims `/users/{uid}.activeDeviceId` (`src/shared/deviceSession.ts`). Device A listens in real time, immediately pauses trip listeners and outbox flushing (preserving local unsynced edits safely), re-checks the lease before flushing on reconnect, and offers **`Use This Device`** or **`Sign Out`**.
  - **Continue Offline & Auto-Sync:** Once a trip is active via Google Sign-In, edits continue offline in a durable per-UID/per-trip outbox (`src/shared/syncOutbox.ts`) and flush automatically on reconnect (`Sync Now` available anytime). Service worker cache hashes rotate cleanly on every deploy (`scripts/generate-sw-precache.mjs`).
  - **Automatic 3-Way Merge (`src/shared/syncMerge.ts`):** Disjoint field edits, packing checks, notes, custom stops, and brand-new expenses merge automatically. Overlapping edits and edit-vs-delete conflicts route safely to **Group → Conflicts** with a global owner banner (`Review (N)`).
  - **Owner-Protected Scope:** `meta/plan`, `planEntries`, `planStops`, and `budgetCap` / `cashBuffer` changes require the trip owner (`ownerUid`, transferable via **Make Owner**); collaborators can propose changes and withdraw pending proposals. Conflicts on expenses and stop notes offer **Accept**, **Reject**, or **Keep Both**.
  - **Offline-to-Offline Delta Sharing (`.tpg-updates.json`):** Collaborators without signal can export queued updates (never Vault docs or raw emails) and share via AirDrop / Quick Share / Bluetooth / local Wi-Fi. Owners preview before importing, and idempotent `opId` deduplication skips duplicates when everyone reconnects.
- **Private, Invite-Only Real-Time Group Collaboration:**
  - **Google Sign-In Only** (`email_verified == true` and `google.com` provider enforced in both client and Firestore Rules) — stays on the **free Starter Tier** with zero paid SMS OTP required.
  - **No Open Join-by-Code, No Contact Links & No Unverified Name-Only Guests:** Knowing a trip code or scanning a QR alone never grants access, contact-link bearer tokens are removed completely, and bare names are rejected everywhere. Every invitee stays **Pending** (`Pending (N)` badge in the header) until they sign in with that exact verified Google email and accept — at which point they are automatically added as a **Verified** traveler (synced automatically into `planEntries` by the owner client).
  - **Zero-PII Verified Google Email Allowlist:** Stores only a domain-separated SHA-256 hash (`e_<sha256(tripCode:email)>`) and a masked hint (`pr•••@gmail.com`). Locally remembered suggested emails (`<datalist>` + quick-add chips) stay strictly in your browser per `ownerUid`. Pending requests include one-tap **Resend**, **Email** (`mailto:`), and **Link** buttons.
  - **Always-Visible Sign Out & Shared-Device Locking:** **Sign Out** is available in the header `⋯` **Options** menu (with account name/email & **Switch**), the Welcome hero, **Trip Switcher**, **Wizard Step 1**, and the **Group** tab. Signing out immediately locks and hides private trips, bookings, PNRs, and expenses in the UI without deleting local offline caches, and trips are filtered strictly per signed-in Google UID (`filterTripsForUser`). Legacy unverified guest entries in old JSON backups are kept read-only as **Former** *only* when referenced by existing expenses or settlements.
  - **Collaborator Writes / Owner Controls:** All verified trip members can add/edit `expenses`, `settlements`, `stopNotes`, `wallet`, `customStops`, `customPacking`, and `progressFlags` (with automatic conflict routing to `/changeRequests`). Only the owner can edit `meta/plan`, `planEntries`, `planStops`, `budgetCap`, `cashBuffer`, resolve `/changeRequests`, manage invites, remove members (marking them **Former** to preserve historical *Who Paid What* math), transfer ownership (**Make Owner**), or delete a solo trip space.
  - **Automated Invite Emails + In-App Inbox (Free Tier):**
    - **`POST /api/invite-email` (Brevo Free Tier):** Optional serverless endpoint (300 emails/day free, single verified sender, no custom domain needed). Verifies the caller's Firebase ID token (`RS256`), checks ownership and active pending status in Firestore, enforces an explicit HTTPS origin allowlist, and falls back gracefully to persistent local **`Email` (`mailto:`)** and **Link** buttons when unconfigured.
    - **In-App "Invitations for You" Inbox:** Privacy-safe `/emailInboxes/{emailHash}/invites/{tripCode}` cards let invitees see pending invites in the global top banner, Welcome hero, Trip Switcher, and **Group** tab with one-tap **Accept** or **Decline** — zero raw emails stored in Firestore.
    - **Unified Manage Trip Members & Trip Switcher Recovery:** One email-only invite bar with **Pending Requests**, **Past & Responded** (`Resend` / `Re-invite` / `Revoke` / `× Delete`), **Active Members** (two-tap `Make Owner` & `Remove`), **Recent Activity** feed with `updatedByUid` attribution, live join/decline toasts, honest per-email error reporting, pending-aware **Who Paid What** empty state (`Manage Pending Invites`), and **Synced Cloud Trips** recovery right inside **Your Trips**.
  - **Resilient Sign-In & Joining:** Preloads Firebase Auth for popup-friendly Google Sign-In, shows clear inline errors, gates **Use Redirect Sign-In Instead** behind `VITE_SAME_ORIGIN_AUTH=true`, and lets you paste bare trip codes or `?join=` links directly in the Join box. Clicking **Next →** in **Paste Text Only** mode auto-parses pasted text if you haven't clicked **Build from Text** yet.
  - **Permanent Deletion Tombstones:** Deleting a solo-owned trip wipes known inbox pointers and all subcollections (including `/changeRequests`) first and atomically records a non-readable tombstone under `/deletedTrips/{tripId}` so old codes can never be recreated or hijacked. On multi-member trips, the owner's leave button is labeled **Disconnect Device** until ownership is transferred.
  - Full `.json` backup/restore and offline-first caching included.
- **Privacy-Safe Error Handling & Observability (Free Tier):**
  - Global `error` / `unhandledrejection` handlers plus auth, Firestore, SDK-load, and service-worker error capture via [`src/shared/telemetry.ts`](src/shared/telemetry.ts).
  - PII-scrubbed 30-entry `sessionStorage` diagnostic ring buffer with one-tap **Copy Diagnostic Log** under the header `⋯` (**Options**) menu.
  - Hardened `POST /api/report` receiver for rate-limited client errors and browser CSP violation reports (`report-uri /api/report`), structured single-line JSON logs on `POST /api/ai` and `POST /api/invite-email` (never logging prompts, files, raw emails, or keys), and low-cardinality `@vercel/functions` Custom Metrics (`ai.request`, `ai.duration_ms`, `invite.email`, `client.report`, `csp.violation`).

## Security

See [`SECURITY.md`](SECURITY.md) for the full threat model, authentication & invite cryptography diagram, access control matrix, HTTP header hardening, observability privacy rules, known trade-offs, and vulnerability reporting guidance. For the concise invariant checklist, see [`security_spec.md`](security_spec.md).

## Getting Started

```bash
npm install
cp .env.example .env
npm run dev
```

Open `http://localhost:3000`. Signing in with Google unlocks trip creation, adaptation, and live sync; parsed itineraries, bookings, budgets, and documents work offline without any AI API keys.

### Environment Variables

| Variable | Required | Description |
| --- | --- | --- |
| `GEMINI_API_KEY` | Optional | Enables ticket/permit scanning, receipt parsing, text-to-trip AI extraction, and AI itinerary generation via `POST /api/ai` |
| `GEMINI_MODEL` | Optional | Overrides the default Gemini model (`gemini-4-hydrogen`) |
| `GEMINI_USER_AGENT` | Optional | Adds a custom User-Agent value when calling the Gemini API |
| `BREVO_API_KEY` | Optional | Enables automated invite emails via Brevo free tier (`POST /api/invite-email`; falls back to `mailto:` + Copy Link when unset) |
| `INVITE_FROM_EMAIL` | Optional | Verified sender email address in Brevo (required when `BREVO_API_KEY` is set) |
| `INVITE_FROM_NAME` | Optional | Sender display name for invite emails (default: `Trip Pocket Guide`) |
| `ALLOWED_APP_ORIGINS` | Optional | Comma-separated exact HTTPS origins allowed inside invite email links (defaults to the production Vercel domains) |
| `ALLOWED_ORIGINS` | Optional (recommended in prod) | Comma-separated exact `Origin` allowlist enforced on `POST /api/ai`, `POST /api/invite-email`, and app reports to `POST /api/report` |
| `VITE_SAME_ORIGIN_AUTH` | Optional | Set to `true` **after** adding `https://<your-domain>/__/auth/handler` to Google Cloud OAuth Authorized Redirect URIs to enable first-party same-origin `signInWithRedirect` via the `vercel.json` `/__/auth/` proxy |
| `MAPPLS_API_KEY` | Optional | Enables online-only **Mappls (MapmyIndia) Autosuggest** place autocomplete via `POST /api/places` (free signup, no credit card; venue timings remain manual) |
| `FIREBASE_PROJECT_ID` / `VITE_FIREBASE_PROJECT_ID` | Optional | Overrides the Firebase project ID used by server endpoints (defaults to `delta-manifest-dv85f`) |
| `FIREBASE_DATABASE_ID` / `VITE_FIREBASE_DATABASE_ID` | Optional | Overrides the named Firestore database ID used by server endpoints (defaults to `trip-pocket-guide-db`) |
| `PORT` | Optional | Local Express port (defaults to `3000`) |
| `DISABLE_HMR` | Optional | Set to `true` to disable Vite hot-module reload |

## Scripts

| Command | Action |
| --- | --- |
| `npm run dev` | Start Express + Vite dev server |
| `npm run build` | Build production bundle into `dist/` and inject precache manifest into `dist/sw.js` |
| `npm run lint` | Run TypeScript strict typechecking (`tsc --noEmit` with unused checks) and Firestore rules lint (`eslint firestore.rules`) |
| `npm run lint:types` | TypeScript strict typecheck only |
| `npm run lint:rules` | ESLint security-rules check on `firestore.rules` |
| `npm test` | Run 149 unit tests across 33 suites (`tests/*.test.ts`) |
| `npm run test:rules` | Run 16 Firestore security rules invariant checks (`firestore.rules.test.ts`) |

## Firebase Setup & Rollout

1. Configure your Firebase project (`firebase-applet-config.json` and `.firebaserc`) with a named Firestore database (`trip-pocket-guide-db`).
2. Audit and deploy [`firestore.rules`](firestore.rules) to your named database (example via `gcloud`):
   ```bash
   gcloud alpha firebase security-rules release "cloud.firestore/trip-pocket-guide-db" \
     --source=firestore.rules \
     --project=<YOUR_PROJECT_ID> \
     --quiet
   ```
3. In **Firebase Console → Authentication → Settings → Authorized domains**, ensure your production domain (`trips-one-brown.vercel.app`) and `localhost` (for local testing) are listed — without protocol or port.
4. For **same-origin `signInWithRedirect`** on browsers that partition third-party storage (Chrome 115+, Safari 16.1+, Firefox 109+): add `https://<your-domain>/__/auth/handler` to your Web OAuth 2.0 Client ID's **Authorized redirect URIs** in Google Cloud Console (`APIs & Services → Credentials`), then set `VITE_SAME_ORIGIN_AUTH=true` in Vercel and redeploy (`vercel.json` already proxies `/__/auth/` and `/__/firebase/` transparently, and `public/sw.js` bypasses `/__/`).
5. Restrict browser Firebase API keys in Google Cloud Console by **HTTP referrer** (production domain + `localhost`).
6. On Vercel, set `GEMINI_API_KEY` (if using AI), `BREVO_API_KEY` + `INVITE_FROM_EMAIL` (if using automated invite emails), and `ALLOWED_ORIGINS` to your exact HTTPS origin (e.g. `https://trips-one-brown.vercel.app`).

## Project Structure

```text
api/
  ai.ts                  # Hardened POST /api/ai handler (5 allowed modes incl. text_to_trip, structured logs, metrics)
  health.ts              # Minimal { ok, aiConfigured } health probe
  invite-email.ts        # Hardened POST /api/invite-email Brevo sender (RS256 token check, origin allowlist, PII-free logs)
  places.ts              # Authenticated Mappls Autosuggest proxy
  report.ts              # Hardened POST /api/report receiver for PII-scrubbed client errors & CSP violation reports
src/
  firebaseCloud.ts       # Lazy-loaded Google Auth, invite/inbox sync, outbox, 3-way merge, changeRequests & tombstones
  main.ts                # App controller, 4 tabs (incl. Group w/ Roles/Conflicts/Offline), auto-flush & offline state
  qrSync.ts              # Invite-only QR SVG generator
  ui/
    tripWizard.ts        # 5-step Google-gated wizard (bookings & text-only modes, stop checks, drag-and-drop)
    balancesView.ts      # Who Paid What balances, settlement actions & live-validated split editor
    domUtils.ts          # Escaping, formatting, avatars & image compression helpers
  shared/
    activityLog.ts         # PII-scrubbed history, natural-language progress descriptions & date grouping
    authHelpers.ts         # Pure Firebase Auth error classification & redirect retry metadata
    docVault.ts            # Local-only IndexedDB document vault + data URL / Blob safety
    firestoreSubcollections.ts # Flat per-item subcollection packers, unpackers & diff helpers
    invites.ts             # SHA-256 hashing, E.164 normalization, PII masking & fragment URL builders
    itineraryView.ts       # Time-of-day slot grouping, leg transition ribbons & cost display helpers
    stateSchema.ts         # CSPRNG trip codes, progress sanitization & field-level diffing
    syncMerge.ts         # Deterministic 3-way merge engine & owner-protected mutation classifier
    syncOutbox.ts        # Per-UID/trip durable offline outbox, opId dedup & .tpg-updates.json validator
    telemetry.ts         # PII-scrubbed diagnostic ring buffer, global crash hooks & report beacon
    textItineraryParser.ts # Deterministic offline parser for freeform prompts & Day 1–N itineraries
    tripModel.ts         # Core trip, booking, expense & settlement models/sanitizers
    tripPlannerEngine.ts # Multi-location inference, imported-day merge & offline template generator
    wizardValidation.ts  # Pure stop-check validation gates for Steps 1–5 & stepper locking
    splits.ts            # Who Paid What & settlement simplification engine
  styles/app.css         # Calm light/dark design system
firestore.rules          # Hardened strict Google-only invite-allowlist rules
firestore.rules.test.ts  # Static rules invariant tests
tests/                   # Unit tests (AI guards, auth helpers, core, features, firestoreSubcollections, invites, splits, schema, telemetry, planner, text parser, wizard validation)
SECURITY.md              # Full security architecture, threat model & reporting policy
security_spec.md         # Compact security invariants reference
```

## API Endpoints

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `/api/health` | `GET` | Reports service availability and whether Gemini is configured without exposing secrets |
| `/api/ai` | `POST` | Runs allowlisted Gemini extraction/planning modes with size, origin, and rate limits |
| `/api/places` | `POST` | Returns authenticated Mappls place suggestions when Mappls is configured |
| `/api/invite-email` | `POST` | Sends verified-owner Brevo invite emails and falls back to local sharing when unconfigured |
| `/api/report` | `POST` | Receives PII-scrubbed client and CSP reports with size, origin, and rate limits |

## Troubleshooting

- **Google sign-in is blocked:** confirm the Firebase project's authorized domains and browser API-key HTTP referrer restrictions include the local and deployed origins.
- **Redirect sign-in does not resume:** add `https://<your-domain>/__/auth/handler` as an OAuth redirect URI, set `VITE_SAME_ORIGIN_AUTH=true`, and redeploy.
- **Invite email is not sent:** configure `BREVO_API_KEY`, `INVITE_FROM_EMAIL`, and `ALLOWED_APP_ORIGINS` or `ALLOWED_ORIGINS`; a missing Brevo configuration intentionally falls back to `mailto:` and copy-link sharing.
- **Place search is unavailable:** set `MAPPLS_API_KEY`. Without it, the endpoint returns `configured: false` and the UI remains available for manual locations.
- **Tests or lint fail after a clean checkout:** run `npm ci`, use Node 22.x, then run `npm run lint`, `npm test`, `npm run test:rules`, and `npm run build`.

## License

Licensed under the [Apache License 2.0](LICENSE).
