import { escapeHtml, formatINR } from '../core/format.ts';

export interface DailySpendBar {
  day: number;
  label: string;
  region?: string;
  estimated: number;
  actual: number;
}

/**
 * Generates an accessible, zero-dependency inline SVG bar chart comparing Estimated vs. Actual
 * spend across all days of a trip.
 */
export function renderDailySpendChartSvg(
  bars: DailySpendBar[],
  options?: { activeDay?: number }
): string {
  if (!bars.length) return '';
  const width = Math.max(360, bars.length * 48);
  const height = 186;
  const padLeft = 44;
  const padRight = 14;
  const padTop = 18;
  const padBottom = 34;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const activeDay = options?.activeDay;

  const maxVal = Math.max(
    5000,
    ...bars.map((b) => Math.max(b.estimated, b.actual))
  );
  const step = maxVal > 30000 ? 10000 : 5000;
  const yMax = Math.ceil(maxVal / step) * step;

  const colW = plotW / bars.length;
  const barW = Math.min(18, Math.max(6, colW * 0.28));
  const gap = Math.min(4, Math.max(2, colW * 0.06));

  const gridLines: string[] = [];
  for (let i = 0; i <= 2; i++) {
    const val = (yMax / 2) * i;
    const y = padTop + plotH - (val / yMax) * plotH;
    const tickLabel = val >= 1000 ? `${Math.round(val / 1000)}k` : '0';
    gridLines.push(
      `<line x1="${padLeft}" y1="${y.toFixed(1)}" x2="${width - padRight}" y2="${y.toFixed(1)}" class="spend-chart-grid" />` +
      `<text x="${padLeft - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" class="spend-chart-axis">${tickLabel}</text>`
    );
  }

  const barEls = bars.map((b, idx) => {
    const cx = padLeft + colW * idx + colW / 2;
    const colLeft = padLeft + colW * idx + 2;
    const estH = Math.max(0, (b.estimated / yMax) * plotH);
    const actH = Math.max(0, (b.actual / yMax) * plotH);
    const estY = padTop + plotH - estH;
    const actY = padTop + plotH - actH;
    const overBudget = b.actual > b.estimated && b.actual > 0;
    const isActive = activeDay !== undefined && b.day === activeDay;
    const title = `Day ${b.day}: Est. ${formatINR(b.estimated)}, Actual ${formatINR(b.actual)}`;
    return (
      `<g>` +
        `<title>${escapeHtml(title)}</title>` +
        (isActive
          ? `<rect x="${colLeft.toFixed(1)}" y="${(padTop - 6).toFixed(1)}" width="${Math.max(8, colW - 4).toFixed(1)}" height="${(plotH + 26).toFixed(1)}" rx="6" class="spend-chart-active-col" />`
          : '') +
        `<rect x="${(cx - barW - gap / 2).toFixed(1)}" y="${estY.toFixed(1)}" width="${barW.toFixed(1)}" height="${estH.toFixed(1)}" rx="3" class="spend-chart-est" />` +
        `<rect x="${(cx + gap / 2).toFixed(1)}" y="${actY.toFixed(1)}" width="${barW.toFixed(1)}" height="${actH.toFixed(1)}" rx="3" class="spend-chart-act${overBudget ? ' is-over' : ''}" />` +
        `<text x="${cx.toFixed(1)}" y="${height - 12}" text-anchor="middle" class="spend-chart-label${isActive ? ' is-active' : ''}">${escapeHtml(b.label)}</text>` +
      `</g>`
    );
  });

  return (
    `<svg viewBox="0 0 ${width} ${height}" class="spend-chart-svg" role="img" aria-label="Estimated versus actual spend for Days 1 through ${bars.length}">` +
      gridLines.join('') +
      barEls.join('') +
    `</svg>`
  );
}
