import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { metric } from '@vercel/functions';
import {
  addDaysIso,
  createTraveler,
  isValidIsoDate,
  sanitizeBookingItem,
  sanitizeTripDefinition,
  todayIsoDate,
  type BookingItem,
  type TripDefinition,
} from '../src/shared/tripModel.ts';
import { buildOfflineTripDefinition, inferDateRangeAndLegs } from '../src/shared/tripPlannerEngine.ts';
import { parseTextOnlyTripOffline } from '../src/shared/textItineraryParser.ts';
import {
  checkSlidingWindowRateLimit,
  extractBearerToken,
  getHeaderIp,
  isOriginAllowed,
} from './_utils.ts';

export { getHeaderIp, isOriginAllowed };

const DEFAULT_PROJECT_ID = 'delta-manifest-dv85f';
const MODEL_NAME = (process.env.GEMINI_MODEL || 'gemini-4-hydrogen').trim();
const ALLOWED_MODES = new Set(['expense', 'wallet_scan', 'booking_parse', 'stop_parse', 'generate_trip_plan', 'text_to_trip']);
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_WALLET_DOC_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
const ALLOWED_SLOTS = new Set(['Morning', 'Afternoon', 'Evening', 'Night']);
const ALLOWED_SPLIT_MODES = new Set(['equal', 'selected', 'exact', 'shares']);
const MAX_IMAGE_BASE64_CHARS = 3_600_000;
const MAX_REQUEST_BODY_BYTES = 5 * 1024 * 1024;

/* Best-effort per-IP and per-UID rate limiters (20 AI requests / minute) */
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQUESTS = 20;
const ipHits = new Map<string, number[]>();
const uidHits = new Map<string, number[]>();

export function isAiRateLimited(ip: string): boolean {
  return checkSlidingWindowRateLimit(ipHits, ip, RATE_MAX_REQUESTS, RATE_WINDOW_MS);
}

export function isAiUidRateLimited(uid: string): boolean {
  return checkSlidingWindowRateLimit(uidHits, uid, RATE_MAX_REQUESTS, RATE_WINDOW_MS);
}

export interface AiHandlerResult {
  status: number;
  body: Record<string, unknown>;
}

interface VercelLikeRequest {
  method?: string;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string };
  [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array | string>;
}

interface VercelLikeResponse {
  status: (code: number) => VercelLikeResponse;
  json: (data: unknown) => void;
  setHeader: (name: string, value: string) => void;
}

function createGeminiClient(): GoogleGenAI | null {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  const userAgent = (process.env.GEMINI_USER_AGENT || '').trim();
  return new GoogleGenAI({
    apiKey,
    ...(userAgent ? { httpOptions: { headers: { 'User-Agent': userAgent } } } : {}),
  });
}

function clampText(val: unknown, maxLen: number): string {
  return String(val == null ? '' : val).trim().slice(0, maxLen);
}

function safeInt(val: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function safeParseJson(rawText: string | undefined): Record<string, unknown> {
  const trimmed = String(rawText || '{}')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const parsed = JSON.parse(trimmed || '{}');
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return {};
}

async function generateWithRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err: unknown) {
    const status = (err as { status?: number })?.status;
    if (status === 500 || status === 503) {
      await new Promise((r) => setTimeout(r, 700));
      return await fn();
    }
    throw err;
  }
}

function formatGeminiError(err: unknown): AiHandlerResult {
  const rawMsg = err instanceof Error ? err.message : String(err || 'Unknown error');
  const status = (err as { status?: number })?.status || 0;

  if (status === 403 || status === 400 || /API_KEY_INVALID|PERMISSION_DENIED/i.test(rawMsg)) {
    return {
      status: 403,
      body: {
        error: 'AI API key was rejected. Check GEMINI_API_KEY in server environment variables.',
      },
    };
  }
  if (status === 429 || /RESOURCE_EXHAUSTED|quota|rate/i.test(rawMsg)) {
    return {
      status: 429,
      body: {
        error: 'Rate limit reached — please wait a minute and try again.',
      },
    };
  }
  if (status === 404 || /NOT_FOUND/i.test(rawMsg)) {
    return {
      status: 404,
      body: {
        error: 'AI model is temporarily unavailable. Please try again shortly.',
      },
    };
  }
  return {
    status: 502,
    body: {
      error: 'Could not reach AI service right now. You can continue offline anytime.',
    },
  };
}

export async function handleAiRequest(payload: unknown): Promise<AiHandlerResult> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { status: 400, body: { error: 'Invalid request payload.' } };
  }

  const reqObj = payload as Record<string, unknown>;
  const mode = clampText(reqObj.mode, 32);
  if (!ALLOWED_MODES.has(mode)) {
    return { status: 400, body: { error: 'Unsupported extraction mode.' } };
  }

  const ai = createGeminiClient();
  if (!ai) {
    return {
      status: 503,
      body: {
        error: 'AI assistant is not configured on this host yet. You can still plan everything offline and enter details manually.',
      },
    };
  }

  try {
    if (mode === 'expense') return await runExpenseLogger(ai, reqObj);
    if (mode === 'wallet_scan') return await runWalletScan(ai, reqObj);
    if (mode === 'booking_parse') return await runBookingParse(ai, reqObj);
    if (mode === 'stop_parse') return await runStopParse(ai, reqObj);
    if (mode === 'text_to_trip') return await runTextToTrip(ai, reqObj);
    return await runGenerateTripPlan(ai, reqObj);
  } catch (err) {
    return formatGeminiError(err);
  }
}

function validateDocPart(
  rawDoc: unknown,
  allowedMimes: Set<string>,
  label: string
): { part: { inlineData: { mimeType: string; data: string } } | null; error?: string } {
  if (!rawDoc || typeof rawDoc !== 'object') return { part: null };
  const obj = rawDoc as { mimeType?: unknown; data?: unknown };
  const mimeType = clampText(obj.mimeType, 60).toLowerCase();
  const base64Data = String(obj.data || '').trim();
  if (!allowedMimes.has(mimeType)) {
    return { part: null, error: `Please upload a JPG, PNG, WebP${allowedMimes.has('application/pdf') ? ', or PDF' : ''} ${label}.` };
  }
  if (!base64Data || base64Data.length > MAX_IMAGE_BASE64_CHARS || !/^[A-Za-z0-9+/=]+$/.test(base64Data)) {
    return { part: null, error: `${label} is invalid or too large (keep files under 2.5 MB).` };
  }
  return { part: { inlineData: { mimeType, data: base64Data } } };
}

async function runExpenseLogger(ai: GoogleGenAI, reqObj: Record<string, unknown>): Promise<AiHandlerResult> {
  const note = clampText(reqObj.note, 600);
  const { part: imagePart, error: imgErr } = validateDocPart(reqObj.image, ALLOWED_MIME_TYPES, 'receipt photo');
  if (imgErr) return { status: 400, body: { error: imgErr } };
  if (!note && !imagePart) {
    return { status: 400, body: { error: 'Type an expense note or attach a receipt photo first.' } };
  }

  const totalDays = safeInt(reqObj.totalDays, 1, 60, 14);
  const activeDay = safeInt(reqObj.activeDay, 1, totalDays, 1);
  const tripSummary = clampText(reqObj.tripSummary, 200) || 'Multi-location trip in India';

  const rawTravelers = Array.isArray(reqObj.travelers) ? reqObj.travelers.slice(0, 20) : [];
  const travelers = rawTravelers
    .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === 'object'))
    .map((t) => ({ id: clampText(t.id, 40), name: clampText(t.name, 40) }))
    .filter((t) => Boolean(t.id && t.name));
  const validTravelerIds = new Set(travelers.map((t) => t.id));

  const rawModes = Array.isArray(reqObj.paymentModes) ? reqObj.paymentModes.slice(0, 8) : ['prepaid', 'upi_card', 'cash'];
  const paymentModes = rawModes.map((m) => clampText(m, 24)).filter(Boolean);
  const allowedPaySet = new Set(paymentModes);

  const rawCatalog = Array.isArray(reqObj.catalog) ? reqObj.catalog.slice(0, 100) : [];
  const catalog = rawCatalog
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => ({
      id: clampText(item.id, 40),
      day: safeInt(item.day, 0, totalDays, 1),
      title: clampText(item.title, 120),
      est: safeInt(item.est, 0, 10_000_000, 0),
    }))
    .filter((item) => Boolean(item.id && item.title));
  const validIds = new Set(catalog.map((c) => c.id));

  const promptText =
    `Extract one trip expense in Indian Rupees (INR) for: ${tripSummary}.\n` +
    `Active day: Day ${activeDay} of ${totalDays}.\n` +
    `Travelers: ${JSON.stringify(travelers)}\n` +
    `Payment modes allowed: ${paymentModes.join(', ')}\n` +
    `User note: ${note || '(Receipt photo attached with no text note)'}\n` +
    'Existing stops/stays catalog (match matchedItemId ONLY if clearly the same item; else ""):\n' +
    JSON.stringify(catalog) +
    '\nIf the note says who paid (e.g. "paid by Priya"), set paidByTravelerId to that traveler id. ' +
    'If it specifies who it was for (e.g. "for Rohan and Aman" — even excluding the payer), set splitMode="selected" and participantIds to those exact ids. ' +
    'Otherwise set splitMode="equal" and leave participantIds empty.';

  const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];
  if (imagePart) parts.push(imagePart);
  parts.push({ text: promptText });

  const response = await generateWithRetry(() =>
    ai.models.generateContent({
      model: MODEL_NAME,
      contents: { parts },
      config: {
        systemInstruction:
          'You are an accurate travel receipt and group expense parser. Extract total INR amount, payment mode, category, payer, and split participants accurately. Be concise and factual.',
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            amount: { type: Type.INTEGER },
            paymentMode: { type: Type.STRING },
            category: { type: Type.STRING, description: 'One of stays, flights, dining, activities, extras.' },
            matchedItemId: { type: Type.STRING },
            suggestedDay: { type: Type.INTEGER },
            title: { type: Type.STRING },
            slot: { type: Type.STRING },
            paidByTravelerId: { type: Type.STRING },
            splitMode: { type: Type.STRING, description: 'One of equal, selected.' },
            participantIds: { type: Type.ARRAY, items: { type: Type.STRING } },
            note: { type: Type.STRING },
            confidenceNote: { type: Type.STRING },
          },
          required: ['amount', 'paymentMode', 'category', 'matchedItemId', 'suggestedDay', 'title', 'slot', 'paidByTravelerId', 'splitMode', 'participantIds', 'note', 'confidenceNote'],
        },
      },
    })
  );

  const parsed = safeParseJson(response.text);
  const matchedRaw = clampText(parsed.matchedItemId, 40);
  const paymentRaw = clampText(parsed.paymentMode, 24);
  const slotRaw = clampText(parsed.slot, 20);
  const paidByRaw = clampText(parsed.paidByTravelerId, 40);
  const splitModeRaw = clampText(parsed.splitMode, 16);
  const participantIds = (Array.isArray(parsed.participantIds) ? parsed.participantIds : [])
    .map((id) => clampText(id, 40))
    .filter((id) => validTravelerIds.has(id));
  const categoryRaw = clampText(parsed.category, 24);

  return {
    status: 200,
    body: {
      expense: {
        amount: safeInt(parsed.amount, 0, 50_000_000, 0),
        paymentMode: allowedPaySet.has(paymentRaw) ? paymentRaw : paymentModes[0] || 'upi_card',
        category: ['stays', 'flights', 'dining', 'activities', 'extras'].includes(categoryRaw) ? categoryRaw : 'extras',
        matchedItemId: validIds.has(matchedRaw) ? matchedRaw : '',
        suggestedDay: safeInt(parsed.suggestedDay, 1, totalDays, activeDay),
        title: clampText(parsed.title, 100) || 'Trip Expense',
        slot: ALLOWED_SLOTS.has(slotRaw) ? slotRaw : 'Afternoon',
        paidByTravelerId: validTravelerIds.has(paidByRaw) ? paidByRaw : travelers[0]?.id || '',
        splitMode: ALLOWED_SPLIT_MODES.has(splitModeRaw) && participantIds.length ? splitModeRaw : 'equal',
        participantIds,
        note: clampText(parsed.note, 200),
        confidenceNote: clampText(parsed.confidenceNote, 180) || 'Extracted from your input.',
      },
    },
  };
}

async function runWalletScan(ai: GoogleGenAI, reqObj: Record<string, unknown>): Promise<AiHandlerResult> {
  const pastedText = clampText(reqObj.text, 3000);
  const { part: docPart, error: docErr } = validateDocPart(reqObj.document, ALLOWED_WALLET_DOC_MIME_TYPES, 'document');
  if (docErr) return { status: 400, body: { error: docErr } };
  if (!pastedText && !docPart) {
    return { status: 400, body: { error: 'Attach a ticket/permit photo or PDF first.' } };
  }

  const rawFields = Array.isArray(reqObj.walletFields) ? reqObj.walletFields.slice(0, 28) : [];
  const allowedFields = rawFields
    .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object'))
    .map((f) => ({ key: clampText(f.key, 40), label: clampText(f.label, 80) }))
    .filter((f) => Boolean(f.key && f.label));
  const allowedKeys = new Set(allowedFields.map((f) => f.key));

  const rawChecks = Array.isArray(reqObj.masterChecks) ? reqObj.masterChecks.slice(0, 20) : [];
  const masterChecks = rawChecks
    .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
    .map((c) => ({ id: clampText(c.id, 40), text: clampText(c.text, 120) }))
    .filter((c) => Boolean(c.id && c.text));
  const allowedCheckIds = new Set(masterChecks.map((c) => c.id));

  const tripSummary = clampText(reqObj.tripSummary, 200) || 'Trip';
  const promptText =
    `Extract booking, PNR, stay address, permit, and contact details for: ${tripSummary}.\n\n` +
    'Target wallet fields (ONLY emit exact keys clearly found; NEVER guess or invent values):\n' +
    JSON.stringify(allowedFields) +
    '\n\nOptional Pre-Trip checklist IDs (return "" if not confirmed):\n' +
    JSON.stringify(masterChecks) +
    '\n\nOptional pasted text:\n' +
    (pastedText || '(None — read from attached document)');

  const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];
  if (docPart) parts.push(docPart);
  parts.push({ text: promptText });

  const response = await generateWithRetry(() =>
    ai.models.generateContent({
      model: MODEL_NAME,
      contents: { parts },
      config: {
        systemInstruction:
          'You are an exact, zero-hallucination travel document extractor. Read flight/train/bus/ferry tickets, hotel vouchers, permits, and booking screenshots accurately. Never invent missing PNRs or phone numbers.',
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            documentType: { type: Type.STRING },
            summary: { type: Type.STRING },
            documentCheck: { type: Type.STRING },
            suggestedMasterCheckId: { type: Type.STRING },
            fields: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  key: { type: Type.STRING },
                  value: { type: Type.STRING },
                  note: { type: Type.STRING },
                },
                required: ['key', 'value', 'note'],
              },
            },
          },
          required: ['documentType', 'summary', 'documentCheck', 'suggestedMasterCheckId', 'fields'],
        },
      },
    })
  );

  const parsed = safeParseJson(response.text);
  const rawOutFields = Array.isArray(parsed.fields) ? parsed.fields.slice(0, 12) : [];
  const seen = new Set<string>();
  const fields: Array<{ key: string; value: string; note: string }> = [];

  for (const item of rawOutFields) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const key = clampText(obj.key, 40);
    const value = clampText(obj.value, 180);
    const note = clampText(obj.note, 120);
    if ((allowedKeys.size && !allowedKeys.has(key)) || !value || seen.has(key)) continue;
    seen.add(key);
    fields.push({ key, value, note });
  }

  const checkRaw = clampText(parsed.suggestedMasterCheckId, 40);
  return {
    status: 200,
    body: {
      scan: {
        documentType: clampText(parsed.documentType, 60) || 'Booking Document',
        summary: clampText(parsed.summary, 220) || (fields.length ? 'Extracted booking details ready to save.' : 'Saved offline — no booking fields were detected.'),
        documentCheck: clampText(parsed.documentCheck, 240),
        suggestedMasterCheckId: allowedCheckIds.has(checkRaw) ? checkRaw : '',
        fields,
      },
    },
  };
}

async function runBookingParse(ai: GoogleGenAI, reqObj: Record<string, unknown>): Promise<AiHandlerResult> {
  const pastedText = clampText(reqObj.text, 6000);
  const { part: docPart, error: docErr } = validateDocPart(reqObj.document, ALLOWED_WALLET_DOC_MIME_TYPES, 'booking file');
  if (docErr) return { status: 400, body: { error: docErr } };
  if (!pastedText && !docPart) {
    return { status: 400, body: { error: 'Attach a ticket/voucher file or paste booking details first.' } };
  }

  const promptText =
    'Extract ALL travel bookings (flights, trains, buses, ferries/boats, cabs, hotels/stays, permits, pre-booked activities) found in the attached document or text.\n' +
    'Return dates strictly in YYYY-MM-DD format and times in 24h HH:MM format when present (else empty string "").\n' +
    'Cost must be total INR whole integer if shown (else 0). Set prepaid=true if confirmed/booked.\n' +
    'For stays, set date=check-in date, endDate=check-out date, destination=city/island name.\n' +
    'For flights/trains/buses/ferries, set from=origin city/code, to=destination city/code, destination=destination city name.\n' +
    'Do NOT invent dates, PNRs, or prices that are not present.\n\n' +
    'Text (if provided):\n' +
    (pastedText || '(Read from attached document)');

  const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];
  if (docPart) parts.push(docPart);
  parts.push({ text: promptText });

  const response = await generateWithRetry(() =>
    ai.models.generateContent({
      model: MODEL_NAME,
      contents: { parts },
      config: {
        systemInstruction:
          'You are a precise travel booking parser. Extract every flight, train, bus, ferry, stay, or permit from tickets, vouchers, or confirmation emails without hallucinating missing fields.',
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            summary: { type: Type.STRING },
            bookings: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  type: { type: Type.STRING, description: 'flight, train, bus, ferry, cab, stay, permit, activity, or other' },
                  label: { type: Type.STRING },
                  provider: { type: Type.STRING },
                  pnr: { type: Type.STRING },
                  from: { type: Type.STRING },
                  to: { type: Type.STRING },
                  destination: { type: Type.STRING },
                  date: { type: Type.STRING, description: 'YYYY-MM-DD or ""' },
                  endDate: { type: Type.STRING, description: 'YYYY-MM-DD or ""' },
                  startTime: { type: Type.STRING, description: 'HH:MM or ""' },
                  endTime: { type: Type.STRING, description: 'HH:MM or ""' },
                  address: { type: Type.STRING },
                  baggageNote: { type: Type.STRING },
                  transferNote: { type: Type.STRING },
                  cost: { type: Type.INTEGER },
                  prepaid: { type: Type.BOOLEAN },
                },
                required: ['type', 'label', 'provider', 'pnr', 'from', 'to', 'destination', 'date', 'endDate', 'startTime', 'endTime', 'address', 'baggageNote', 'transferNote', 'cost', 'prepaid'],
              },
            },
          },
          required: ['summary', 'bookings'],
        },
      },
    })
  );

  const parsed = safeParseJson(response.text);
  const rawBookings = Array.isArray(parsed.bookings) ? parsed.bookings.slice(0, 20) : [];
  const bookings: BookingItem[] = [];
  for (const item of rawBookings) {
    const clean = sanitizeBookingItem(item);
    if (clean) bookings.push(clean);
  }

  return {
    status: 200,
    body: {
      summary: clampText(parsed.summary, 240) || `Found ${bookings.length} booking${bookings.length === 1 ? '' : 's'}.`,
      bookings,
    },
  };
}

async function runStopParse(ai: GoogleGenAI, reqObj: Record<string, unknown>): Promise<AiHandlerResult> {
  const pastedText = clampText(reqObj.text, 2000);
  const { part: imagePart, error: imgErr } = validateDocPart(reqObj.image, ALLOWED_MIME_TYPES, 'place screenshot');
  if (imgErr) return { status: 400, body: { error: imgErr } };
  if (!pastedText && !imagePart) {
    return { status: 400, body: { error: 'Paste a place note/link or attach a screenshot first.' } };
  }

  const totalDays = safeInt(reqObj.totalDays, 1, 60, 14);
  const activeDay = safeInt(reqObj.activeDay, 1, totalDays, 1);
  const regionHint = clampText(reqObj.regionHint, 80);
  const tripSummary = clampText(reqObj.tripSummary, 200) || 'Trip in India';

  const promptText =
    `Extract one itinerary stop / activity for this India trip: ${tripSummary}.\n` +
    (regionHint ? `Current day region: ${regionHint}.\n` : '') +
    `Active day: Day ${activeDay} of ${totalDays}.\n` +
    `User input: ${pastedText || '(Screenshot attached with no text note)'}\n` +
    'Return factual details only. Use 24-hour HH:MM strings for startTime and endTime if mentioned (else ""). ' +
    'Use est=0 if no INR cost or ticket price is mentioned. Never invent prices or fake addresses.';

  const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];
  if (imagePart) parts.push(imagePart);
  parts.push({ text: promptText });

  const response = await generateWithRetry(() =>
    ai.models.generateContent({
      model: MODEL_NAME,
      contents: { parts },
      config: {
        systemInstruction:
          'You are a concise travel itinerary stop parser. Extract the place or activity title, slot, optional HH:MM start/end time, optional INR cost estimate, brief note, and Google Maps query. Never invent missing details.',
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            title: { type: Type.STRING },
            slot: { type: Type.STRING, description: 'One of Morning, Afternoon, Evening, Night.' },
            startTime: { type: Type.STRING, description: '24-hour HH:MM or empty string.' },
            endTime: { type: Type.STRING, description: '24-hour HH:MM or empty string.' },
            est: { type: Type.INTEGER },
            desc: { type: Type.STRING },
            mapQuery: { type: Type.STRING },
            suggestedDay: { type: Type.INTEGER },
          },
          required: ['title', 'slot', 'startTime', 'endTime', 'est', 'desc', 'mapQuery', 'suggestedDay'],
        },
      },
    })
  );

  const parsed = safeParseJson(response.text);
  const title = clampText(parsed.title, 140);
  if (!title) {
    return { status: 200, body: { stop: null, summary: 'Could not detect a place or activity.' } };
  }
  const slotRaw = clampText(parsed.slot, 20);
  const timeRe = /^([01]\d|2[0-3]):[0-5]\d$/;
  const startRaw = clampText(parsed.startTime, 5);
  const endRaw = clampText(parsed.endTime, 5);

  return {
    status: 200,
    body: {
      stop: {
        title,
        slot: ALLOWED_SLOTS.has(slotRaw) ? slotRaw : 'Afternoon',
        startTime: timeRe.test(startRaw) ? startRaw : '',
        endTime: timeRe.test(endRaw) ? endRaw : '',
        est: safeInt(parsed.est, 0, 50_000_000, 0),
        desc: clampText(parsed.desc, 360),
        mapQuery: clampText(parsed.mapQuery, 200) || title,
        suggestedDay: safeInt(parsed.suggestedDay, 1, totalDays, activeDay),
      },
    },
  };
}

async function runGenerateTripPlan(ai: GoogleGenAI, reqObj: Record<string, unknown>): Promise<AiHandlerResult> {
  const title = clampText(reqObj.title, 100);
  const rawBookings = Array.isArray(reqObj.bookings) ? reqObj.bookings.slice(0, 40) : [];
  const bookings = rawBookings.map(sanitizeBookingItem).filter((b): b is BookingItem => Boolean(b));
  const manualLocations = Array.isArray(reqObj.manualLocations)
    ? reqObj.manualLocations.map((l) => clampText(l, 60)).filter(Boolean).slice(0, 12)
    : [];

  const budgetCap = safeInt(reqObj.budgetCap, 1000, 50_000_000, 50000);
  const travelerCount = safeInt(Array.isArray(reqObj.travelers) ? reqObj.travelers.length : 1, 1, 20, 1);
  const cashHeavyHint = Boolean(reqObj.hasCashHeavyLeg);
  const rawPrefs = (reqObj.preferences && typeof reqObj.preferences === 'object' ? reqObj.preferences : {}) as Record<string, unknown>;
  const paceVal: 'relaxed' | 'balanced' | 'packed' =
    rawPrefs.pace === 'relaxed' ? 'relaxed' : rawPrefs.pace === 'packed' ? 'packed' : 'balanced';
  const rawPerLeg =
    rawPrefs.perLegNotes && typeof rawPrefs.perLegNotes === 'object' && !Array.isArray(rawPrefs.perLegNotes)
      ? (rawPrefs.perLegNotes as Record<string, unknown>)
      : {};
  const perLegNotes: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawPerLeg).slice(0, 12)) {
    const cleanVal = clampText(v, 500);
    const cleanKey = clampText(k, 40);
    if (cleanKey && cleanVal) perLegNotes[cleanKey] = cleanVal;
  }

  const preferences = {
    vibes: Array.isArray(rawPrefs.vibes) ? rawPrefs.vibes.map((v) => clampText(v, 28)).filter(Boolean).slice(0, 10) : [],
    pace: paceVal,
    mustDos: clampText(rawPrefs.mustDos, 1200),
    constraints: clampText(rawPrefs.constraints, 800),
    perLegNotes,
  };

  const inferred = inferDateRangeAndLegs(
    bookings,
    manualLocations,
    clampText(reqObj.startDate, 10),
    clampText(reqObj.endDate, 10),
    cashHeavyHint
  );

  // Build guaranteed offline baseline first so bookings/dates/travelers are ALWAYS preserved faithfully
  const baseline = buildOfflineTripDefinition({
    step: 5,
    title: title || inferred.legs.map((l) => l.name).join(' & '),
    startDate: inferred.startDate,
    endDate: inferred.endDate,
    manualLocations,
    bookings,
    budgetCap,
    cashBuffer: clampText(reqObj.cashBuffer, 10) || (cashHeavyHint ? '4000' : '2000'),
    hasCashHeavyLeg: cashHeavyHint,
    travelers: Array.isArray(reqObj.travelers) ? (reqObj.travelers as TripDefinition['travelers']) : [],
    preferences,
    uploadedDocIds: [],
    updatedAt: Date.now(),
  });

  const legNotesSummary = Object.entries(perLegNotes)
    .map(([legKey, note]) => `${legKey}: ${note}`)
    .join(' | ');
  const remainingBudget = Math.max(0, budgetCap - inferred.bookedTotal);
  const promptText =
    `Design a calm, practical, well-paced day-by-day travel itinerary & checklist in JSON for:\n` +
    `- Trip title: ${baseline.title}\n` +
    `- Dates: ${baseline.startDate} to ${baseline.endDate} (${baseline.totalDays} days)\n` +
    `- Travelers: ${travelerCount} person(s)\n` +
    `- Ordered destination legs: ${JSON.stringify(baseline.legs.map((l) => ({ id: l.id, name: l.name, startDay: l.startDay, endDay: l.endDay })))}\n` +
    `- Confirmed bookings (already accounted for, cost in INR): ${JSON.stringify(bookings.map((b) => ({ type: b.type, label: b.label, from: b.from, to: b.to, date: b.date, startTime: b.startTime, endTime: b.endTime, cost: b.cost })))}\n` +
    `- Total budget cap: ₹${budgetCap} (already booked: ₹${inferred.bookedTotal}, remaining for food/activities/local transit: ₹${remainingBudget})\n` +
    `- Vibes: ${preferences.vibes.join(', ') || 'balanced local highlights'}\n` +
    `- Pace: ${preferences.pace}\n` +
    `- Specific must-dos: ${preferences.mustDos || '(None specified — suggest iconic highlights + great cafes)'}\n` +
    `- Constraints: ${preferences.constraints || '(None specified)'}\n` +
    (legNotesSummary ? `- Per-leg notes: ${legNotesSummary}\n` : '') +
    '\n' +
    'Requirements:\n' +
    '1. Return real approximate latitude/longitude and marine/cashHeavy booleans for each leg.\n' +
    '2. Create 2 to 4 realistic stops per day (Morning/Afternoon/Evening/Night) with real place names, realistic Google Maps search queries, brief descriptions, 2-3 short highlights, and realistic INR cost estimates (total for the whole group) that fit comfortably within remainingBudget.\n' +
    '3. Respect arrival/departure times on transit days and day-of-week closures (e.g. museums/cafes closed Mondays).\n' +
    '4. Include leg-specific Pre-Trip packing items, Mid-Trip timing reminders, and End-of-Trip wrap-up checklist items.\n' +
    '5. Include 3-5 important destination rules (dress codes, closures, baggage, cash, permits) and a concise weatherBackupNote.';

  const response = await generateWithRetry(() =>
    ai.models.generateContent({
      model: MODEL_NAME,
      contents: promptText,
      config: {
        systemInstruction:
          'You are an expert India & global travel planner who builds calm, hyper-practical pocket guides similar to a curated travel notebook. Be concise, accurate with real places and timings, and keep cost estimates realistic in INR.',
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            legs: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  id: { type: Type.STRING },
                  name: { type: Type.STRING },
                  lat: { type: Type.NUMBER },
                  lon: { type: Type.NUMBER },
                  marine: { type: Type.BOOLEAN },
                  cashHeavy: { type: Type.BOOLEAN },
                },
                required: ['id', 'name', 'lat', 'lon', 'marine', 'cashHeavy'],
              },
            },
            days: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  day: { type: Type.INTEGER },
                  title: { type: Type.STRING },
                  stops: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        slot: { type: Type.STRING },
                        time: { type: Type.STRING },
                        title: { type: Type.STRING },
                        desc: { type: Type.STRING },
                        highlights: { type: Type.ARRAY, items: { type: Type.STRING } },
                        mapQuery: { type: Type.STRING },
                        est: { type: Type.INTEGER },
                        tags: { type: Type.ARRAY, items: { type: Type.STRING } },
                        transitAfter: { type: Type.STRING },
                      },
                      required: ['slot', 'time', 'title', 'desc', 'highlights', 'mapQuery', 'est', 'tags'],
                    },
                  },
                  checklist: {
                    type: Type.ARRAY,
                    items: { type: Type.STRING },
                  },
                },
                required: ['day', 'title', 'stops', 'checklist'],
              },
            },
            prePacking: { type: Type.ARRAY, items: { type: Type.STRING } },
            rules: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  title: { type: Type.STRING },
                  desc: { type: Type.STRING },
                },
                required: ['title', 'desc'],
              },
            },
            weatherBackupNote: { type: Type.STRING },
          },
          required: ['legs', 'days', 'prePacking', 'rules', 'weatherBackupNote'],
        },
      },
    })
  );

  const parsed = safeParseJson(response.text);

  // Merge AI enrichments onto the guaranteed baseline so user bookings are NEVER lost
  if (Array.isArray(parsed.legs)) {
    for (const aiLeg of parsed.legs as Array<Record<string, unknown>>) {
      const match = baseline.legs.find((l) => l.id === aiLeg.id || l.name.toLowerCase() === clampText(aiLeg.name, 60).toLowerCase());
      if (match) {
        if (typeof aiLeg.lat === 'number' && Number.isFinite(aiLeg.lat)) match.lat = Math.round(aiLeg.lat * 1000) / 1000;
        if (typeof aiLeg.lon === 'number' && Number.isFinite(aiLeg.lon)) match.lon = Math.round(aiLeg.lon * 1000) / 1000;
        if (typeof aiLeg.marine === 'boolean') match.marine = aiLeg.marine;
        if (typeof aiLeg.cashHeavy === 'boolean') match.cashHeavy = match.cashHeavy || aiLeg.cashHeavy;
      }
    }
  }

  if (Array.isArray(parsed.days)) {
    for (const aiDay of parsed.days as Array<Record<string, unknown>>) {
      const dayNum = safeInt(aiDay.day, 1, baseline.totalDays, 0);
      const target = baseline.days.find((d) => d.day === dayNum);
      if (!target) continue;
      if (typeof aiDay.title === 'string' && aiDay.title.trim()) {
        target.title = clampText(aiDay.title, 140);
      }
      // Keep confirmed booking & check-in cards, enrich the rest with AI stops
      const fixedStops = target.stops.filter((s) => Boolean(s.bookingId) || s.id.includes('_st_'));
      const aiStops = (Array.isArray(aiDay.stops) ? (aiDay.stops as Array<Record<string, unknown>>) : [])
        .slice(0, 6)
        .map((s, idx) => {
          const slotRaw = clampText(s.slot, 16);
          const slot = (ALLOWED_SLOTS.has(slotRaw) ? slotRaw : 'Afternoon') as 'Morning' | 'Afternoon' | 'Evening' | 'Night';
          const titleText = clampText(s.title, 140) || 'Stop';
          const q = clampText(s.mapQuery, 140) || `${titleText} ${target.region}`;
          return {
            id: `d${dayNum}_s${idx + 1}`,
            slot,
            time: clampText(s.time, 36) || 'Flexible',
            title: titleText,
            desc: clampText(s.desc, 340),
            highlights: (Array.isArray(s.highlights) ? s.highlights : []).map((h) => clampText(h, 120)).filter(Boolean).slice(0, 4),
            maps: [{ label: 'Open in Maps', query: q }],
            est: safeInt(s.est, 0, 5_000_000, 0),
            tags: (Array.isArray(s.tags) ? s.tags : ['cafes']).map((t) => clampText(t, 24).toLowerCase()).filter(Boolean).slice(0, 3),
            ...(s.transitAfter ? { transitAfter: clampText(s.transitAfter, 140) } : {}),
            legId: target.legId,
          };
        });
      const order = { Morning: 0, Afternoon: 1, Evening: 2, Night: 3 };
      target.stops = [...fixedStops, ...aiStops].sort((a, b) => order[a.slot] - order[b.slot]);

      if (Array.isArray(aiDay.checklist)) {
        const extraChecks = aiDay.checklist
          .map((c, idx) => ({ id: `d${dayNum}_ac${idx + 1}`, text: clampText(c, 160) }))
          .filter((c) => Boolean(c.text))
          .slice(0, 4);
        if (extraChecks.length) target.checklist = extraChecks;
      }
    }
  }

  if (Array.isArray(parsed.prePacking) && parsed.prePacking.length) {
    const prePhase = baseline.phaseChecklists.find((p) => p.id === 'pre');
    const packGroup = prePhase?.groups.find((g) => g.id === 'pre_packing');
    if (packGroup) {
      const existingLower = new Set(packGroup.items.map((i) => i.text.toLowerCase()));
      const additions = parsed.prePacking
        .map((t) => clampText(t, 160))
        .filter((t) => t && !existingLower.has(t.toLowerCase()))
        .slice(0, 8)
        .map((t, i) => ({ id: `pk_ai_${i + 1}`, checkType: 'packing' as const, text: t }));
      packGroup.items = [...packGroup.items, ...additions];
    }
  }

  if (Array.isArray(parsed.rules) && parsed.rules.length) {
    baseline.rules = (parsed.rules as Array<Record<string, unknown>>)
      .slice(0, 6)
      .map((r, i) => ({ id: `rule_ai_${i + 1}`, title: clampText(r.title, 80), desc: clampText(r.desc, 240) }))
      .filter((r) => Boolean(r.title && r.desc));
  }

  if (typeof parsed.weatherBackupNote === 'string' && parsed.weatherBackupNote.trim()) {
    baseline.weatherBackupNote = clampText(parsed.weatherBackupNote, 360);
  }

  const finalTrip = sanitizeTripDefinition(baseline);
  return {
    status: 200,
    body: { trip: finalTrip },
  };
}

async function runTextToTrip(ai: GoogleGenAI, reqObj: Record<string, unknown>): Promise<AiHandlerResult> {
  const rawText = clampText(reqObj.text, 12_000);
  if (rawText.length < 15) {
    return { status: 400, body: { error: 'Please paste at least 15 characters describing your trip or itinerary.' } };
  }
  const refDate = isValidIsoDate(reqObj.currentDate) ? reqObj.currentDate : todayIsoDate();
  const offlineFallback = parseTextOnlyTripOffline(rawText, refDate);

  const promptText =
    `Today's reference date: ${refDate}.\n` +
    'Parse the following plain-text trip input (it may be a short freeform trip prompt OR a full day-by-day itinerary) into structured JSON.\n' +
    'Rules:\n' +
    '1. If the input already lists day-by-day stops/places, PRESERVE them accurately in `days` with Morning/Afternoon/Evening/Night slots, times, descriptions, Google Maps search queries, and INR estimates.\n' +
    '2. If the input is a short prompt (e.g., "5 days in Goa for 4 friends, ₹40k"), build a realistic, calm 2–4 stops/day itinerary matching the requested vibes, pace, and budget.\n' +
    '3. Do NOT fabricate missing dates or budget when not mentioned or clearly implied: leave `startDate`/`endDate` as "" and `budgetCap` as 0, and list any omitted fields in `missingFields` (choices: "title", "locations", "startDate", "endDate", "budgetCap", "travelers", "vibes").\n' +
    '4. Extract any confirmed flights/trains/stays/permits mentioned in the text into `bookings`.\n' +
    '5. Provide `travelerNames` if names are explicitly mentioned, otherwise `travelerCount` (0 if not mentioned).\n\n' +
    `--- USER TEXT ---\n${rawText}\n--- END USER TEXT ---`;

  const response = await generateWithRetry(() =>
    ai.models.generateContent({
      model: MODEL_NAME,
      contents: promptText,
      config: {
        systemInstruction:
          'You are an expert travel planner who converts freeform trip notes, WhatsApp itineraries, or short text prompts into structured Trip Pocket Guide JSON. Preserve every user-provided place and timing faithfully, keep costs in INR, and explicitly flag omitted required fields in missingFields instead of guessing.',
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            kind: { type: Type.STRING },
            title: { type: Type.STRING },
            startDate: { type: Type.STRING },
            endDate: { type: Type.STRING },
            durationDays: { type: Type.INTEGER },
            locations: { type: Type.ARRAY, items: { type: Type.STRING } },
            budgetCap: { type: Type.INTEGER },
            travelerCount: { type: Type.INTEGER },
            travelerNames: { type: Type.ARRAY, items: { type: Type.STRING } },
            vibes: { type: Type.ARRAY, items: { type: Type.STRING } },
            pace: { type: Type.STRING },
            mustDos: { type: Type.STRING },
            constraints: { type: Type.STRING },
            bookings: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  type: { type: Type.STRING },
                  label: { type: Type.STRING },
                  from: { type: Type.STRING },
                  to: { type: Type.STRING },
                  destination: { type: Type.STRING },
                  date: { type: Type.STRING },
                  endDate: { type: Type.STRING },
                  startTime: { type: Type.STRING },
                  endTime: { type: Type.STRING },
                  pnr: { type: Type.STRING },
                  cost: { type: Type.INTEGER },
                },
                required: ['type', 'label'],
              },
            },
            days: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  day: { type: Type.INTEGER },
                  title: { type: Type.STRING },
                  stops: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        slot: { type: Type.STRING },
                        time: { type: Type.STRING },
                        title: { type: Type.STRING },
                        desc: { type: Type.STRING },
                        highlights: { type: Type.ARRAY, items: { type: Type.STRING } },
                        mapQuery: { type: Type.STRING },
                        est: { type: Type.INTEGER },
                        tags: { type: Type.ARRAY, items: { type: Type.STRING } },
                      },
                      required: ['slot', 'title'],
                    },
                  },
                  checklist: { type: Type.ARRAY, items: { type: Type.STRING } },
                },
                required: ['day', 'stops'],
              },
            },
            missingFields: { type: Type.ARRAY, items: { type: Type.STRING } },
            summary: { type: Type.STRING },
          },
          required: ['title', 'locations', 'days', 'missingFields', 'summary'],
        },
      },
    })
  );

  const parsed = safeParseJson(response.text);
  const title = clampText(parsed.title, 100) || offlineFallback.title;
  const startDate = isValidIsoDate(parsed.startDate) ? parsed.startDate : offlineFallback.startDate;
  const durationDays = safeInt(parsed.durationDays, 0, 60, offlineFallback.durationDays);
  let endDate = isValidIsoDate(parsed.endDate) ? parsed.endDate : offlineFallback.endDate;
  if (!endDate && startDate && durationDays > 0) {
    endDate = addDaysIso(startDate, durationDays - 1);
  }

  const locations = (Array.isArray(parsed.locations) ? parsed.locations : [])
    .map((l) => clampText(l, 60))
    .filter(Boolean)
    .slice(0, 12);
  const finalLocations = locations.length ? locations : offlineFallback.locations;

  const bookings: BookingItem[] = (Array.isArray(parsed.bookings) ? parsed.bookings : [])
    .slice(0, 40)
    .map((b) => sanitizeBookingItem(b))
    .filter((b): b is BookingItem => Boolean(b));

  const budgetCap = safeInt(parsed.budgetCap, 0, 50_000_000, offlineFallback.budgetCap);

  const names = (Array.isArray(parsed.travelerNames) ? parsed.travelerNames : [])
    .map((n) => clampText(n, 40))
    .filter(Boolean)
    .slice(0, 20);
  const tCount = safeInt(parsed.travelerCount, 0, 20, 0);
  let travelers = offlineFallback.travelers;
  if (names.length >= 1) {
    travelers = names.map((name, idx) => createTraveler(name, idx, { id: idx === 0 ? 'tr_me' : undefined, isGuest: idx > 0 }));
  } else if (tCount >= 1) {
    travelers = Array.from({ length: tCount }, (_, idx) =>
      createTraveler(idx === 0 ? 'Me' : `Traveler ${idx + 1}`, idx, { id: idx === 0 ? 'tr_me' : undefined, isGuest: idx > 0 })
    );
  }

  const allowedVibeSet = new Set(['cafes', 'sunset', 'heritage', 'nature', 'adventure', 'scuba', 'nightlife', 'shopping', 'wellness', 'family']);
  const vibes = (Array.isArray(parsed.vibes) ? parsed.vibes : [])
    .map((v) => clampText(v, 28).toLowerCase())
    .filter((v) => allowedVibeSet.has(v))
    .slice(0, 10);
  const finalVibes = vibes.length ? Array.from(new Set(vibes)) : offlineFallback.vibes;

  const paceRaw = clampText(parsed.pace, 16).toLowerCase();
  const pace: 'relaxed' | 'balanced' | 'packed' | undefined =
    paceRaw === 'relaxed' || paceRaw === 'balanced' || paceRaw === 'packed' ? paceRaw : offlineFallback.pace;

  const importedDays = (Array.isArray(parsed.days) ? (parsed.days as Array<Record<string, unknown>>) : [])
    .slice(0, 60)
    .map((d) => {
      const dayNum = safeInt(d.day, 1, 60, 0);
      if (!dayNum) return null;
      const stops = (Array.isArray(d.stops) ? (d.stops as Array<Record<string, unknown>>) : [])
        .slice(0, 8)
        .map((s, idx) => {
          const slotRaw = clampText(s.slot, 16);
          const slot = (ALLOWED_SLOTS.has(slotRaw) ? slotRaw : 'Afternoon') as 'Morning' | 'Afternoon' | 'Evening' | 'Night';
          const stTitle = clampText(s.title, 140) || 'Stop';
          const q = clampText(s.mapQuery, 140) || `${stTitle} ${finalLocations[0] || ''}`.trim();
          return {
            id: `d${dayNum}_ai_${idx + 1}`,
            slot,
            time: clampText(s.time, 36) || 'Flexible',
            title: stTitle,
            desc: clampText(s.desc, 340),
            highlights: (Array.isArray(s.highlights) ? s.highlights : []).map((h) => clampText(h, 120)).filter(Boolean).slice(0, 4),
            maps: [{ label: 'Open in Maps', query: q }],
            est: safeInt(s.est, 0, 5_000_000, 0),
            tags: (Array.isArray(s.tags) ? s.tags : finalVibes.slice(0, 1)).map((t) => clampText(t, 24).toLowerCase()).filter(Boolean).slice(0, 3),
          };
        });
      const checklist = (Array.isArray(d.checklist) ? d.checklist : []).map((c) => clampText(c, 160)).filter(Boolean).slice(0, 6);
      return {
        day: dayNum,
        ...(clampText(d.title, 140) ? { title: clampText(d.title, 140) } : {}),
        stops,
        ...(checklist.length ? { checklist } : {}),
      };
    })
    .filter((d): d is NonNullable<typeof d> => Boolean(d));

  const missingSet = new Set<string>();
  for (const mf of Array.isArray(parsed.missingFields) ? parsed.missingFields : []) {
    const clean = clampText(mf, 24);
    if (['title', 'locations', 'startDate', 'endDate', 'budgetCap', 'travelers', 'vibes'].includes(clean)) {
      missingSet.add(clean);
    }
  }
  if (!title) missingSet.add('title');
  if (!finalLocations.length) missingSet.add('locations');
  if (!startDate) missingSet.add('startDate');
  if (!endDate) missingSet.add('endDate');
  if (budgetCap < 1000) missingSet.add('budgetCap');
  if (!travelers.length) missingSet.add('travelers');
  if (!finalVibes.length) missingSet.add('vibes');

  return {
    status: 200,
    body: {
      parsed: {
        kind: parsed.kind === 'structured_itinerary' ? 'structured_itinerary' : offlineFallback.kind,
        title,
        startDate,
        endDate,
        durationDays: Math.max(durationDays, importedDays.reduce((m, d) => Math.max(m, d.day), 0)),
        locations: finalLocations,
        bookings: bookings.length ? bookings : offlineFallback.bookings,
        budgetCap,
        travelers,
        vibes: finalVibes,
        ...(pace ? { pace } : {}),
        mustDos: clampText(parsed.mustDos, 1200) || offlineFallback.mustDos,
        constraints: clampText(parsed.constraints, 800) || offlineFallback.constraints,
        perLegNotes: {},
        importedDays: importedDays.length ? importedDays : offlineFallback.importedDays,
        missingFields: Array.from(missingSet),
        summary: clampText(parsed.summary, 280) || offlineFallback.summary,
        source: 'ai',
      },
    },
  };
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('Request body exceeds maximum allowed size (5 MB).');
    this.name = 'PayloadTooLargeError';
  }
}

async function readRequestBody(req: VercelLikeRequest): Promise<unknown> {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body, 'utf8') > MAX_REQUEST_BODY_BYTES) {
        throw new PayloadTooLargeError();
      }
      return JSON.parse(req.body);
    }
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(req.body)) {
      if (req.body.byteLength > MAX_REQUEST_BODY_BYTES) {
        throw new PayloadTooLargeError();
      }
      return JSON.parse(req.body.toString('utf8'));
    }
    return req.body;
  }

  if (typeof req[Symbol.asyncIterator] === 'function') {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req as AsyncIterable<Uint8Array | string>) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
      totalBytes += buf.byteLength;
      if (totalBytes > MAX_REQUEST_BODY_BYTES) {
        throw new PayloadTooLargeError();
      }
      chunks.push(buf);
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    return raw ? JSON.parse(raw) : {};
  }

  return {};
}

function logAiEvent(
  level: 'info' | 'warn' | 'error',
  fields: { mode: string; status: number; outcome: string; durationMs: number; reason?: string }
): void {
  const payload = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    event: 'ai_request',
    mode: fields.mode,
    status: fields.status,
    outcome: fields.outcome,
    durationMs: Math.round(fields.durationMs),
    ...(fields.reason ? { reason: fields.reason } : {}),
  });
  if (level === 'error') console.error(payload);
  else if (level === 'warn') console.warn(payload);
  else console.log(payload);
}

function recordAiMetrics(mode: string, status: number, outcome: string, durationMs: number): void {
  const safeMode = ALLOWED_MODES.has(mode) ? mode : 'other';
  metric('ai.request', 1, {
    mode: safeMode,
    outcome,
    status_class: `${Math.floor(status / 100)}xx`,
  });
  metric('ai.duration_ms', Math.max(0, Math.round(durationMs)), {
    mode: safeMode,
    outcome,
  });
}

export interface AiHandlerDeps {
  verifyIdToken?: (token: string, projectId: string) => Promise<{ uid: string } | null>;
}

export default async function handler(
  req: VercelLikeRequest,
  res: VercelLikeResponse,
  deps: AiHandlerDeps = {}
): Promise<void> {
  const startedAt = performance.now();

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ error: 'Method not allowed. Use POST.' });
    return;
  }

  if (!isOriginAllowed(req.headers)) {
    const durationMs = performance.now() - startedAt;
    recordAiMetrics('other', 403, 'origin_blocked', durationMs);
    logAiEvent('warn', { mode: 'other', status: 403, outcome: 'origin_blocked', durationMs });
    res.status(403).json({ error: 'Cross-site requests are not allowed.' });
    return;
  }

  const clientIp = getHeaderIp(req.headers) || String(req.socket?.remoteAddress || 'unknown');
  if (isAiRateLimited(clientIp)) {
    const durationMs = performance.now() - startedAt;
    recordAiMetrics('other', 429, 'rate_limited', durationMs);
    logAiEvent('warn', { mode: 'other', status: 429, outcome: 'rate_limited', durationMs });
    res.status(429).json({ error: 'Too many requests in a minute — please pause briefly and try again.' });
    return;
  }

  let mode = 'other';
  try {
    let body: unknown;
    try {
      body = await readRequestBody(req);
    } catch (err) {
      const durationMs = performance.now() - startedAt;
      if (err instanceof PayloadTooLargeError) {
        recordAiMetrics('other', 413, 'payload_too_large', durationMs);
        logAiEvent('warn', { mode: 'other', status: 413, outcome: 'payload_too_large', durationMs });
        res.status(413).json({ error: err.message });
        return;
      }
      recordAiMetrics('other', 400, 'invalid_json', durationMs);
      logAiEvent('warn', { mode: 'other', status: 400, outcome: 'invalid_json', durationMs });
      res.status(400).json({ error: 'Malformed JSON body.' });
      return;
    }

    if (body && typeof body === 'object' && !Array.isArray(body)) {
      const rawMode = clampText((body as Record<string, unknown>).mode, 32);
      if (ALLOWED_MODES.has(rawMode)) mode = rawMode;
    }

    const bearer = extractBearerToken(req.headers);
    if (!bearer) {
      const durationMs = performance.now() - startedAt;
      recordAiMetrics(mode, 401, 'auth_missing', durationMs);
      logAiEvent('warn', { mode, status: 401, outcome: 'auth_missing', durationMs });
      res.status(401).json({ error: 'Sign in with Google to use AI features.' });
      return;
    }

    const projectId = String(process.env.FIREBASE_PROJECT_ID || DEFAULT_PROJECT_ID).trim();
    const verifier =
      deps.verifyIdToken ||
      (async (tok: string, pid: string) => {
        const { verifyFirebaseGoogleIdToken } = await import('./invite-email.ts');
        return verifyFirebaseGoogleIdToken(tok, pid);
      });
    const verified = await verifier(bearer, projectId);
    if (!verified?.uid) {
      const durationMs = performance.now() - startedAt;
      recordAiMetrics(mode, 401, 'auth_invalid', durationMs);
      logAiEvent('warn', { mode, status: 401, outcome: 'auth_invalid', durationMs });
      res.status(401).json({ error: 'Invalid or expired Google session — please sign in again.' });
      return;
    }

    if (isAiUidRateLimited(verified.uid)) {
      const durationMs = performance.now() - startedAt;
      recordAiMetrics(mode, 429, 'rate_limited_uid', durationMs);
      logAiEvent('warn', { mode, status: 429, outcome: 'rate_limited_uid', durationMs });
      res.status(429).json({ error: 'Too many requests in a minute — please pause briefly and try again.' });
      return;
    }

    const result = await handleAiRequest(body);
    const durationMs = performance.now() - startedAt;
    const outcome =
      result.status >= 200 && result.status < 300
        ? 'success'
        : result.status === 429
          ? 'upstream_rate_limited'
          : result.status === 503
            ? 'unconfigured'
            : result.status >= 500
              ? 'server_error'
              : 'client_error';
    recordAiMetrics(mode, result.status, outcome, durationMs);
    logAiEvent(result.status >= 500 ? 'error' : result.status >= 400 ? 'warn' : 'info', {
      mode,
      status: result.status,
      outcome,
      durationMs,
    });
    res.status(result.status).json(result.body);
  } catch (err) {
    const durationMs = performance.now() - startedAt;
    recordAiMetrics(mode, 502, 'unhandled_exception', durationMs);
    logAiEvent('error', {
      mode,
      status: 502,
      outcome: 'unhandled_exception',
      durationMs,
      reason: err instanceof Error ? err.name : 'Error',
    });
    res.status(502).json({
      error: 'Temporary server error while processing request. Please try again shortly.',
    });
  }
}
