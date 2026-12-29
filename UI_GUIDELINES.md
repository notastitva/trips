# Trip Pocket Guide — UI & Button Guidelines

Single source of truth for keeping buttons, checkboxes, inputs, segmented controls, filter chips, and cards uniform across **Trip**, **Bookings**, **Budget**, **Group**, and all modals/wizards.

---

## 1. Button Scale (3 Sizes Only)

| Class | Height | Padding | Radius | Font | Usage |
| --- | --- | --- | --- | --- | --- |
| `.btn` *(default `md`)* | `44px` | `0 16px` | `10px` (`--radius-md`) | `14px / 600` | Hero CTAs, full-width actions, primary modal confirm |
| `.btn-sm` | `34px` | `0 12px` | `8px` (`--radius-sm`) | `13px / 600` | Card header actions, row actions (`Edit`, `Undo`), inline forms (`Add`, `Send`), modal `Close` |
| `.btn-icon` | `32×32px` | `0` | `8px` (`--radius-sm`) | icon `15px` | Icon-only controls (`×` delete, `↑`/`↓` reorder, `Maps` pin, `⋯` options). **Always** include `aria-label`. |

- Do **not** invent custom per-feature button heights or radii (e.g., no one-off `padding: 12px 22px` or `4px 10px` overrides).

---

## 2. Button Variants (4 Variants Only)

| Class | Visual | Rule |
| --- | --- | --- |
| `.btn-primary` *(teal; `.btn-teal` is an alias)* | Solid `var(--teal)` fill, `var(--on-teal)` text | **Max 1 primary button per card, view, or modal footer.** |
| `.btn` *(default secondary)* | `var(--surface)` fill, `1px solid var(--border-strong)`, `var(--ink)` text | Secondary actions (`Copy Link`, `Receipt`, `Cancel` next to primary). |
| `.btn-ghost` | Transparent fill, subtle warm hover fill, `var(--muted)` / `var(--ink)` text | Low-emphasis controls (`Edit`, `Undo`, `Close`, `Copy Code`, `Cancel` in dense rows). |
| `.btn-danger` / `.btn-danger-outline` | Solid `var(--danger)` fill (modal confirm) or danger text + soft border (row `Discard` / `Remove`) | Destructive actions only. |

---

## 3. Checkbox Controls (1 Unified Pattern Everywhere)

| Pattern | Appearance | Usage |
| --- | --- | --- |
| **Standard Checkbox** (`.ui-check` wrapping `<input type="checkbox">`, and `.stop-check-btn` on the Trip timeline) | `18×18px` rounded square (`5px` radius), `1.75px solid var(--border-strong)`, checked `var(--teal)` fill with crisp `var(--on-teal)` checkmark, shared `var(--focus-ring)`. `.stop-check-btn` expands its invisible touch target to `36×36px` via `::before`. | **All** checkboxes across the app: Trip timeline stops, Trip Checklist, Packing, AI Wallet review, Print/Reset modals, and Trip Wizard options. |

---

## 4. Sub-Tab Pill Tracks, Filter Chips, Sheets & Inputs

- **Sub-Tab Pill Track (`.segmented-bar` > `.segmented-btn`, `.group-subtabs` > `.group-subtab-btn`):** Horizontally scrollable rounded-rectangle track (`12px` radius, `var(--surface-soft)`, `1px solid var(--border)`, `4px` padding) containing `36px` tall `8px`-radius pills; active item uses `var(--teal)` fill and `var(--on-teal)` text. Used identically for **Bookings (`Passes | Checklist | Rules`)**, **Budget (`Expenses | Balances | Insights`)**, and **Group (`Members | Conflicts | History | Offline`)**.
- **Filter Chip (`.filter-btn`, `.filter-chip`, `.history-filter-btn`):** Rounded rectangle (`var(--radius-sm)` / `7px`, never `999px` capsules), `12–13px / 600`; used consistently across **Trip** itinerary filters, **Budget → Expenses** filters (`All · I Paid · My Share`), and **Group → History** filters.
- **Mobile Bottom Sheets (`src/shared/sheetSwipe.ts`):** All `.ios-install-sheet` modals and the **`⋯` Options** sheet support touch swipe-down dismissal from the grab handle, header, or top scroll position (`scrollTop <= 0`).
- **Inputs & Selects (`.text-input`, `.form-select`):** `42px` min-height, `8px` radius, `14px`, `1px solid var(--border-strong)`, focus ring `var(--focus-ring)`.
- **Cards (`.section-card`, `.group-card`):** `18px` mobile / `22px` desktop padding, `14px` radius (`--radius-lg`), `1px solid var(--border)`, `var(--surface)` fill, `16px` bottom margin.

---

## 5. Theme Token Hygiene

- Always use defined CSS custom properties from `:root` / `html[data-theme="dark"]` (`--ink`, `--surface`, `--surface-soft`, `--surface-warm`, `--muted`, `--subtle`, `--border`, `--border-strong`, `--teal`, `--teal-dark`, `--on-teal`, `--amber`, `--danger`, `--focus-ring`).
- Never use undefined aliases like `var(--text)` or `var(--card)`, and never hardcode `#0d9488` for brand accents.
