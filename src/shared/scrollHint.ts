const SHEET_SELECTOR = '.ios-install-sheet, .tools-popover';

function getActiveScrollableSheet(): HTMLElement | null {
  if (typeof document === 'undefined') return null;

  // Prefer the topmost open modal sheet
  const openBackdrops = Array.from(document.querySelectorAll<HTMLElement>('.ios-install-backdrop.is-open'));
  if (openBackdrops.length > 0) {
    const topBackdrop = openBackdrops[openBackdrops.length - 1];
    const sheet = topBackdrop.querySelector<HTMLElement>('.ios-install-sheet');
    if (sheet) return sheet;
  }

  // Otherwise check the Options popover sheet
  const popover = document.getElementById('header-tools-popover');
  if (popover && popover.classList.contains('is-open')) {
    return popover;
  }

  return null;
}

function updateSheetClasses(sheet: HTMLElement): { moreStart: boolean; moreEnd: boolean } {
  const maxScroll = Math.max(0, sheet.scrollHeight - sheet.clientHeight);
  const moreStart = maxScroll > 16 && sheet.scrollTop > 12;
  const moreEnd = maxScroll > 16 && sheet.scrollTop < maxScroll - 16;
  sheet.classList.toggle('more-start', moreStart);
  sheet.classList.toggle('more-end', moreEnd);
  return { moreStart, moreEnd };
}

/**
 * Wires dynamic scroll-edge affordance classes (`more-start` / `more-end`) and a single
 * subtle floating "More below" pill button onto all popup sheets and the Options menu.
 * Automatically updates on open, scroll, resize, and dynamic content changes.
 */
export function initSheetScrollHints(): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;

  const existing = document.getElementById('sheet-scroll-cue-btn') as HTMLButtonElement | null;
  const cueBtn = existing || document.createElement('button');
  if (!existing) {
    cueBtn.id = 'sheet-scroll-cue-btn';
    cueBtn.type = 'button';
    cueBtn.className = 'sheet-scroll-cue no-print';
    cueBtn.setAttribute('aria-label', 'Scroll down for more');
    cueBtn.innerHTML =
      '<span>Scroll for more</span>' +
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<polyline points="6 9 12 15 18 9"></polyline>' +
      '</svg>';
    document.body.appendChild(cueBtn);
  }

  let currentSheet: HTMLElement | null = null;
  let rafId = 0;

  const positionAndSync = () => {
    rafId = 0;
    const sheet = getActiveScrollableSheet();
    if (currentSheet && currentSheet !== sheet) {
      currentSheet.classList.remove('more-start', 'more-end');
    }
    currentSheet = sheet;

    if (!sheet) {
      cueBtn.classList.remove('is-visible');
      return;
    }

    const { moreEnd } = updateSheetClasses(sheet);
    if (!moreEnd) {
      cueBtn.classList.remove('is-visible');
      return;
    }

    const rect = sheet.getBoundingClientRect();
    if (rect.height < 120 || rect.bottom <= 0) {
      cueBtn.classList.remove('is-visible');
      return;
    }

    // Offset cue cleanly above any sticky wizard footer so it never overlaps buttons
    let footerOffset = 14;
    const stickyFooter = sheet.querySelector<HTMLElement>('.wizard-footer-wrap');
    if (stickyFooter) {
      const fRect = stickyFooter.getBoundingClientRect();
      if (fRect.height > 0 && fRect.bottom >= rect.bottom - 4) {
        footerOffset = Math.round(fRect.height + 10);
      }
    }

    const bottomFromViewport = Math.max(12, Math.round(window.innerHeight - rect.bottom + footerOffset));
    cueBtn.style.bottom = `${bottomFromViewport}px`;
    cueBtn.classList.add('is-visible');
  };

  const scheduleSync = () => {
    if (rafId) return;
    rafId = window.requestAnimationFrame(positionAndSync);
  };

  cueBtn.addEventListener('click', () => {
    const sheet = getActiveScrollableSheet();
    if (!sheet) return;
    sheet.scrollBy({ top: Math.max(180, Math.round(sheet.clientHeight * 0.6)), behavior: 'smooth' });
  });

  // Listen to scroll events on any sheet (capture phase handles non-bubbling scroll events)
  document.addEventListener(
    'scroll',
    (e) => {
      const target = e.target;
      if (target instanceof HTMLElement && target.matches(SHEET_SELECTOR)) {
        scheduleSync();
      }
    },
    true
  );

  // Re-evaluate after opens, closes, tab switches, disclosure toggles, and dynamic form renders
  const mo = new MutationObserver(() => {
    scheduleSync();
    window.setTimeout(scheduleSync, 240);
  });

  for (const el of Array.from(document.querySelectorAll<HTMLElement>('.ios-install-backdrop, #header-tools-popover'))) {
    mo.observe(el, { attributes: true, attributeFilter: ['class'], childList: true, subtree: true });
  }

  window.addEventListener('resize', scheduleSync, { passive: true });
  window.visualViewport?.addEventListener('resize', scheduleSync, { passive: true });
  window.visualViewport?.addEventListener('scroll', scheduleSync, { passive: true });

  scheduleSync();
}
