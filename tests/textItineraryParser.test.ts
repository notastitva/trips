import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  detectTextItineraryKind,
  parseTextOnlyTripOffline,
} from '../src/shared/textItineraryParser.ts';
import { buildOfflineTripDefinition } from '../src/shared/tripPlannerEngine.ts';
import type { TripWizardDraft } from '../src/shared/tripModel.ts';

describe('textItineraryParser', () => {
  it('classifies freeform prompts vs structured day-by-day itineraries', () => {
    assert.equal(
      detectTextItineraryKind('5 days in Goa for 4 friends in Feb, ₹40k budget, beaches & cafes'),
      'freeform_prompt'
    );
    assert.equal(
      detectTextItineraryKind('Day 1 - Jaipur\nMorning: Hawa Mahal\nDay 2 - Udaipur\nEvening: Lake Pichola'),
      'structured_itinerary'
    );
  });

  it('parses a rich freeform prompt with dates, route, budget, travelers, vibes, pace, and constraints', () => {
    const text =
      '5 days in Goa for 4 friends with Aman, Priya, Rohan, Neha from 2027-02-12 to 2027-02-16. Budget ₹48k. Relaxed pace with beaches, sunset viewpoints, cafes, and nightlife. Vegetarian only.';
    const res = parseTextOnlyTripOffline(text, '2027-01-01');
    assert.equal(res.kind, 'freeform_prompt');
    assert.equal(res.startDate, '2027-02-12');
    assert.equal(res.endDate, '2027-02-16');
    assert.equal(res.durationDays, 5);
    assert.ok(res.locations.includes('Goa'));
    assert.equal(res.budgetCap, 48000);
    assert.equal(res.travelers.length, 0);
    assert.equal(res.travelerCountHint, 4);
    assert.ok(res.travelerNamesHint.includes('Aman'));
    assert.ok(res.travelerNamesHint.includes('Priya'));
    assert.ok(res.vibes.includes('sunset'));
    assert.ok(res.vibes.includes('cafes'));
    assert.ok(res.vibes.includes('nightlife'));
    assert.equal(res.pace, 'relaxed');
    assert.match(res.constraints, /Vegetarian/i);
  });

  it('parses a structured day-by-day itinerary and preserves stops in buildOfflineTripDefinition', () => {
    const text = `Rajasthan Loop
2027-03-10 to 2027-03-12
Budget ₹1.2L for 2 adults
Vibes: heritage, cafes

Day 1 - Jaipur
Morning: 09:00 - 11:30 Hawa Mahal (₹800)
Evening: 17:30 Nahargarh Fort sunset (₹1200)

Day 2 - Udaipur
Afternoon: 14:00 City Palace Udaipur (₹1000)

Day 3 - Udaipur
Morning: Lake Pichola boat ride (₹1500)`;

    const res = parseTextOnlyTripOffline(text, '2027-01-01');
    assert.equal(res.kind, 'structured_itinerary');
    assert.equal(res.budgetCap, 120000);
    assert.deepEqual(res.locations, ['Jaipur', 'Udaipur']);
    assert.equal(res.importedDays.length, 3);
    assert.equal(res.importedDays[0].stops.length, 2);
    assert.equal(res.importedDays[0].stops[0].slot, 'Morning');
    assert.equal(res.importedDays[0].stops[0].est, 800);

    const draft: TripWizardDraft = {
      step: 5,
      inputMode: 'text',
      title: res.title,
      startDate: res.startDate,
      endDate: res.endDate,
      manualLocations: res.locations,
      bookings: res.bookings,
      budgetCap: res.budgetCap,
      cashBuffer: '2000',
      hasCashHeavyLeg: false,
      travelers: res.travelers,
      preferences: {
        vibes: res.vibes,
        pace: res.pace || 'balanced',
        mustDos: res.mustDos,
        constraints: res.constraints,
        perLegNotes: res.perLegNotes,
      },
      importedDays: res.importedDays,
      uploadedDocIds: [],
      updatedAt: Date.now(),
    };

    const trip = buildOfflineTripDefinition(draft);
    assert.equal(trip.totalDays, 3);
    assert.ok(trip.days[0].stops.some((s) => s.title.includes('Hawa Mahal')));
    assert.ok(trip.days[1].stops.some((s) => s.title.includes('City Palace Udaipur')));
    assert.ok(trip.days[2].stops.some((s) => s.title.includes('Lake Pichola')));
  });

  it('reports missingFields when dates, budget, and travelers are omitted', () => {
    const res = parseTextOnlyTripOffline('3 days in Manali and Kasol, chill cafes and trek', '2027-01-01');
    assert.ok(res.missingFields.includes('startDate'));
    assert.ok(res.missingFields.includes('endDate'));
    assert.ok(res.missingFields.includes('budgetCap'));
    assert.ok(res.missingFields.includes('travelers'));
    assert.ok(res.locations.includes('Manali'));
    assert.ok(res.locations.includes('Kasol'));
  });
});
