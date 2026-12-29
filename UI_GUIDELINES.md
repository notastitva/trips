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

## 3. Checkbox & Toggle Controls (2 Patterns Only)

| Pattern | Appearance | Usage |
| --- | --- | --- |
| **Standard Checkbox** (`.ui-check` wrapping `<input type="checkbox">`) | `18×18px` rounded square (`5px` radius), `appearance: none`, `1.75px solid var(--border-strong)`, checked `var(--teal)` fill with crisp white checkmark, shared `var(--focus-ring)` | **All** checkboxes: Trip Checklist, Packing, AI Wallet review, Print/Reset modals, Trip Wizard options. |
| **Timeline Stop Toggle** (`.stop-check-btn`) | `24×24px` circle (`aria-label` required) | **Only** for checking off stops along the Trip day timeline rail. |

---

## 4. Segmented Controls, Filter Chips & Inputs

- **Segmented Control (`.segmented-bar` > `.segmented-btn`):** `36px` tall pill track (`var(--surface-soft)`, `3px` padding); active item uses `var(--surface)` + `var(--ink)` + subtle elevation. Used identically for **Bookings (`Passes | Checklist | Rules`)**, **Checklist phase**, **Group (`Members | Conflicts | History | Offline`)**, and **Split mode**.
- **Filter Chip (`.filter-chip`):** `30px` tall `999px` pill, `12px / 600`; active state uses `var(--teal)` fill and `var(--on-teal)` text. Used identically across Itinerary filters and Group History filters.
- **Inputs & Selects (`.text-input`, `.form-select`):** `42px` min-height, `8px` radius, `14px`, `1px solid var(--border-strong)`, focus ring `var(--focus-ring)`.
- **Cards (`.section-card`, `.group-card`):** `18px` mobile / `22px` desktop padding, `14px` radius (`--radius-lg`), `1px solid var(--border)`, `var(--surface)` fill, `16px` bottom margin.

---

## 5. Theme Token Hygiene

- Always use defined CSS custom properties from `:root` / `html[data-theme="dark"]` (`--ink`, `--surface`, `--surface-soft`, `--surface-warm`, `--muted`, `--subtle`, `--border`, `--border-strong`, `--teal`, `--teal-dark`, `--on-teal`, `--amber`, `--danger`, `--focus-ring`).
- Never use undefined aliases like `var(--text)` or `var(--card)`, and never hardcode `#0d9488` for brand accents.
