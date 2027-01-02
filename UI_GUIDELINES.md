# Trip Pocket Guide — UI & Button Guidelines (Material 3 Expressive)

Single source of truth for keeping buttons, checkboxes, inputs, segmented controls, filter chips, progress indicators, and cards uniform across **Trip**, **Bookings**, **Budget**, **Group**, and all modals/wizards.

---

## 1. Button Scale (3 Sizes Only)

| Class | Height | Padding | Radius | Font | Usage |
| --- | --- | --- | --- | --- | --- |
| `.btn` *(default `md`)* | `44px` | `0 16px` | `999px` (morphs to `12px` on `:active`) | `14px / 600` | Hero CTAs, full-width actions, primary modal confirm |
| `.btn-sm` | `36px` | `0 14px` | `999px` (morphs to `10px` on `:active`) | `13px / 600` | Card header actions, row actions (`Edit`, `Undo`), inline forms (`Add`, `Send`), modal `Close` |
| `.btn-icon` | `36×36px` | `0` | `12px` (morphs to `999px` on `:active`) | icon `15px` | Icon-only controls (`×` delete, `Maps` pin, `⋯` options). **Always** include `aria-label`. |

- Do **not** invent custom per-feature button heights or radii (e.g., no one-off `padding: 12px 22px` or `4px 10px` overrides).

---

## 2. Button Variants (4 Variants Only)

| Class | Visual | Rule |
| --- | --- | --- |
| `.btn-primary` *(teal; `.btn-teal` is an alias)* | Solid `var(--teal)` fill, `var(--on-teal)` text | **Max 1 primary button per card, view, or modal footer.** |
| `.btn` *(default secondary)* | Tonal `var(--md-surface-container)` fill, subtle border, `var(--ink)` text | Secondary actions (`Copy Link`, `Receipt`, `Cancel` next to primary). |
| `.btn-ghost` | Transparent fill, `var(--md-state-hover)` hover fill, `var(--muted)` / `var(--ink)` text | Low-emphasis controls (`Edit`, `Undo`, `Close`, `Copy Code`, `Cancel` in dense rows). |
| `.btn-danger` / `.btn-danger-outline` | Solid `var(--danger)` fill (`var(--md-on-danger)` text) or danger text + soft border (`var(--md-error-container)` hover) | Destructive actions only. Use `.is-busy` + disabled state during async deletion. |

- **Uniform Back Button:** Every full-screen or top-level sub-view (such as **New Trip**, **Edit Trip**, and **Group, Roles & Sync** when opened from Home) uses a **left-aligned** `.btn.btn-icon.btn-ghost` button with the same `20×20` left-arrow SVG (`stroke-width="2.2"`, `aria-label`, `title="Back"`). Never use a right-aligned text-only `Back` button.

---

## 3. Checkbox & Progress Controls

| Pattern | Appearance | Usage |
| --- | --- | --- |
| **Standard Checkbox** (`.ui-check` wrapping `<input type="checkbox">`, and `.stop-check-btn` on the Trip timeline) | `20×20px` rounded square (`6px` radius), `1.75px solid var(--border-strong)`, checked `var(--teal)` fill with spring pop (`m3e-check-pop`), shared `var(--focus-ring)`. | **All** checkboxes across the app: Trip timeline stops, Trip Checklist, Packing, AI Wallet review, Print/Reset modals, and Trip Wizard options. |
| **Indeterminate Linear Progress** (`<progress class="m3-linear-progress">`, optional `.is-danger`) | `4px` tall pill track with dual-segment sliding/stretching fill (slowed under `prefers-reduced-motion: reduce`, `forced-colors` safe). | Async actions such as deleting/leaving a trip (pair with a polite `role="status"` label). |
| **Inline Spinner** (`<progress class="m3-spinner">`) | Semantic circular arc spinner using `conic-gradient` + `background-clip: border-area` (with `mask-image` fallback). | Compact inline activity beside status text. |

---

## 4. Sub-Tab Pill Tracks, Filter Chips, Sheets & Inputs

- **Sub-Tab Pill Track (`.segmented-bar` > `.segmented-btn`, `.group-subtabs` > `.group-subtab-btn`):** Horizontally scrollable pill track (`999px` radius, `var(--md-surface-container-high)`, `4px` padding) containing `36px` tall pill items; active item uses `var(--md-primary-container)` fill and `var(--md-on-primary-container)` text with spring pop.
- **Filter Chip (`.filter-btn`, `.filter-chip`, `.history-filter-btn`):** Rounded rectangle (`10px`) when unselected, morphing to full pill (`999px`) with `var(--md-primary-container)` fill when active.
- **Mobile Floating Dock & FAB:** Elevated pill bottom nav (`62px` tall) paired with an expressive squircle-to-pill FAB (`18px` resting radius, `999px` when expanded, `14px` on press).
- **Mobile Bottom Sheets (`src/shared/sheetSwipe.ts`):** `28px` expressive corners (`28px 28px 0 0` on mobile bottom sheets), spring entrance animation, touch swipe-down dismissal.
- **Inputs & Selects (`.text-input`, `.form-select`):** `42px` min-height, `14px` radius (`--radius-md`), tonal `var(--md-surface-container-low)` fill, focus ring `var(--focus-ring)`.
- **Cards (`.section-card`, `.group-card`, `.day-card`):** `18px` mobile / `22px` desktop padding, `20px` radius (`--radius-lg`), `var(--md-surface-container-lowest)` fill, tonal elevation `--md-elevation-1`.
- **Full-Screen Trip Planner & Edit Trip (`.wizard-fullscreen-shell`):** Opens at `100dvh` with a minimal top bar, sticky `m3-linear-progress`, single centered canvas (`max-width: 700px`), and frosted bottom bar. **New Trip** has no stepper (`Quick start | Tickets / PDFs | Paste notes` + progressive optional pill drawers). **Edit / Adapt Trip** uses direct-jump pill tabs (`Bookings · Dates & Route · Budget · Style`) with a live diff summary bar.

---

## 5. Spacing, Padding & Separation Scale (`4px` base grid)

| Token | Value | Usage |
| --- | --- | --- |
| `--space-1` | `4px` | Icon-to-label nudge, tight inline badge gaps |
| `--space-2` | `8px` | Sibling buttons, input + submit button gap, chip row gap |
| `--space-3` | `12px` | Form label/helper-to-field spacing, stacked list rows |
| `--space-4` | `16px` | Between cards, section top padding below a divider, compact card padding |
| `--space-5` | `20px` | Margin above a separated card footer or destructive action row |
| `--space-6` | `24px` | Desktop section breathing room and hero padding |

- **One primary intent per card:** Don't bury an unrelated action (such as **Join Another Trip**) inside the active trip's member card as a collapsed row. Give it its own highlighted tonal card when it's a core flow.
- **Balanced left-to-right button grids:** For fixed sets of 2–8 equal options (duration chips, sample prompts, booking types, budget presets), use equal-width CSS grids (`grid-template-columns: repeat(2|3|4, minmax(0, 1fr))`) so rows span edge-to-edge without ragged empty space on the right. For secondary optional disclosure chips with variable metadata (like `.wizard-optional-pills`), use a compact `36px`-tall single-line horizontally scrollable flex row (`overflow-x: auto`, hidden scrollbar, `white-space: nowrap`) to keep vertical chrome light.
- **Separate destructive actions:** Actions like `Delete Space`, `Leave Trip`, or `Remove` must never sit flush beneath an input or unrelated control. Always place them in a footer row with `margin-top: var(--space-5)`, `padding-top: var(--space-4)`, and `border-top: 1px solid var(--border)`.
- **No orphan borders:** Hide container wrappers (like `#cloud-space-actions`) whenever their action button is hidden.

---

## 6. Theme Token Hygiene

- Always use defined CSS custom properties from `:root` / `html[data-theme="dark"]` (`--ink`, `--surface`, `--surface-soft`, `--surface-warm`, `--md-surface-container-*`, `--md-primary-container`, `--md-on-primary-container`, `--md-error-container`, `--md-on-error-container`, `--muted`, `--subtle`, `--border`, `--border-strong`, `--teal`, `--teal-dark`, `--on-teal`, `--amber`, `--danger`, `--focus-ring`, `--space-1`…`--space-6`, `--md-spring-spatial-fast`, `--md-spring-spatial-default`, `--md-spring-effects`).
- Never use undefined aliases like `var(--text)` or `var(--card)`, and never hardcode `#0d9488` for brand accents.

---

## 7. Desktop Workspace Layout (`>= 1024px`)

- **Mobile-first preservation:** Layout wrappers (`.desktop-top-chrome`, `.itinerary-desktop-grid`, `.bookings-passes-grid`, `.budget-desktop-grid`, `.group-members-grid`) use `display: contents` below `1024px` so mobile (`< 768px`) and tablet (`768–1023px`) remain untouched.
- **Unified Sticky Top Bar (`.desktop-top-chrome`):** Single-row translucent sticky header (`backdrop-filter: blur(14px)`, `scrollbar-gutter: stable` on `html`, `scroll-padding-top: 96px`) pairing trip title/meta (left), `.main-tabs` pill track (center), and sync chip + avatar (right).
- **Two-Column Tab Workspaces:**
  - **Trip:** Timeline / Map Directory (`minmax(0, 1fr)`) + sticky `320px` right rail (compact 2-col day jump grid, always-visible search, filter chips, `Map Directory`, `Show All Days`). Multi-day **Show All Days** and **Map Directory** shift to 2-column grids at `>= 1200px`.
  - **Bookings:** Natural-width sub-tab pills; **Passes** side-by-side (`1.15fr` Bookings & Transit + sticky `0.85fr` Ticket Vault); **Checklist** capped at `1040px`; **Rules** 3-col at `>= 1280px` when `>= 3` items.
  - **Budget:** Persistent sticky `360px` left KPI rail beside natural-width sub-tabs and active panel; **Insights** pairs chart and breakdown side-by-side.
  - **Group:** Natural-width sub-tab pills; **Members** pairs active trip card (`1.2fr`) beside sticky `Join Another Trip` + `Trip Details & Permissions` (`320–380px`); **Conflicts / History / Offline** capped at `980px`.
- **Print safety:** `@media print` collapses all desktop grid wrappers back to `display: block; position: static;`.


