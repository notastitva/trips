import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { renderDailySpendChartSvg } from '../src/shared/spendChart.ts';
import { buildForecastSummaryText, formatSunsetTime, parseForecastPayload } from '../src/shared/weatherMarine.ts';
import { computeStateDiff, sanitizeProgressForFirestore } from '../src/shared/stateSchema.ts';
import { buildOfflineTripDefinition } from '../src/shared/tripPlannerEngine.ts';
import { cloneTripAsTemplate } from '../src/shared/tripStore.ts';
import {
  dataUrlToBlob,
  decryptVaultPayload,
  encryptVaultPayload,
  formatFileSize,
  isSafeVaultDataUrl,
  validateVaultInput,
  type VaultDocument,
} from '../src/shared/docVault.ts';

describe('docVault encrypted backup & restore', () => {
  it('round-trips documents with AES-256-GCM and rejects wrong or short passphrases', async () => {
    const sample: VaultDocument[] = [
      {
        id: 'doc_1',
        tripId: 'trip_a',
        name: 'boarding.pdf',
        category: 'boarding_pass',
        mimeType: 'application/pdf',
        sizeBytes: 1200,
        dataUrl: 'data:application/pdf;base64,JVBERi0=',
        addedAt: 1700000000000,
      },
    ];
    await assert.rejects(() => encryptVaultPayload(sample, 'short'), /at least 8/);
    const enc = await encryptVaultPayload(sample, 'correct-horse-battery');
    assert.ok(!enc.includes('JVBERi0='));
    const restored = await decryptVaultPayload(enc, 'correct-horse-battery');
    assert.equal(restored.length, 1);
    assert.equal(restored[0].name, 'boarding.pdf');
    assert.equal(restored[0].dataUrl, 'data:application/pdf;base64,JVBERi0=');
    await assert.rejects(() => decryptVaultPayload(enc, 'wrong-passphrase'), /Incorrect passphrase/);
  });
});

describe('cloneTripAsTemplate', () => {
  it('creates a new trip ID, shifts dates, preserves stops, and clears booking PNRs', () => {
    const base = buildOfflineTripDefinition({
      step: 1,
      uploadedDocIds: [],
      updatedAt: 1,
      title: 'Goa Escape',
      startDate: '2026-12-01',
      endDate: '2026-12-03',
      manualLocations: ['Goa'],
      bookings: [
        {
          id: 'bk_1',
          type: 'flight',
          label: 'IndiGo 6E',
          from: 'DEL',
          to: 'GOI',
          date: '2026-12-01',
          cost: 6500,
          prepaid: true,
          pnr: 'ABC123',
        },
        {
          id: 'bk_2',
          type: 'flight',
          label: 'IndiGo 6E Return',
          from: 'GOI',
          to: 'DEL',
          date: '2026-12-03',
          cost: 6500,
          prepaid: true,
          pnr: 'XYZ789',
        },
      ],
      budgetCap: 35000,
      cashBuffer: '2000',
      hasCashHeavyLeg: false,
      travelers: [{ id: 'tr_1', name: 'Aman', color: '#0d9488', isGuest: false }],
      preferences: { vibes: ['beaches'], pace: 'balanced', mustDos: '', constraints: '', perLegNotes: {} },
    });
    const cloned = cloneTripAsTemplate(base, { startDate: '2027-04-10', nowMs: 123456789 });
    assert.notEqual(cloned.id, base.id);
    assert.equal(cloned.title, 'Goa Escape (Copy)');
    assert.equal(cloned.startDate, '2027-04-10');
    assert.equal(cloned.endDate, '2027-04-12');
    assert.equal(cloned.days.length, base.days.length);
    assert.equal(cloned.bookings[0].pnr, undefined);
    assert.equal(cloned.bookings[0].prepaid, false);
    assert.equal(cloned.bookings[0].date, '2027-04-10');
  });
});

describe('docVault validation & formatting', () => {
  it('accepts valid PDF and image documents under 5 MB', () => {
    assert.equal(validateVaultInput({ name: 'permit.pdf', mimeType: 'application/pdf', sizeBytes: 120_000, dataUrl: 'data:application/pdf;base64,JVBERi0=' }), null);
    assert.equal(validateVaultInput({ name: 'pass.png', mimeType: 'image/png', sizeBytes: 800_000, dataUrl: 'data:image/png;base64,iVBORw0=' }), null);
  });

  it('rejects unsupported types, mismatched/unsafe data URLs, and oversized or empty files', () => {
    assert.ok(validateVaultInput({ name: 'bad.exe', mimeType: 'application/octet-stream', sizeBytes: 100 }));
    assert.ok(validateVaultInput({ name: 'big.pdf', mimeType: 'application/pdf', sizeBytes: 6 * 1024 * 1024 }));
    assert.ok(validateVaultInput({ name: 'empty.pdf', mimeType: 'application/pdf', sizeBytes: 0 }));
    assert.ok(validateVaultInput({ name: '   ', mimeType: 'application/pdf', sizeBytes: 10 }));
    assert.equal(isSafeVaultDataUrl('javascript:alert(1)', 'application/pdf'), false);
    assert.equal(isSafeVaultDataUrl('data:text/html;base64,PHNjcmlwdD4=', 'application/pdf'), false);
    assert.equal(isSafeVaultDataUrl('data:image/png;base64,abc', 'application/pdf'), false);
    assert.equal(isSafeVaultDataUrl('data:application/pdf;base64,JVBERi0=', 'application/pdf'), true);
    const blob = dataUrlToBlob('data:application/pdf;base64,JVBERi0=', 'application/pdf');
    assert.ok(blob && blob.type === 'application/pdf' && blob.size > 0);
    assert.equal(dataUrlToBlob('data:text/html;base64,PHNjcmlwdD4=', 'application/pdf'), null);
  });

  it('formats file sizes cleanly', () => {
    assert.equal(formatFileSize(512), '512 B');
    assert.equal(formatFileSize(2048), '2 KB');
    assert.equal(formatFileSize(1.5 * 1024 * 1024), '1.5 MB');
  });
});

describe('weatherMarine parser', () => {
  it('formats sunset time and parses forecast + marine wave caution', () => {
    assert.equal(formatSunsetTime('2027-03-08T18:42'), '18:42');
    const snap = parseForecastPayload(
      {
        current: { temperature_2m: 29.4, wind_speed_10m: 22.1 },
        daily: {
          temperature_2m_min: [26.2],
          temperature_2m_max: [31.8],
          precipitation_probability_max: [15],
          uv_index_max: [8.4],
          sunset: ['2027-03-10T18:35'],
        },
      },
      { daily: { wave_height_max: [1.84] } },
      123456
    );
    assert.ok(snap);
    assert.equal(snap.temp, 29);
    assert.equal(snap.wind, 22);
    assert.equal(snap.sunset, '18:35');
    assert.equal(snap.waveHeightMax, 1.8);
    assert.equal(snap.seaCaution, true);
    assert.equal(buildForecastSummaryText('Port Blair', snap), 'Port Blair 29°C · 22 km/h · Sunset 18:35');
  });

  it('returns null on malformed weather payload', () => {
    assert.equal(parseForecastPayload(null), null);
    assert.equal(parseForecastPayload({ current: {} }), null);
  });
});

describe('spendChart SVG renderer', () => {
  it('renders dynamic SVG bars for arbitrary trip length and flags over-budget days', () => {
    const svg = renderDailySpendChartSvg([
      { day: 1, label: 'D1', region: 'Jaipur', estimated: 5000, actual: 4200 },
      { day: 2, label: 'D2', region: 'Udaipur', estimated: 6000, actual: 7500 },
    ]);
    assert.ok(svg.startsWith('<svg '));
    assert.ok(svg.includes('Days 1 through 2'));
    assert.ok(svg.includes('is-over'));
    assert.equal(renderDailySpendChartSvg([]), '');
  });
});

describe('stateSchema skippedStops & stopOrder', () => {
  it('preserves and diffs skippedStops and stopOrder', () => {
    const prev = sanitizeProgressForFirestore({ skippedStops: {}, stopOrder: {} });
    const next = sanitizeProgressForFirestore({
      skippedStops: { d1_1: true },
      stopOrder: { '1': ['d1_2', 'd1_1'] },
    });
    const diff = computeStateDiff(prev, next);
    assert.deepEqual(diff, [
      { path: 'skippedStops.d1_1', value: true, isDelete: false },
      { path: 'stopOrder.1', value: ['d1_2', 'd1_1'], isDelete: false },
    ]);
  });
});
