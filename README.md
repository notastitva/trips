# Trip Pocket Guide

A calm, private, offline-first Progressive Web App (PWA) for planning single- and multi-location trips — starting from your bookings, adapting automatically to dates and destinations, generating phased checklists, and tracking **"Who Paid What"** in real time with invited collaborators.

## What's Inside

- **Bookings-First Creation & Adaptation Wizard:**
  1. **Add Bookings First:** Upload flight/train/bus/ferry/hotel PDFs or screenshots (auto-extracted via `/api/ai` when online & saved privately offline), paste confirmation text, or enter bookings manually.
  2. **Dates & Multi-Location Inference:** Automatically detects start/return dates, ordered destination legs (e.g., `Jaipur → Udaipur → Jodhpur`), transit days, and tight self-transfer warnings.
  3. **Budget (₹ INR) & Group:** Shows already-booked totals, suggests a budget cap, flags cash-heavy legs, and lets you add everyone going (linked accounts or guest travelers).
  4. **Things to Do & Generate:** Choose vibes, pace, must-dos, and constraints, then generate a full tracker with **AI** (`generate_trip_plan`) or instantly with the **Offline Template** fallback.
  - Use **Adapt Bookings** anytime later to add or change flights/stays without losing notes, checks, or logged expenses.
- **Calm 3-Tab Trip Workspace:**
  - **Trip Tab:** Dynamic `1..N` day strip with leg accent dots, live multi-location Open-Meteo weather (auto-geocoded + marine alerts on coastal legs), compact expandable stop rows, notes, skip/restore, reorder (`↑`/`↓`), custom stops, search, vibe filters, and free offline Route Directory linking directly to Google Maps.
  - **Bookings Tab:** Dynamic bookings/transit table, `.ics` & Google Calendar export, local-only IndexedDB **Tickets & Documents** vault (scoped per trip, auto-extracted into synced wallet references), dynamic **Pre-Trip / Mid-Trip / End of Trip** checklist grouped by leg with next milestone deadline, and collapsible **Important Rules & Weather Backup**.
  - **Budget & Who Paid What Tab:** Hero spend card (logged spend vs. cap, remaining buffer, cash target), inline **Quick Log Expense** (offline natural-language parsing + receipt photo scanning), **Who Paid What** balances card, **Simplified Settlements** (*Mark Settled* + WhatsApp summary), **Full Split Editor** (multiple payers, unequal `Exact ₹`, `Shares`, or `Select / Exclude` yourself), daily SVG pacing chart, category breakdown, payment buckets, and CSV export.
- **Private, Invite-Only Real-Time Group Collaboration:**
  - **Google Sign-In Only** (`email_verified == true` and `google.com` provider enforced in both client and Firestore Rules) — stays on the **free Starter Tier** with zero paid SMS OTP required.
  - **No Open Join-by-Code:** Knowing a trip code or scanning a QR alone never grants access. Only the trip owner can invite collaborators (up to **12 verified Google accounts** + guest travelers up to 20 total).
  - **Two Zero-PII Invite Methods:**
    - **Google Email Allowlist:** Stores only a domain-separated SHA-256 hash (`e_<sha256(tripCode:email)>`) and a masked hint (`pr•••@gmail.com`). Firestore Rules verify the caller's Google-verified email cryptographically at join time.
    - **Contact Number Private Link:** Mints a **single-use, 7-day expiring, 256-bit CSPRNG link** placed in the URL fragment (`#invite=<CODE>.<TOKEN>`) with one-tap **WhatsApp**, **SMS**, and **Copy Link** share buttons. Neither the raw phone number nor the secret token is stored in Firestore; the recipient opens the link and signs in with Google to redeem it atomically.
  - **Equal Edit Access / Owner Controls:** All verified trip members can edit the plan, progress, expenses, and settlements across concurrent-safe subcollections (`/meta/plan`, `/meta/progress`, `/expenses/{id}`, `/settlements/{id}`). Only the owner can create/revoke/delete invites, remove members, or delete the trip space.
  - **Permanent Deletion Tombstones:** Deleting a solo-owned trip wipes all subcollections first and atomically records a non-readable tombstone under `/deletedTrips/{tripId}` so old codes can never be recreated or hijacked.
  - Full `.json` backup/restore and offline-first caching included.

## Security

See [`SECURITY.md`](SECURITY.md) for the full threat model, authentication & invite cryptography diagram, access control matrix, HTTP header hardening, known trade-offs, and vulnerability reporting guidance. For the concise invariant checklist, see [`security_spec.md`](security_spec.md).

## Getting Started

```bash
npm install
cp .env.example .env
npm run dev
```

Open `http://localhost:3000`. Everything works offline out of the box without any API keys.

### Environment Variables

| Variable | Required | Description |
| --- | --- | --- |
| `GEMINI_API_KEY` | Optional | Enables ticket/permit scanning, receipt parsing, and AI itinerary generation via `POST /api/ai` |
| `GEMINI_MODEL` | Optional | Overrides the default Gemini model (`gemini-4-hydrogen`) |
| `ALLOWED_ORIGINS` | Optional (recommended in prod) | Comma-separated exact `Origin` allowlist enforced on `POST /api/ai` |
| `APP_URL` | Optional | Public URL where the app is hosted |

## Scripts

| Command | Action |
| --- | --- |
| `npm run dev` | Start Express + Vite dev server |
| `npm run build` | Build production bundle into `dist/` and inject precache manifest into `dist/sw.js` |
| `npm run lint` | Run TypeScript typechecking (`tsc --noEmit`) and Firestore rules lint (`eslint firestore.rules`) |
| `npm run lint:types` | TypeScript typecheck only |
| `npm run lint:rules` | ESLint security-rules check on `firestore.rules` |
| `npm test` | Run unit tests (`tests/*.test.ts`, including `tests/invites.test.ts`) |
| `npm run test:rules` | Run Firestore security rules invariant checks (`firestore.rules.test.ts`) |

## Firebase Setup & Rollout

1. Configure your Firebase project (`firebase-applet-config.json` and `.firebaserc`) with a named Firestore database (`trip-pocket-guide-db`).
2. Audit and deploy [`firestore.rules`](firestore.rules) to your named database (example via `gcloud`):
   ```bash
   gcloud alpha firebase security-rules release "cloud.firestore/trip-pocket-guide-db" \
     --source=firestore.rules \
     --project=<YOUR_PROJECT_ID> \
     --quiet
   ```
3. In **Firebase Console → Authentication → Settings → Authorized domains**, ensure your production domain (e.g. `honeymoney-rosy.vercel.app`) and `localhost` (for local testing) are listed — without protocol or port.
4. Restrict browser Firebase API keys in Google Cloud Console by **HTTP referrer** (production domain + `localhost`).
5. On Vercel, set `GEMINI_API_KEY` (if using AI) and `ALLOWED_ORIGINS` to your exact HTTPS origin.

## Project Structure

```text
api/
  ai.ts                  # Hardened POST /api/ai handler (4 allowed modes, rate limit, origin guard)
  health.ts              # Minimal { ok, aiConfigured } health probe
src/
  firebaseCloud.ts       # Lazy-loaded Google Auth, invite management, atomic batch sync & tombstones
  main.ts                # App controller, tabs, modals, invite UI & offline state
  qrSync.ts              # Invite-only QR SVG generator
  shared/
    docVault.ts          # Local-only IndexedDB document vault + data URL / Blob safety
    invites.ts           # SHA-256 hashing, E.164 normalization, PII masking & fragment URL builders
    stateSchema.ts       # CSPRNG trip codes, progress sanitization & field-level diffing
    tripModel.ts         # Core trip, booking, expense & settlement models/sanitizers
    tripPlannerEngine.ts # Multi-location inference & offline template generator
    splits.ts            # Who Paid What & settlement simplification engine
  styles/app.css         # Calm light/dark design system
firestore.rules          # Hardened strict Google-only invite-allowlist rules
firestore.rules.test.ts  # Static rules invariant tests
tests/                   # Unit tests (AI guards, core, features, invites, splits, schema, planner)
SECURITY.md              # Full security architecture, threat model & reporting policy
security_spec.md         # Compact security invariants reference
```

## License

Licensed under the [Apache License 2.0](LICENSE).
