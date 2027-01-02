import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildUpiPayUrl,
  computePersonalExpenseImpact,
  computeSimplifiedSettlements,
  computeTravelerBalances,
  describeExpenseSplit,
  distributeInteger,
  formatBalancesShareText,
  groupExpensesByDay,
  isValidUpiId,
  parseQuickExpenseOffline,
  resolveExpenseShares,
  validateExpenseSplit,
} from '../src/shared/splits.ts';
import type { ExpenseEntry, SettlementEntry, Traveler } from '../src/shared/tripModel.ts';

const GROUP: Traveler[] = [
  { id: 't1', name: 'Aman', color: '#0d9488', isGuest: false },
  { id: 't2', name: 'Priya', color: '#d97706', isGuest: false },
  { id: 't3', name: 'Rohan', color: '#0284c7', isGuest: true },
];

describe('splits engine (Who Paid What)', () => {
  it('distributes odd rupees cleanly so shares ALWAYS sum to exact total', () => {
    const shares = distributeInteger(1000, [1, 1, 1]);
    assert.deepEqual(shares, [334, 333, 333]);
    assert.equal(shares.reduce((a, b) => a + b, 0), 1000);
  });

  it('supports paying for others without involving yourself (selected subset)', () => {
    const exp: ExpenseEntry = {
      id: 'e1',
      title: 'Concert tickets',
      day: 2,
      category: 'activities',
      paymentMode: 'upi_card',
      amount: 3000,
      payers: [{ travelerId: 't1', amount: 3000 }],
      splitMode: 'selected',
      participants: [{ travelerId: 't2' }, { travelerId: 't3' }],
      createdAt: 1,
      updatedAt: 1,
    };

    const resolved = resolveExpenseShares(exp, GROUP);
    assert.deepEqual(resolved, [
      { travelerId: 't2', amount: 1500 },
      { travelerId: 't3', amount: 1500 },
    ]);
    assert.match(describeExpenseSplit(exp, GROUP), /Aman paid for Priya, Rohan/);

    const balances = computeTravelerBalances([exp], [], GROUP);
    assert.equal(balances.find((b) => b.travelerId === 't1')?.netBalance, 3000);
    assert.equal(balances.find((b) => b.travelerId === 't2')?.netBalance, -1500);
    assert.equal(balances.find((b) => b.travelerId === 't3')?.netBalance, -1500);
  });

  it('supports unequal exact amounts, share ratios, and multi-payer validation', () => {
    const exactExp: ExpenseEntry = {
      id: 'e2',
      title: 'Dinner',
      day: 1,
      category: 'dining',
      paymentMode: 'upi_card',
      amount: 2500,
      payers: [
        { travelerId: 't1', amount: 1500 },
        { travelerId: 't2', amount: 1000 },
      ],
      splitMode: 'exact',
      participants: [
        { travelerId: 't1', amount: 500 },
        { travelerId: 't2', amount: 1000 },
        { travelerId: 't3', amount: 1000 },
      ],
      createdAt: 1,
      updatedAt: 1,
    };

    assert.equal(validateExpenseSplit(exactExp, GROUP).valid, true);
    const badExact = { ...exactExp, participants: [{ travelerId: 't1', amount: 500 }] };
    assert.equal(validateExpenseSplit(badExact, GROUP).valid, false);

    const shareExp: ExpenseEntry = {
      ...exactExp,
      id: 'e3',
      amount: 4000,
      payers: [{ travelerId: 't1', amount: 4000 }],
      splitMode: 'shares',
      participants: [
        { travelerId: 't1', shares: 2 },
        { travelerId: 't2', shares: 1 },
        { travelerId: 't3', shares: 1 },
      ],
    };
    assert.deepEqual(resolveExpenseShares(shareExp, GROUP), [
      { travelerId: 't1', amount: 2000 },
      { travelerId: 't2', amount: 1000 },
      { travelerId: 't3', amount: 1000 },
    ]);
  });

  it('simplifies settlements cleanly and zeros out after recording paybacks', () => {
    const expenses: ExpenseEntry[] = [
      {
        id: 'e1',
        title: 'Hotel',
        day: 0,
        category: 'stays',
        paymentMode: 'prepaid',
        amount: 9000,
        payers: [{ travelerId: 't1', amount: 9000 }],
        splitMode: 'equal',
        participants: [],
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'e2',
        title: 'Food',
        day: 1,
        category: 'dining',
        paymentMode: 'upi_card',
        amount: 3000,
        payers: [{ travelerId: 't2', amount: 3000 }],
        splitMode: 'equal',
        participants: [],
        createdAt: 2,
        updatedAt: 2,
      },
    ];

    const balances = computeTravelerBalances(expenses, [], GROUP);
    const transfers = computeSimplifiedSettlements(balances);
    assert.equal(transfers.length, 2);
    assert.deepEqual(transfers, [
      { fromTravelerId: 't3', fromName: 'Rohan', toTravelerId: 't1', toName: 'Aman', amount: 4000 },
      { fromTravelerId: 't2', fromName: 'Priya', toTravelerId: 't1', toName: 'Aman', amount: 1000 },
    ]);

    const summary = formatBalancesShareText('Weekend Trip', balances, transfers, 12000);
    assert.ok(summary.includes('Rohan pays Aman ₹4,000'));

    const settled: SettlementEntry[] = transfers.map((tr, i) => ({
      id: `s_${i}`,
      fromTravelerId: tr.fromTravelerId,
      toTravelerId: tr.toTravelerId,
      amount: tr.amount,
      settledAt: 10,
    }));
    const afterBalances = computeTravelerBalances(expenses, settled, GROUP);
    assert.ok(afterBalances.every((b) => b.netBalance === 0));
    assert.equal(computeSimplifiedSettlements(afterBalances).length, 0);
  });

  it('parses quick offline expense notes including payer & exclude-self', () => {
    const parsed = parseQuickExpenseOffline(
      'Cab 900 cash paid by Aman for Priya and Rohan',
      GROUP,
      't1',
      ['prepaid', 'upi_card', 'cash']
    );
    assert.equal(parsed.amount, 900);
    assert.equal(parsed.paymentMode, 'cash');
    assert.equal(parsed.paidByTravelerId, 't1');
    assert.equal(parsed.splitMode, 'selected');
    assert.deepEqual(parsed.participantIds, ['t2', 't3']);
    assert.equal(parsed.category, 'flights');
  });

  it('preserves historical equal-split math for Former travelers while excluding them from new default splits', () => {
    const groupWithFormer: Traveler[] = [
      { id: 't1', name: 'Aman', color: '#0d9488', isGuest: false },
      { id: 't2', name: 'Priya', color: '#d97706', isGuest: false },
      { id: 't3', name: 'Rohan', color: '#0284c7', isGuest: false, isFormer: true },
    ];
    const historical: ExpenseEntry = {
      id: 'ex_old',
      title: 'Hotel',
      day: 1,
      category: 'stays',
      paymentMode: 'upi_card',
      amount: 3000,
      payers: [{ travelerId: 't1', amount: 3000 }],
      splitMode: 'equal',
      participants: [{ travelerId: 't1' }, { travelerId: 't2' }, { travelerId: 't3' }],
      createdAt: 1,
      updatedAt: 1,
    };
    const newExp: ExpenseEntry = {
      id: 'ex_new',
      title: 'Taxi',
      day: 2,
      category: 'local',
      paymentMode: 'upi_card',
      amount: 1000,
      payers: [{ travelerId: 't1', amount: 1000 }],
      splitMode: 'equal',
      participants: [],
      createdAt: 2,
      updatedAt: 2,
    };
    const balances = computeTravelerBalances([historical, newExp], [], groupWithFormer);
    assert.equal(balances.find((b) => b.travelerId === 't3')?.totalShare, 1000);
    assert.equal(balances.find((b) => b.travelerId === 't3')?.isFormer, true);
    assert.equal(balances.find((b) => b.travelerId === 't2')?.totalShare, 1500);
    const summary = formatBalancesShareText('Goa', balances, [], 4000);
    assert.ok(summary.includes('Rohan (Former)'));
  });

  it('computes Splitwise-style personal expense impact (lent, borrowed, even, not_involved)', () => {
    const dinner: ExpenseEntry = {
      id: 'ex_din',
      title: 'Dinner',
      day: 1,
      category: 'dining',
      paymentMode: 'upi_card',
      amount: 3000,
      payers: [{ travelerId: 't1', amount: 3000 }],
      splitMode: 'equal',
      participants: [{ travelerId: 't1' }, { travelerId: 't2' }, { travelerId: 't3' }],
      createdAt: 1,
      updatedAt: 1,
    };
    assert.deepEqual(computePersonalExpenseImpact(dinner, GROUP, 't1'), {
      status: 'lent',
      netAmount: 2000,
      payerSummary: 'You paid',
      viewerPaid: 3000,
      viewerShare: 1000,
    });
    assert.deepEqual(computePersonalExpenseImpact(dinner, GROUP, 't2'), {
      status: 'borrowed',
      netAmount: 1000,
      payerSummary: 'Aman paid',
      viewerPaid: 0,
      viewerShare: 1000,
    });

    const excluded: ExpenseEntry = {
      ...dinner,
      id: 'ex_excl',
      splitMode: 'selected',
      participants: [{ travelerId: 't2' }, { travelerId: 't3' }],
      payers: [{ travelerId: 't2', amount: 3000 }],
    };
    assert.deepEqual(computePersonalExpenseImpact(excluded, GROUP, 't1'), {
      status: 'not_involved',
      netAmount: 0,
      payerSummary: 'Priya paid',
      viewerPaid: 0,
      viewerShare: 0,
    });

    const solo: ExpenseEntry = {
      ...dinner,
      id: 'ex_solo',
      amount: 500,
      payers: [{ travelerId: 't1', amount: 500 }],
      splitMode: 'selected',
      participants: [{ travelerId: 't1' }],
    };
    assert.equal(computePersonalExpenseImpact(solo, GROUP, 't1').status, 'even');
  });

  it('groups expenses newest day first with readable headers and day subtotals', () => {
    const items: ExpenseEntry[] = [
      {
        id: 'e1',
        title: 'Flight',
        day: 0,
        category: 'flights',
        paymentMode: 'prepaid',
        amount: 5000,
        payers: [{ travelerId: 't1', amount: 5000 }],
        splitMode: 'equal',
        participants: [],
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'e2',
        title: 'Lunch',
        day: 2,
        category: 'dining',
        paymentMode: 'upi_card',
        amount: 900,
        payers: [{ travelerId: 't1', amount: 900 }],
        splitMode: 'equal',
        participants: [],
        createdAt: 2,
        updatedAt: 2,
      },
      {
        id: 'e3',
        title: 'Cab',
        day: 2,
        category: 'local',
        paymentMode: 'cash',
        amount: 400,
        payers: [{ travelerId: 't2', amount: 400 }],
        splitMode: 'equal',
        participants: [],
        createdAt: 3,
        updatedAt: 5,
      },
    ];
    const groups = groupExpensesByDay(items, [{ day: 2, shortDate: '28 Dec', region: 'Jaipur' }]);
    assert.equal(groups.length, 2);
    assert.equal(groups[0].day, 2);
    assert.equal(groups[0].label, 'Day 2 · 28 Dec · Jaipur');
    assert.equal(groups[0].total, 1300);
    assert.equal(groups[0].items[0].id, 'e3');
    assert.equal(groups[1].day, 0);
    assert.equal(groups[1].label, 'Pre-Trip');
    assert.equal(groups[1].total, 5000);
  });

  it('excludes Former members from new quick-add parsing and empty-participant split fallbacks', () => {
    const groupWithFormer: Traveler[] = [
      { id: 't1', name: 'Aman', color: '#0d9488', isGuest: false },
      { id: 't2', name: 'Priya', color: '#d97706', isGuest: false },
      { id: 't3', name: 'Manish', color: '#0284c7', isGuest: false, isFormer: true },
    ];
    const parsed = parseQuickExpenseOffline(
      'Dinner 1000 paid by Manish for Manish and Priya',
      groupWithFormer,
      't1',
      ['prepaid', 'upi_card', 'cash']
    );
    assert.equal(parsed.paidByTravelerId, 't1');
    assert.deepEqual(parsed.participantIds, ['t2']);

    const parsedDefault = parseQuickExpenseOffline(
      'Coffee 400',
      groupWithFormer,
      't1',
      ['prepaid', 'upi_card', 'cash']
    );
    assert.deepEqual(parsedDefault.participantIds, ['t1', 't2']);

    for (const splitMode of ['equal', 'selected', 'exact', 'shares'] as const) {
      const shares = resolveExpenseShares(
        {
          id: `e_${splitMode}`,
          title: 'Test',
          day: 1,
          category: 'dining',
          paymentMode: 'upi_card',
          amount: 1000,
          payers: [{ travelerId: 't1', amount: 1000 }],
          splitMode,
          participants: [],
          createdAt: 1,
          updatedAt: 1,
        },
        groupWithFormer
      );
      assert.deepEqual(
        shares.map((s) => s.travelerId),
        ['t1', 't2']
      );
    }
  });

  it('validates UPI IDs and builds INR upi://pay deep links', () => {
    assert.equal(isValidUpiId('aman@okaxis'), true);
    assert.equal(isValidUpiId('priya.sharma-1@ybl'), true);
    assert.equal(isValidUpiId('not-a-upi'), false);
    assert.equal(isValidUpiId('@okaxis'), false);

    assert.equal(buildUpiPayUrl({ upiId: 'bad', payeeName: 'Priya', amount: 500 }), null);
    assert.equal(buildUpiPayUrl({ upiId: 'priya@ybl', payeeName: 'Priya', amount: 0 }), null);

    const url = buildUpiPayUrl({
      upiId: 'Priya@YBL',
      payeeName: 'Priya Sharma',
      amount: 1250,
      note: 'Goa settlement',
    });
    assert.ok(url?.startsWith('upi://pay?'));
    const parsed = new URL(url!);
    assert.equal(parsed.searchParams.get('pa'), 'priya@ybl');
    assert.equal(parsed.searchParams.get('pn'), 'Priya Sharma');
    assert.equal(parsed.searchParams.get('am'), '1250');
    assert.equal(parsed.searchParams.get('cu'), 'INR');
    assert.equal(parsed.searchParams.get('tn'), 'Goa settlement');
  });
});
