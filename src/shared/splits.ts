import type {
  ExpenseEntry,
  ExpensePayer,
  SettlementEntry,
  SplitMode,
  Traveler,
} from './tripModel.ts';
import { formatINR } from '../core/format.ts';

export interface ResolvedShare {
  travelerId: string;
  amount: number;
}

export interface TravelerBalance {
  travelerId: string;
  name: string;
  color: string;
  isGuest: boolean;
  isFormer?: boolean;
  totalPaid: number;
  totalShare: number;
  settledOut: number;
  settledIn: number;
  netBalance: number; // +ve = owed money, -ve = owes money
}

export interface SuggestedSettlement {
  fromTravelerId: string;
  fromName: string;
  toTravelerId: string;
  toName: string;
  amount: number;
}

export interface SplitValidationResult {
  valid: boolean;
  payerSum: number;
  shareSum: number;
  error?: string;
}

/**
 * Splits `total` evenly across `count` buckets using largest-remainder integer math
 * so the returned array ALWAYS sums strictly to `total`.
 */
export function distributeInteger(total: number, weights: number[]): number[] {
  const safeTotal = Math.max(0, Math.round(Number(total) || 0));
  if (!weights.length) return [];
  const safeWeights = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
  const weightSum = safeWeights.reduce((acc, w) => acc + w, 0);
  if (weightSum <= 0) {
    return weights.map(() => 0);
  }

  const raw = safeWeights.map((w) => (safeTotal * w) / weightSum);
  const floored = raw.map((r) => Math.floor(r));
  let remainder = safeTotal - floored.reduce((acc, v) => acc + v, 0);

  const order = raw
    .map((r, i) => ({ i, frac: r - floored[i] }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);

  for (let k = 0; k < order.length && remainder > 0; k++) {
    floored[order[k].i] += 1;
    remainder -= 1;
  }

  return floored;
}

export function resolveExpensePayers(expense: ExpenseEntry, travelers: Traveler[]): ExpensePayer[] {
  const validIds = new Set(travelers.map((t) => t.id));
  const total = Math.max(0, Math.round(Number(expense.amount) || 0));
  const cleaned = (expense.payers || [])
    .filter((p) => validIds.has(p.travelerId) && Number.isFinite(p.amount) && p.amount > 0)
    .map((p) => ({ travelerId: p.travelerId, amount: Math.round(p.amount) }));

  if (!cleaned.length) {
    if (!travelers.length || total <= 0) return [];
    const fallback = travelers.find((t) => !t.isFormer) || travelers[0];
    return [{ travelerId: fallback.id, amount: total }];
  }

  // If single payer is listed with amount 0 or mismatched total, normalize cleanly
  if (cleaned.length === 1 && total > 0 && cleaned[0].amount !== total) {
    return [{ travelerId: cleaned[0].travelerId, amount: total }];
  }

  return cleaned;
}

export function resolveExpenseShares(expense: ExpenseEntry, travelers: Traveler[]): ResolvedShare[] {
  const total = Math.max(0, Math.round(Number(expense.amount) || 0));
  if (!travelers.length || total <= 0) return [];

  const validIds = new Set(travelers.map((t) => t.id));
  const mode: SplitMode = expense.splitMode || 'equal';
  const rawParticipants = (expense.participants || []).filter((p) => validIds.has(p.travelerId));
  const activeTravelers = travelers.filter((t) => !t.isFormer);
  const defaultPool = activeTravelers.length ? activeTravelers : travelers;

  if (mode === 'equal') {
    if (rawParticipants.length) {
      const targetIds = Array.from(new Set(rawParticipants.map((p) => p.travelerId)));
      const alloc = distributeInteger(total, targetIds.map(() => 1));
      return targetIds.map((travelerId, i) => ({ travelerId, amount: alloc[i] }));
    }
    const alloc = distributeInteger(total, defaultPool.map(() => 1));
    return defaultPool.map((t, i) => ({ travelerId: t.id, amount: alloc[i] }));
  }

  if (mode === 'selected') {
    const targetIds = rawParticipants.length
      ? Array.from(new Set(rawParticipants.map((p) => p.travelerId)))
      : defaultPool.map((t) => t.id);
    const alloc = distributeInteger(total, targetIds.map(() => 1));
    return targetIds.map((travelerId, i) => ({ travelerId, amount: alloc[i] }));
  }

  if (mode === 'exact') {
    const merged = new Map<string, number>();
    for (const p of rawParticipants) {
      const amt = Math.max(0, Math.round(Number(p.amount) || 0));
      if (amt > 0) {
        merged.set(p.travelerId, (merged.get(p.travelerId) || 0) + amt);
      }
    }
    if (!merged.size) {
      const alloc = distributeInteger(total, defaultPool.map(() => 1));
      return defaultPool.map((t, i) => ({ travelerId: t.id, amount: alloc[i] }));
    }
    return Array.from(merged.entries()).map(([travelerId, amount]) => ({ travelerId, amount }));
  }

  // mode === 'shares'
  const positive = rawParticipants.filter((p) => Number.isFinite(p.shares) && Number(p.shares) > 0);
  if (!positive.length) {
    const alloc = distributeInteger(total, defaultPool.map(() => 1));
    return defaultPool.map((t, i) => ({ travelerId: t.id, amount: alloc[i] }));
  }
  const alloc = distributeInteger(total, positive.map((p) => Number(p.shares)));
  return positive
    .map((p, i) => ({ travelerId: p.travelerId, amount: alloc[i] }))
    .filter((s) => s.amount > 0);
}

export function validateExpenseSplit(expense: ExpenseEntry, travelers: Traveler[]): SplitValidationResult {
  const total = Math.max(0, Math.round(Number(expense.amount) || 0));
  const payers = resolveExpensePayers(expense, travelers);
  const shares = resolveExpenseShares(expense, travelers);
  const payerSum = payers.reduce((acc, p) => acc + p.amount, 0);
  const shareSum = shares.reduce((acc, s) => acc + s.amount, 0);

  if (total > 0 && payerSum !== total) {
    return {
      valid: false,
      payerSum,
      shareSum,
      error: `Payers total (${formatINR(payerSum)}) must equal expense amount (${formatINR(total)}).`,
    };
  }
  if (total > 0 && expense.splitMode === 'exact' && shareSum !== total) {
    return {
      valid: false,
      payerSum,
      shareSum,
      error: `Split shares (${formatINR(shareSum)}) must equal expense amount (${formatINR(total)}).`,
    };
  }
  if (total > 0 && expense.splitMode === 'selected' && !shares.length) {
    return {
      valid: false,
      payerSum,
      shareSum,
      error: 'Select at least one person to split this expense with.',
    };
  }
  return { valid: true, payerSum, shareSum };
}

export function computeTravelerBalances(
  expenses: ExpenseEntry[],
  settlements: SettlementEntry[],
  travelers: Traveler[]
): TravelerBalance[] {
  const map = new Map<string, TravelerBalance>();
  for (const t of travelers) {
    map.set(t.id, {
      travelerId: t.id,
      name: t.name,
      color: t.color,
      isGuest: t.isGuest,
      ...(t.isFormer ? { isFormer: true } : {}),
      totalPaid: 0,
      totalShare: 0,
      settledOut: 0,
      settledIn: 0,
      netBalance: 0,
    });
  }

  for (const exp of expenses) {
    if (!exp || exp.amount <= 0) continue;
    for (const payer of resolveExpensePayers(exp, travelers)) {
      const b = map.get(payer.travelerId);
      if (b) b.totalPaid += payer.amount;
    }
    for (const share of resolveExpenseShares(exp, travelers)) {
      const b = map.get(share.travelerId);
      if (b) b.totalShare += share.amount;
    }
  }

  for (const st of settlements) {
    if (!st || st.amount <= 0) continue;
    const fromB = map.get(st.fromTravelerId);
    const toB = map.get(st.toTravelerId);
    if (fromB && toB && fromB !== toB) {
      fromB.settledOut += Math.round(st.amount);
      toB.settledIn += Math.round(st.amount);
    }
  }

  const out: TravelerBalance[] = [];
  for (const b of map.values()) {
    // Paying expenses and sending settlements increases balance; consuming shares and receiving settlements decreases balance.
    b.netBalance = b.totalPaid + b.settledOut - b.totalShare - b.settledIn;
    out.push(b);
  }
  return out;
}

/**
 * Greedy min-cash-flow debt simplification returning the minimal transfer set.
 */
export function computeSimplifiedSettlements(balances: TravelerBalance[]): SuggestedSettlement[] {
  const creditors = balances
    .filter((b) => b.netBalance > 0)
    .map((b) => ({ id: b.travelerId, name: b.name, amt: b.netBalance }))
    .sort((a, b) => b.amt - a.amt || a.name.localeCompare(b.name));

  const debtors = balances
    .filter((b) => b.netBalance < 0)
    .map((b) => ({ id: b.travelerId, name: b.name, amt: -b.netBalance }))
    .sort((a, b) => b.amt - a.amt || a.name.localeCompare(b.name));

  const transfers: SuggestedSettlement[] = [];
  let ci = 0;
  let di = 0;

  while (ci < creditors.length && di < debtors.length) {
    const c = creditors[ci];
    const d = debtors[di];
    const transfer = Math.min(c.amt, d.amt);
    if (transfer > 0) {
      transfers.push({
        fromTravelerId: d.id,
        fromName: d.name,
        toTravelerId: c.id,
        toName: c.name,
        amount: transfer,
      });
    }
    c.amt -= transfer;
    d.amt -= transfer;
    if (c.amt === 0) ci += 1;
    if (d.amt === 0) di += 1;
  }

  return transfers;
}

export function describeExpenseSplit(expense: ExpenseEntry, travelers: Traveler[]): string {
  const byId = new Map(travelers.map((t) => [t.id, t.name]));
  const payers = resolveExpensePayers(expense, travelers);
  const payerText =
    payers.length === 1
      ? byId.get(payers[0].travelerId) || 'Someone'
      : payers.map((p) => `${byId.get(p.travelerId) || '?'} ${formatINR(p.amount)}`).join(' + ');

  if (expense.splitMode === 'equal') {
    return `${payerText} paid · Split equally`;
  }
  const shares = resolveExpenseShares(expense, travelers);
  if (expense.splitMode === 'selected') {
    const names = shares.map((s) => byId.get(s.travelerId) || '?');
    const payerIds = new Set(payers.map((p) => p.travelerId));
    const excludesPayer = shares.every((s) => !payerIds.has(s.travelerId));
    return excludesPayer
      ? `${payerText} paid for ${names.join(', ')}`
      : `${payerText} paid · Split: ${names.join(', ')}`;
  }
  if (expense.splitMode === 'exact') {
    return `${payerText} paid · Unequal amounts`;
  }
  return `${payerText} paid · Custom shares`;
}

export function formatBalancesShareText(
  tripTitle: string,
  balances: TravelerBalance[],
  settlements: SuggestedSettlement[],
  totalSpend: number
): string {
  const lines: string[] = [
    `${tripTitle} — Expense Split Summary`,
    `Total Logged Spend: ${formatINR(totalSpend)}`,
    '',
    'Per Person:',
  ];

  for (const b of balances) {
    const status =
      b.netBalance > 0
        ? `gets back ${formatINR(b.netBalance)}`
        : b.netBalance < 0
          ? `owes ${formatINR(-b.netBalance)}`
          : 'settled up';
    const nameLabel = b.isFormer ? `${b.name} (Former)` : b.name;
    lines.push(`• ${nameLabel}: Paid ${formatINR(b.totalPaid)} · Share ${formatINR(b.totalShare)} (${status})`);
  }

  lines.push('');
  if (settlements.length) {
    lines.push('Suggested Settlements:');
    for (const st of settlements) {
      lines.push(`→ ${st.fromName} pays ${st.toName} ${formatINR(st.amount)}`);
    }
  } else {
    lines.push('Everyone is settled up!');
  }

  return lines.join('\n');
}

const UPI_ID_RE = /^[a-zA-Z0-9._-]{2,64}@[a-zA-Z][a-zA-Z0-9.-]{1,32}$/;

export function isValidUpiId(raw: string): boolean {
  return UPI_ID_RE.test(String(raw || '').trim());
}

export function buildUpiPayUrl(params: {
  upiId: string;
  payeeName: string;
  amount: number;
  note?: string;
}): string | null {
  const pa = String(params.upiId || '').trim().toLowerCase();
  if (!isValidUpiId(pa)) return null;
  const amount = Math.round(Number(params.amount) * 100) / 100;
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const pn = String(params.payeeName || 'Trip Member').trim().slice(0, 60) || 'Trip Member';
  const tn = String(params.note || 'Trip settlement').trim().slice(0, 80) || 'Trip settlement';
  const qs = new URLSearchParams({
    pa,
    pn,
    am: amount.toFixed(amount % 1 === 0 ? 0 : 2),
    cu: 'INR',
    tn,
  });
  return `upi://pay?${qs.toString()}`;
}

export interface QuickExpenseParsed {
  title: string;
  amount: number;
  paymentMode: string;
  paidByTravelerId?: string;
  splitMode: SplitMode;
  participantIds: string[];
  category: string;
}

/**
 * Fast offline parser for quick natural-language expense notes like:
 *   "Dinner 3400 UPI paid by Priya"
 *   "Cab 850 cash paid by Rohan for Priya"
 *   "Tickets 6000 prepaid paid by me for Aman and Neha"
 */
export function parseQuickExpenseOffline(
  rawNote: string,
  travelers: Traveler[],
  defaultPayerId: string,
  paymentModeIds: string[]
): QuickExpenseParsed {
  const text = String(rawNote || '').trim();
  const lower = text.toLowerCase();

  // Amount: pick first realistic currency number (skip single-digit times/counts if larger exists)
  const numMatches = Array.from(text.replace(/,/g, '').matchAll(/(?:rs\.?|inr|₹)?\s*(\d+(?:\.\d{1,2})?)/gi))
    .map((m) => Math.round(Number(m[1])))
    .filter((n) => Number.isFinite(n) && n > 0);
  const amount = numMatches.length ? Math.max(...numMatches) : 0;

  // Payment mode
  let paymentMode = paymentModeIds.includes('upi_card') ? 'upi_card' : paymentModeIds[0] || 'upi_card';
  if (/\b(prepaid|online|booked|flight|hotel|train|booking)\b/i.test(lower) && paymentModeIds.includes('prepaid')) {
    paymentMode = 'prepaid';
  } else if (/\b(cash|atm|notes)\b/i.test(lower) && paymentModeIds.includes('cash')) {
    paymentMode = 'cash';
  } else if (/\b(upi|gpay|phonepe|paytm|card|credit|debit)\b/i.test(lower) && paymentModeIds.includes('upi_card')) {
    paymentMode = 'upi_card';
  }

  // Category
  let category = 'extras';
  if (/\b(flight|train|bus|ferry|boat|cab|uber|ola|auto|taxi|metro|petrol|fuel|scooter|bike)\b/i.test(lower)) {
    category = 'flights';
  } else if (/\b(hotel|stay|villa|resort|hostel|airbnb|room|check-?in)\b/i.test(lower)) {
    category = 'stays';
  } else if (/\b(dinner|lunch|breakfast|brunch|cafe|coffee|food|drinks|bar|pub|beer|cocktail|snacks|meal|pizza|thali)\b/i.test(lower)) {
    category = 'dining';
  } else if (/\b(ticket|entry|scuba|dive|kayak|safari|museum|tour|fort|club|casino|show|activity|ride)\b/i.test(lower)) {
    category = 'activities';
  }

  const activeTravelers = travelers.filter((t) => !t.isFormer);
  const eligible = activeTravelers.length ? activeTravelers : travelers;
  const fallbackPayerId =
    eligible.some((t) => t.id === defaultPayerId) ? defaultPayerId : eligible[0]?.id;

  // Detect "paid by <name>"
  let paidByTravelerId = fallbackPayerId;
  const paidByMatch = lower.match(/\bpaid\s+by\s+([a-z0-9\s]+?)(?:\s+for\b|\s+split\b|\s+via\b|$)/i);
  if (paidByMatch) {
    const target = paidByMatch[1].trim();
    if (target === 'me' || target === 'myself') {
      paidByTravelerId = fallbackPayerId;
    } else {
      const found = eligible.find((t) => t.name.toLowerCase() === target || t.name.toLowerCase().startsWith(target));
      if (found) paidByTravelerId = found.id;
    }
  }

  // Detect "for <name1, name2>" (lets user effortlessly log "paid by me for Rohan" without involving self!)
  let splitMode: SplitMode = 'equal';
  let participantIds = eligible.map((t) => t.id);
  const forMatch = lower.match(/\b(?:for|split\s+(?:with|between))\s+([a-z0-9,&\s]+?)(?:\s+paid\b|\s+via\b|$)/i);
  if (forMatch) {
    const targetPhrase = forMatch[1].trim();
    if (/\b(all|everyone|everybody)\b/i.test(targetPhrase)) {
      splitMode = 'equal';
      participantIds = eligible.map((t) => t.id);
    } else {
      const tokens = targetPhrase
        .split(/(?:,|\band\b|&)+/i)
        .map((s) => s.trim())
        .filter(Boolean);
      const matched: string[] = [];
      for (const tok of tokens) {
        if (tok === 'me' || tok === 'myself') {
          if (fallbackPayerId && !matched.includes(fallbackPayerId)) matched.push(fallbackPayerId);
          continue;
        }
        const found = eligible.find(
          (t) => t.name.toLowerCase() === tok || t.name.toLowerCase().startsWith(tok)
        );
        if (found && !matched.includes(found.id)) matched.push(found.id);
      }
      if (matched.length) {
        splitMode = matched.length === eligible.length ? 'equal' : 'selected';
        participantIds = matched;
      }
    }
  }

  // Clean title by stripping amount, payment keywords, and payer/split clauses
  let title = text
    .replace(/\bpaid\s+by\s+[a-z0-9\s]+?(?=\s+for\b|\s+split\b|\s+via\b|$)/gi, '')
    .replace(/\b(?:for|split\s+(?:with|between))\s+[a-z0-9,&\s]+?(?=\s+paid\b|\s+via\b|$)/gi, '')
    .replace(/(?:rs\.?|inr|₹)?\s*[\d,]+(?:\.\d{1,2})?/gi, '')
    .replace(/\b(upi|gpay|phonepe|paytm|card|cash|prepaid|online|via)\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\-–,:;\s]+|[\-–,:;\s]+$/g, '')
    .trim()
    .slice(0, 80);

  if (!title) title = category === 'dining' ? 'Food & Dining' : category === 'flights' ? 'Transport' : 'Trip Expense';

  return {
    title,
    amount,
    paymentMode,
    paidByTravelerId,
    splitMode,
    participantIds,
    category,
  };
}

export interface PersonalExpenseImpact {
  status: 'lent' | 'borrowed' | 'even' | 'not_involved';
  netAmount: number; // absolute ₹ magnitude (0 for even/not_involved)
  payerSummary: string;
  viewerPaid: number;
  viewerShare: number;
}

export interface ExpenseDayGroup {
  day: number;
  label: string;
  total: number;
  items: ExpenseEntry[];
}

/**
 * Computes how a single expense affects the viewer (`viewerTravelerId`) for Splitwise-style rows:
 *   - lent: viewer paid more than their share
 *   - borrowed: viewer's share exceeds what they paid
 *   - even: involved, net 0
 *   - not_involved: neither paid nor included in the split
 */
export function computePersonalExpenseImpact(
  expense: ExpenseEntry,
  travelers: Traveler[],
  viewerTravelerId: string
): PersonalExpenseImpact {
  const payers = resolveExpensePayers(expense, travelers);
  const shares = resolveExpenseShares(expense, travelers);
  const nameOf = (id: string) => {
    if (id === viewerTravelerId) return 'you';
    return travelers.find((t) => t.id === id)?.name || 'Traveler';
  };

  let payerSummary = 'Logged';
  if (payers.length === 1) {
    payerSummary = `${payers[0].travelerId === viewerTravelerId ? 'You' : nameOf(payers[0].travelerId)} paid`;
  } else if (payers.length > 1) {
    payerSummary = `${payers.length} people paid`;
  }

  const viewerPaid = payers
    .filter((p) => p.travelerId === viewerTravelerId)
    .reduce((sum, p) => sum + p.amount, 0);
  const viewerShare = shares
    .filter((s) => s.travelerId === viewerTravelerId)
    .reduce((sum, s) => sum + s.amount, 0);

  if (viewerPaid === 0 && viewerShare === 0) {
    return { status: 'not_involved', netAmount: 0, payerSummary, viewerPaid, viewerShare };
  }

  const net = viewerPaid - viewerShare;
  if (net > 0) {
    return { status: 'lent', netAmount: net, payerSummary, viewerPaid, viewerShare };
  }
  if (net < 0) {
    return { status: 'borrowed', netAmount: -net, payerSummary, viewerPaid, viewerShare };
  }
  return { status: 'even', netAmount: 0, payerSummary, viewerPaid, viewerShare };
}

/**
 * Groups expenses newest-day-first with readable day headers and per-day subtotals.
 */
export function groupExpensesByDay(
  expenses: ExpenseEntry[],
  days: Array<{ day: number; shortDate?: string; region?: string }>
): ExpenseDayGroup[] {
  const sorted = expenses.slice().sort((a, b) => b.day - a.day || b.updatedAt - a.updatedAt);
  const map = new Map<number, ExpenseDayGroup>();
  const dayMeta = new Map(days.map((d) => [d.day, d]));

  for (const exp of sorted) {
    const dNum = Number.isFinite(exp.day) ? exp.day : 0;
    let group = map.get(dNum);
    if (!group) {
      const meta = dayMeta.get(dNum);
      let label = 'Pre-Trip';
      if (dNum > 0) {
        const parts = [`Day ${dNum}`];
        if (meta?.shortDate) parts.push(meta.shortDate);
        if (meta?.region) parts.push(meta.region);
        label = parts.join(' · ');
      }
      group = { day: dNum, label, total: 0, items: [] };
      map.set(dNum, group);
    }
    group.items.push(exp);
    group.total += exp.amount || 0;
  }

  return Array.from(map.values()).sort((a, b) => b.day - a.day);
}

