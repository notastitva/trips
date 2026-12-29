/**
 * Reusable touch swipe-down-to-dismiss behavior for mobile bottom sheets
 * (Options menu, Log Expense, Trip Switcher, Share & Export, Wizard, etc.).
 */

export const SHEET_DISMISS_DISTANCE_PX = 90;
export const SHEET_DISMISS_FLICK_MIN_PX = 40;
export const SHEET_DISMISS_FLICK_VELOCITY = 0.45; // px/ms

export function shouldDismissSheetSwipe(deltaY: number, velocityPxPerMs: number): boolean {
  if (deltaY >= SHEET_DISMISS_DISTANCE_PX) return true;
  if (deltaY >= SHEET_DISMISS_FLICK_MIN_PX && velocityPxPerMs >= SHEET_DISMISS_FLICK_VELOCITY) return true;
  return false;
}

export function isSwipeIgnoreTag(tagName: string, startedOnHandle: boolean): boolean {
  if (startedOnHandle) return false;
  const tag = tagName.toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'OPTION';
}

export interface SheetSwipeOptions {
  backdropEl?: HTMLElement | null;
  handleSelector?: string;
}

function hasScrollableHorizontalAncestor(el: HTMLElement | null, boundary: HTMLElement): boolean {
  let node: HTMLElement | null = el;
  while (node && node !== boundary) {
    if (node.scrollWidth > node.clientWidth + 4) {
      const style = window.getComputedStyle(node);
      if (style.overflowX === 'auto' || style.overflowX === 'scroll') return true;
    }
    node = node.parentElement;
  }
  return false;
}

export function wireSheetSwipeDismiss(
  sheetEl: HTMLElement | null,
  onDismiss: () => void,
  opts?: SheetSwipeOptions
): () => void {
  if (!sheetEl) return () => undefined;
  const handleSelector =
    opts?.handleSelector || '.sheet-grab-handle, .sheet-mobile-header, .upgrade-modal-head';
  const backdropEl = opts?.backdropEl ?? null;

  let tracking = false;
  let dragging = false;
  let startedOnHandle = false;
  let startX = 0;
  let startY = 0;
  let lastY = 0;
  let startTime = 0;

  const resetInlineStyles = (animateBack: boolean): void => {
    if (animateBack) {
      sheetEl.style.transition = 'transform 0.2s cubic-bezier(0.16, 1, 0.3, 1)';
      sheetEl.style.transform = '';
      if (backdropEl) {
        backdropEl.style.transition = 'opacity 0.2s ease';
        backdropEl.style.opacity = '';
      }
      window.setTimeout(() => {
        sheetEl.style.transition = '';
        if (backdropEl) backdropEl.style.transition = '';
      }, 220);
    } else {
      sheetEl.style.transition = '';
      sheetEl.style.transform = '';
      if (backdropEl) {
        backdropEl.style.transition = '';
        backdropEl.style.opacity = '';
      }
    }
  };

  const onTouchStart = (e: TouchEvent): void => {
    if (e.touches.length !== 1) return;
    const target = e.target as HTMLElement | null;
    startedOnHandle = Boolean(target?.closest(handleSelector));
    if (isSwipeIgnoreTag(target?.tagName || '', startedOnHandle)) return;
    if (!startedOnHandle && sheetEl.scrollTop > 0) return;
    if (!startedOnHandle && hasScrollableHorizontalAncestor(target, sheetEl)) return;

    const touch = e.touches[0];
    tracking = true;
    dragging = false;
    startX = touch.clientX;
    startY = touch.clientY;
    lastY = touch.clientY;
    startTime = Date.now();
  };

  const onTouchMove = (e: TouchEvent): void => {
    if (!tracking || e.touches.length !== 1) return;
    const touch = e.touches[0];
    const dx = touch.clientX - startX;
    const dy = touch.clientY - startY;

    if (!dragging) {
      if (dy < 0 && !startedOnHandle) {
        tracking = false;
        return;
      }
      if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 8 && !startedOnHandle) {
        tracking = false;
        return;
      }
      if (dy < 6) return;
      if (!startedOnHandle && sheetEl.scrollTop > 0) {
        tracking = false;
        return;
      }
      dragging = true;
      sheetEl.style.transition = 'none';
      if (backdropEl) backdropEl.style.transition = 'none';
    }

    lastY = touch.clientY;
    const clamped = Math.max(0, dy);
    sheetEl.style.transform = `translateY(${Math.round(clamped)}px)`;
    if (backdropEl) {
      const fade = Math.max(0.15, 1 - clamped / 340);
      backdropEl.style.opacity = fade.toFixed(3);
    }
    if (e.cancelable) e.preventDefault();
  };

  const finishDrag = (cancelled: boolean): void => {
    if (!tracking) return;
    const wasDragging = dragging;
    const deltaY = Math.max(0, lastY - startY);
    const elapsed = Math.max(1, Date.now() - startTime);
    const velocity = deltaY / elapsed;

    tracking = false;
    dragging = false;
    startedOnHandle = false;

    if (!wasDragging) return;

    if (!cancelled && shouldDismissSheetSwipe(deltaY, velocity)) {
      sheetEl.style.transition = 'transform 0.18s ease-out';
      sheetEl.style.transform = 'translateY(100%)';
      if (backdropEl) {
        backdropEl.style.transition = 'opacity 0.18s ease-out';
        backdropEl.style.opacity = '0';
      }
      window.setTimeout(() => {
        onDismiss();
        resetInlineStyles(false);
      }, 170);
    } else {
      resetInlineStyles(true);
    }
  };

  const onTouchEnd = (): void => finishDrag(false);
  const onTouchCancel = (): void => finishDrag(true);

  sheetEl.addEventListener('touchstart', onTouchStart, { passive: true });
  sheetEl.addEventListener('touchmove', onTouchMove, { passive: false });
  sheetEl.addEventListener('touchend', onTouchEnd, { passive: true });
  sheetEl.addEventListener('touchcancel', onTouchCancel, { passive: true });

  return () => {
    sheetEl.removeEventListener('touchstart', onTouchStart);
    sheetEl.removeEventListener('touchmove', onTouchMove);
    sheetEl.removeEventListener('touchend', onTouchEnd);
    sheetEl.removeEventListener('touchcancel', onTouchCancel);
    resetInlineStyles(false);
  };
}
