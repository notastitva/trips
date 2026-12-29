import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { renderDailySpendChartSvg } from '../src/shared/spendChart.ts';
import { buildBookingIconSvg } from '../src/ui/domUtils.ts';

describe('Phase 3 spendChart & booking SVG icon helpers', () => {
  it('returns empty string when no spend bars exist', () => {
    assert.equal(renderDailySpendChartSvg([]), '');
  });

  it('highlights the active itinerary day column and label when activeDay is passed', () => {
    const svg = renderDailySpendChartSvg(
      [
        { day: 1, label: 'D1', estimated: 2000, actual: 1800 },
        { day: 2, label: 'D2', estimated: 3000, actual: 3400 },
      ],
      { activeDay: 2 }
    );
    assert.match(svg, /class="spend-chart-active-col"/);
    assert.match(svg, /class="spend-chart-label is-active">D2<\/text>/);
    assert.match(svg, /class="spend-chart-act is-over"/);
    assert.match(svg, /viewBox="0 0 360 186"/);
  });

  it('omits active column highlight when activeDay is not provided', () => {
    const svg = renderDailySpendChartSvg([{ day: 1, label: 'D1', estimated: 1000, actual: 500 }]);
    assert.equal(svg.includes('spend-chart-active-col'), false);
  });

  it('returns safe inline SVG icons for all booking types', () => {
    for (const type of ['flight', 'train', 'bus', 'ferry', 'cab', 'stay', 'permit', 'activity', 'other']) {
      const svg = buildBookingIconSvg(type);
      assert.match(svg, /^<svg /);
      assert.match(svg, /aria-hidden="true"/);
      assert.equal(svg.includes('<script'), false);
    }
  });
});
