import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isSwipeIgnoreTag, shouldDismissSheetSwipe } from '../src/shared/sheetSwipe.ts';

describe('sheetSwipe helpers', () => {
  it('dismisses on sufficient drag distance or fast downward flick', () => {
    assert.equal(shouldDismissSheetSwipe(0, 0), false);
    assert.equal(shouldDismissSheetSwipe(60, 0.2), false);
    assert.equal(shouldDismissSheetSwipe(90, 0.1), true);
    assert.equal(shouldDismissSheetSwipe(130, 0.05), true);
    assert.equal(shouldDismissSheetSwipe(45, 0.6), true);
    assert.equal(shouldDismissSheetSwipe(25, 0.9), false);
  });

  it('ignores form field touches unless dragged from the sheet handle', () => {
    assert.equal(isSwipeIgnoreTag('input', false), true);
    assert.equal(isSwipeIgnoreTag('TEXTAREA', false), true);
    assert.equal(isSwipeIgnoreTag('select', false), true);
    assert.equal(isSwipeIgnoreTag('div', false), false);
    assert.equal(isSwipeIgnoreTag('button', false), false);
    assert.equal(isSwipeIgnoreTag('input', true), false);
  });
});
