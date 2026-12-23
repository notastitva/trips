export interface EnrichedWeatherSnapshot {
  temp: number;
  wind: number;
  tempMin?: number;
  tempMax?: number;
  rainProb?: number;
  uvMax?: number;
  sunset?: string;
  waveHeightMax?: number;
  seaCaution?: boolean;
  fetchedAt: number;
}

export function formatSunsetTime(isoLocal: unknown): string | undefined {
  if (typeof isoLocal !== 'string' || !isoLocal.includes('T')) return undefined;
  const part = isoLocal.split('T')[1];
  const match = part?.match(/^(\d{2}:\d{2})/);
  return match ? match[1] : undefined;
}

export function parseForecastPayload(
  forecastJson: Record<string, unknown> | null | undefined,
  marineJson?: Record<string, unknown> | null,
  nowMs = Date.now()
): EnrichedWeatherSnapshot | null {
  if (!forecastJson || typeof forecastJson !== 'object') return null;
  const current = forecastJson.current as Record<string, unknown> | undefined;
  if (!current || typeof current.temperature_2m !== 'number' || !Number.isFinite(current.temperature_2m)) {
    return null;
  }

  const snap: EnrichedWeatherSnapshot = {
    temp: Math.round(current.temperature_2m),
    wind: Math.round(Number(current.wind_speed_10m) || 0),
    fetchedAt: nowMs,
  };

  const daily = forecastJson.daily as Record<string, unknown[]> | undefined;
  if (daily && typeof daily === 'object') {
    const tMin = daily.temperature_2m_min?.[0];
    const tMax = daily.temperature_2m_max?.[0];
    const rain = daily.precipitation_probability_max?.[0];
    const uv = daily.uv_index_max?.[0];
    const sunsetRaw = daily.sunset?.[0];

    if (typeof tMin === 'number' && Number.isFinite(tMin)) snap.tempMin = Math.round(tMin);
    if (typeof tMax === 'number' && Number.isFinite(tMax)) snap.tempMax = Math.round(tMax);
    if (typeof rain === 'number' && Number.isFinite(rain)) snap.rainProb = Math.round(rain);
    if (typeof uv === 'number' && Number.isFinite(uv)) snap.uvMax = Math.round(uv);
    const sunsetFormatted = formatSunsetTime(sunsetRaw);
    if (sunsetFormatted) snap.sunset = sunsetFormatted;
  }

  const marineDaily = marineJson?.daily as Record<string, unknown[]> | undefined;
  const wave = marineDaily?.wave_height_max?.[0];
  if (typeof wave === 'number' && Number.isFinite(wave)) {
    snap.waveHeightMax = Math.round(wave * 10) / 10;
    snap.seaCaution = snap.waveHeightMax >= 1.5 || snap.wind >= 28;
  } else if (snap.wind >= 30) {
    snap.seaCaution = true;
  }

  return snap;
}

export function buildForecastSummaryText(label: string, snap: EnrichedWeatherSnapshot): string {
  const parts = [`${label} ${snap.temp}°C`];
  if (snap.wind > 0) parts.push(`${snap.wind} km/h`);
  if (snap.sunset) parts.push(`Sunset ${snap.sunset}`);
  return parts.join(' · ');
}

export interface GeocodedCoords {
  lat: number;
  lon: number;
  resolvedName: string;
}

export async function geocodeLocation(placeName: string): Promise<GeocodedCoords | null> {
  const q = String(placeName || '').trim();
  if (!q || typeof fetch !== 'function') return null;
  try {
    const url =
      'https://geocoding-api.open-meteo.com/v1/search?name=' +
      encodeURIComponent(q) +
      '&count=1&language=en&format=json';
    const res = await fetch(url);
    if (!res.ok) return null;
    const json = (await res.json()) as {
      results?: Array<{ latitude?: number; longitude?: number; name?: string }>;
    };
    const hit = json.results?.[0];
    if (!hit || typeof hit.latitude !== 'number' || typeof hit.longitude !== 'number') {
      return null;
    }
    return {
      lat: Math.round(hit.latitude * 1000) / 1000,
      lon: Math.round(hit.longitude * 1000) / 1000,
      resolvedName: hit.name || q,
    };
  } catch {
    return null;
  }
}
