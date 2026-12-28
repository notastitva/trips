import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { filterTripsForUser } from '../src/shared/tripStore.ts';
import {
  pruneUnreferencedGuestTravelers,
  type ExpenseEntry,
  type SettlementEntry,
  type Traveler,
  type TripSummaryMeta,
} from '../src/shared/tripModel.ts';

describe('account isolation & legacy guest pruning', () => {
  it('locks all trips when signed out and isolates trips per Google UID', () => {
    const trips: TripSummaryMeta[] = [
      { id: 't1', title: 'Owned by A', dateLabel: '', legsLabel: '', totalDays: 3, travelerCount: 1, ownerUid: 'uid_a', updatedAt: 3 },
      { id: 't2', title: 'Owned by B', dateLabel: '', legsLabel: '', totalDays: 4, travelerCount: 2, ownerUid: 'uid_b', updatedAt: 2 },
      { id: 't3', title: 'Cloud Joined by A', dateLabel: '', legsLabel: '', totalDays: 5, travelerCount: 3, cloudCode: 'GOA-123456789012', ownerUid: 'uid_b', updatedAt: 4 },
      { id: 't4', title: 'Cloud Other', dateLabel: '', legsLabel: '', totalDays: 2, travelerCount: 2, cloudCode: 'LEH-999999999999', updatedAt: 1 },
    ];

    // Signed out: completely locked
    assert.deepEqual(filterTripsForUser(trips, ''), []);
    assert.deepEqual(filterTripsForUser(trips, null), []);

    // Account A sees own trip + cloud trip where A is a verified member
    const forA = filterTripsForUser(trips, 'uid_a', new Set(['GOA-123456789012']));
    assert.deepEqual(
      forA.map((t) => t.id),
      ['t1', 't3']
    );

    // Account B sees B's local trip and B's owned cloud trip, not A's or unverified cloud trip
    const forB = filterTripsForUser(trips, 'uid_b', new Set());
    assert.deepEqual(
      forB.map((t) => t.id),
      ['t2', 't3']
    );

    // Account C sees zero trips belonging to A or B
    const forC = filterTripsForUser(trips, 'uid_c', new Set());
    assert.deepEqual(forC, []);
  });

  it('keeps unverified legacy guest travelers read-only as Former ONLY when referenced in expenses or settlements', () => {
    const travelers: Traveler[] = [
      { id: 'tr_me', uid: 'uid_a', name: 'Aman', color: '#0d9488', isGuest: false },
      { id: 'tr_ref_exp', name: 'Old Friend', color: '#d97706', isGuest: true },
      { id: 'tr_ref_st', name: 'Settled Friend', color: '#0284c7', isGuest: true },
      { id: 'tr_unref', name: 'Random Name', color: '#64748b', isGuest: true },
      { id: 'tr_verified', uid: 'uid_b', name: 'Priya', color: '#e11d48', isGuest: false },
    ];
    const expenses: Record<string, ExpenseEntry> = {
      ex1: {
        id: 'ex1',
        title: 'Dinner',
        day: 1,
        category: 'food',
        paymentMode: 'upi',
        amount: 1000,
        payers: [{ travelerId: 'tr_me', amount: 1000 }],
        splitMode: 'equal',
        participants: [{ travelerId: 'tr_me' }, { travelerId: 'tr_ref_exp' }],
        createdAt: 1000,
        updatedAt: 1000,
      },
    };
    const settlements: Record<string, SettlementEntry> = {
      st1: {
        id: 'st1',
        fromTravelerId: 'tr_ref_st',
        toTravelerId: 'tr_me',
        amount: 500,
        settledAt: 1000,
      },
    };

    const res = pruneUnreferencedGuestTravelers(travelers, expenses, settlements);
    assert.equal(res.droppedCount, 1);
    assert.deepEqual(
      res.travelers.map((t) => t.id),
      ['tr_me', 'tr_ref_exp', 'tr_ref_st', 'tr_verified']
    );
    assert.equal(res.travelers.find((t) => t.id === 'tr_ref_exp')?.isFormer, true);
    assert.equal(res.travelers.find((t) => t.id === 'tr_ref_st')?.isFormer, true);
    assert.equal(res.travelers.find((t) => t.id === 'tr_verified')?.isFormer, undefined);
  });
});
