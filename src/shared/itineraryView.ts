import { formatINR } from '../core/format.ts';
import { getCarryOverRangeLabel, parseTimeRange } from './stopSchedule.ts';
import type { TripDay, TripLeg, TripStop } from './tripModel.ts';

export const SLOT_ORDER = ['Morning', 'Afternoon', 'Evening', 'Night'] as const;

export interface SlotGroup {
  slot: string;
  items: Array<{ stop: TripStop; index: number }>;
}

export interface ChronologicalStopItem {
  stop: TripStop;
  index: number;
  startMin: number | null;
  endsNextDay: boolean;
}

export interface CarryOverStopItem {
  stop: TripStop;
  fromDay: number;
  label: string;
}

export interface ItineraryViewState {
  activeDay: number;
  showAllDays: boolean;
  activeFilter: string;
  query: string;
}

/**
 * Resolves which days and stop filters the itinerary should render.
 * Printing always covers the full plan, regardless of the day, search, or vibe filter on screen.
 */
export function resolveItineraryView(
  days: TripDay[],
  view: ItineraryViewState,
  isPrinting = false
): { days: TripDay[]; activeFilter: string; query: string; singleView: boolean } {
  if (isPrinting) return { days, activeFilter: 'all', query: '', singleView: false };
  const query = view.query.trim().toLowerCase();
  const showAll = view.showAllDays || Boolean(query);
  return {
    days: showAll ? days : days.filter((d) => d.day === view.activeDay),
    activeFilter: view.activeFilter,
    query,
    singleView: !showAll,
  };
}

/**
 * Sorts a day's stops purely chronologically by start time (12:00 AM -> 11:59 PM),
 * preserving original order for ties, and placing `Flexible` stops at the bottom.
 */
export function sortStopsChronologically(stops: TripStop[]): ChronologicalStopItem[] {
  return stops
    .map((stop, index) => {
      const parsed = parseTimeRange(stop.time || '');
      return {
        stop,
        index,
        startMin: parsed ? parsed.startMin : null,
        endsNextDay: Boolean(parsed?.endsNextDay),
      };
    })
    .sort((a, b) => {
      const aFlex = a.startMin === null;
      const bFlex = b.startMin === null;
      if (aFlex !== bFlex) return aFlex ? 1 : -1;
      if (a.startMin !== null && b.startMin !== null && a.startMin !== b.startMin) {
        return a.startMin - b.startMin;
      }
      return a.index - b.index;
    });
}

/**
 * Collects stops from the previous day (`dayNum - 1`) that carry past 12:00 AM
 * so Day N can display linked read-only carry-over cards at the top without duplicating data.
 */
export function getCarryOverStopsForDay(
  dayNum: number,
  getDayStops: (d: number) => TripStop[]
): CarryOverStopItem[] {
  if (dayNum <= 1) return [];
  const prevStops = getDayStops(dayNum - 1);
  const items: CarryOverStopItem[] = [];
  for (const stop of prevStops) {
    const label = getCarryOverRangeLabel(stop.time || '');
    if (label) {
      items.push({ stop, fromDay: dayNum - 1, label });
    }
  }
  return items;
}

/**
 * Groups a day's stops into canonical time-of-day sections (Morning, Afternoon,
 * Evening, Night) while preserving each stop's original index in the day array.
 */
export function groupStopsBySlot(stops: TripStop[]): SlotGroup[] {
  const buckets = new Map<string, Array<{ stop: TripStop; index: number }>>();
  for (let i = 0; i < stops.length; i++) {
    const stop = stops[i];
    const slot = SLOT_ORDER.includes(stop.slot as (typeof SLOT_ORDER)[number]) ? stop.slot : 'Afternoon';
    let list = buckets.get(slot);
    if (!list) {
      list = [];
      buckets.set(slot, list);
    }
    list.push({ stop, index: i });
  }
  const groups: SlotGroup[] = [];
  for (const slot of SLOT_ORDER) {
    const items = buckets.get(slot);
    if (items?.length) groups.push({ slot, items });
  }
  return groups;
}

/**
 * Detects when a day transitions to a new city/leg compared to the preceding day
 * and returns a short human-readable ribbon label (or null if unchanged).
 */
export function getLegTransitionLabel(
  prevDay: TripDay | null | undefined,
  currDay: TripDay,
  legs: TripLeg[]
): string | null {
  if (!prevDay) return null;
  const sameLeg = prevDay.legId && currDay.legId ? prevDay.legId === currDay.legId : true;
  const sameRegion =
    String(prevDay.region || '').trim().toLowerCase() === String(currDay.region || '').trim().toLowerCase();
  if (sameLeg && sameRegion) return null;

  const fromLeg = legs.find((l) => l.id === prevDay.legId)?.name || prevDay.region;
  const toLeg = legs.find((l) => l.id === currDay.legId)?.name || currDay.region;
  if (!toLeg) return null;
  if (fromLeg && fromLeg.trim().toLowerCase() !== toLeg.trim().toLowerCase()) {
    return `${fromLeg} → ${toLeg}`;
  }
  return `Moving to ${toLeg}`;
}

export interface StopCostDisplay {
  text: string;
  kind: 'actual' | 'est' | 'none';
}

/**
 * Formats stop cost to clearly distinguish logged actual spend (`₹480`) from
 * unlogged planned estimates (`~₹500`).
 */
export function formatStopCostDisplay(est: number, logged: number | null): StopCostDisplay {
  if (logged !== null && Number.isFinite(logged)) {
    return { text: formatINR(logged), kind: 'actual' };
  }
  if (Number.isFinite(est) && est > 0) {
    return { text: `~${formatINR(est)}`, kind: 'est' };
  }
  return { text: '', kind: 'none' };
}

export function computeDayCompletion(total: number, done: number): { pct: number; isComplete: boolean } {
  const safeTotal = Math.max(0, Math.round(total));
  const safeDone = Math.max(0, Math.min(safeTotal, Math.round(done)));
  if (safeTotal === 0) return { pct: 0, isComplete: false };
  return {
    pct: Math.round((safeDone / safeTotal) * 100),
    isComplete: safeDone >= safeTotal,
  };
}
