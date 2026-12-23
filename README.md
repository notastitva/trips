# Trip Pocket Guide

A calm, collaborative, offline-first Progressive Web App (PWA) for planning single- and multi-location trips — starting from your bookings, adapting automatically to dates and destinations, generating phased checklists, and tracking **"Who Paid What"** in real time across your group.

## What's Inside

- **Bookings-First Creation & Adaptation Wizard:**
  1. **Add Bookings First:** Upload flight/train/bus/ferry/hotel PDFs or screenshots (extracted automatically via `/api/ai` when online & saved privately offline), paste confirmation text, or enter bookings manually.
  2. **Dates & Multi-Location Inference:** Automatically detects your start/return dates, ordered destination legs (e.g., `Jaipur → Udaipur → Jodhpur`), transit days, and tight self-transfer warnings.
  3. **Budget (₹ INR) & Group:** Shows already-booked totals, suggests a budget cap, flags cash-heavy legs, and lets you add everyone going (linked accounts or guest travelers).
  4. **Things to Do & Generate:** Choose vibes, pace, must-dos, and constraints, then generate a full tracker with **AI** (`generate_trip_plan`) or instantly with the **Offline Template** fallback.
  - Use **Adapt Bookings** anytime later to add/change flights or stays without losing notes, checks, or logged expenses.
- **Calm 3-Tab Trip Workspace:**
  - **Trip Tab:** Dynamic `1..N` day strip with leg accent dots, live multi-location Open-Meteo weather (auto-geocoded + marine alerts on coastal legs), compact expandable stop rows, notes, skip/restore, reorder (`↑`/`↓`), custom stops, search, vibe filters, and free offline Route Directory linking directly to Google Maps.
  - **Bookings Tab:** Dynamic bookings/transit table, `.ics` & Google Calendar export, local-only IndexedDB **Tickets & Documents** vault (scoped per trip, auto-extracted into synced wallet references), dynamic **Pre-Trip / Mid-Trip / End of Trip** checklist grouped by leg with next milestone deadline, and collapsible **Important Rules & Weather Backup**.
  - **Budget & Who Paid What Tab:** Hero spend card (logged spend vs. cap, remaining buffer, cash target), inline **Quick Log Expense** (defaults to *paid by me, split equally*, with offline natural-language parsing like *"Cab 900 cash paid by Aman for Priya and Rohan"* and receipt photo scanning), **Who Paid What** balances card, **Simplified Settlements** (*Mark Settled* + WhatsApp summary), **Full Split Editor** (multiple payers, unequal `Exact ₹`, `Shares`, or `Select / Exclude` yourself), daily SVG pacing chart, category breakdown, payment buckets, and CSV export including splits & settlements.
- **Real-Time Group Collaboration & Security:**
  - Lazy-loaded **Firebase Auth + Firestore** subcollection sync supporting up to **12 verified collaborators** (+ guest travelers up to 20 total).
  - Concurrent-safe subcollections: `/trips/{code}/meta/plan`, `/meta/progress` (field-level diffed), `/expenses/{id}`, and `/settlements/{id}` so simultaneous edits never overwrite each other.
  - Owner **Remove** member control, **"This is me"** traveler claiming, 60-bit CSPRNG invite codes, QR invite links, and full `.json` backup/restore.

## Getting Started

```bash
npm install
cp .env.example .env
npm run dev
```

Open `http://localhost:3000`. Everything works offline out of the box without any API keys. Set optional `GEMINI_API_KEY` (and `ALLOWED_ORIGINS`) to enable automatic ticket/receipt parsing and AI itinerary generation via `POST /api/ai`.

## Scripts

| Command | Action |
| --- | --- |
| `npm run dev` | Start Express + Vite dev server |
| `npm run build` | Build production bundle into `dist/` and inject precache manifest into `dist/sw.js` |
| `npm run lint` | Run TypeScript typechecking (`tsc --noEmit`) and Firestore rules lint (`eslint firestore.rules`) |
| `npm test` | Run unit tests (`tests/*.test.ts`) |
| `npm run test:rules` | Run Firestore security rules invariant checks (`firestore.rules.test.ts`) |

## Firebase Rollout

1. Deploy updated [`firestore.rules`](firestore.rules) to your Firebase project.
2. Add your hosting domain(s) under **Firebase Console → Authentication → Settings → Authorized domains**.
3. Restrict browser API keys in Google Cloud Console by HTTP referrer.

## License

Licensed under the [Apache License 2.0](LICENSE).
