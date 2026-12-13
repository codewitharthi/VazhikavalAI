import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const CHENNAI_CENTER = { lat: 13.0827, lon: 80.2707 };
const CHENNAI_VIEWBOX = '79.88,13.38,80.38,12.68'; // west,north,east,south
const USER_AGENT = 'VazhikavalAI-ChennaiNav/1.0 (https://vazhikaval.local)';

interface CacheEntry<T> {
  expiresAt: number;
  data: T;
}

const geocodeCache = new Map<string, CacheEntry<unknown>>();
const reverseCache = new Map<string, CacheEntry<unknown>>();
const routeCache = new Map<string, CacheEntry<unknown>>();
const weatherCache = new Map<string, CacheEntry<unknown>>();

const CACHE_TTL_MS = 15 * 60 * 1000;
const WEATHER_TTL_MS = 5 * 60 * 1000;

let lastNominatimCall = 0;

async function throttleNominatim(): Promise<void> {
  const now = Date.now();
  const elapsed = now - lastNominatimCall;
  if (elapsed < 350) {
    await new Promise((resolve) => setTimeout(resolve, 350 - elapsed));
  }
  lastNominatimCall = Date.now();
}

function getCached<T>(cache: Map<string, CacheEntry<unknown>>, key: string): T | null {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return null;
  }
  return entry.data as T;
}

function setCached<T>(cache: Map<string, CacheEntry<unknown>>, key: string, data: T, ttlMs = CACHE_TTL_MS): void {
  if (cache.size > 400) {
    const firstKey = cache.keys().next().value;
    if (firstKey) cache.delete(firstKey);
  }
  cache.set(key, { expiresAt: Date.now() + ttlMs, data });
}

function isInGreaterChennai(lat: number, lon: number): boolean {
  return lat >= 12.60 && lat <= 13.48 && lon >= 79.75 && lon <= 80.42;
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function expandChennaiQuery(raw: string): string {
  const q = raw.trim();
  const lower = q.toLowerCase();
  if (lower === 'omr') return 'Old Mahabalipuram Road, Chennai';
  if (lower === 'ecr') return 'East Coast Road, Chennai';
  if (lower === 't nagar' || lower === 't. nagar') return 'Thyagaraya Nagar, Chennai';
  if (lower === 'chennai central') return 'Puratchi Thalaivar Dr. M.G. Ramachandran Central Railway Station, Chennai';
  if (lower === 'airport' || lower === 'chennai airport') return 'Chennai International Airport';
  return q;
}

interface NormalizedPlace {
  id: string;
  name: string;
  displayName: string;
  locality: string;
  lat: number;
  lon: number;
  type: string;
  category: string;
  source: 'nominatim' | 'photon';
}

interface NominatimItem {
  place_id?: number;
  osm_id?: number;
  lat: string;
  lon: string;
  display_name: string;
  name?: string;
  type?: string;
  class?: string;
  address?: Record<string, string | undefined>;
}

interface PhotonFeature {
  geometry?: { coordinates?: [number, number] };
  properties?: {
    osm_id?: number;
    name?: string;
    street?: string;
    housenumber?: string;
    district?: string;
    suburb?: string;
    locality?: string;
    city?: string;
    county?: string;
    state?: string;
    country?: string;
    osm_value?: string;
    osm_key?: string;
  };
}

function formatNominatimLocality(item: NominatimItem): string {
  const addr = item.address || {};
  const parts = [
    addr.road,
    addr.neighbourhood || addr.suburb || addr.city_district,
    addr.city || addr.town || addr.village || addr.state_district,
    addr.postcode,
  ].filter(Boolean);
  if (parts.length > 0) return parts.join(', ');
  return item.display_name;
}

function normalizeNominatim(items: NominatimItem[]): NormalizedPlace[] {
  return items
    .map((item): NormalizedPlace | null => {
      const lat = Number(item.lat);
      const lon = Number(item.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
      const primaryName =
        item.name?.trim() ||
        item.display_name.split(',')[0]?.trim() ||
        'Chennai Location';
      return {
        id: `nom-${item.place_id ?? item.osm_id ?? `${lat.toFixed(5)}-${lon.toFixed(5)}`}`,
        name: primaryName,
        displayName: item.display_name,
        locality: formatNominatimLocality(item),
        lat,
        lon,
        type: item.type || 'place',
        category: item.class || 'place',
        source: 'nominatim' as const,
      };
    })
    .filter((item): item is NormalizedPlace => item !== null);
}

function normalizePhoton(features: PhotonFeature[]): NormalizedPlace[] {
  return features
    .map((f, idx): NormalizedPlace | null => {
      const coords = f.geometry?.coordinates;
      const p = f.properties || {};
      if (!coords || coords.length < 2) return null;
      const lon = Number(coords[0]);
      const lat = Number(coords[1]);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
      const nameParts = [p.name, p.street].filter(Boolean);
      const primaryName = p.name || p.street || p.suburb || p.locality || 'Chennai Location';
      const localityParts = [
        p.street && p.street !== primaryName ? p.street : undefined,
        p.suburb || p.district || p.locality,
        p.city || p.county || 'Chennai',
        p.state || 'Tamil Nadu',
      ].filter(Boolean);
      const displayParts = Array.from(new Set([primaryName, ...localityParts]));
      return {
        id: `pho-${p.osm_id ?? idx}-${lat.toFixed(5)}-${lon.toFixed(5)}`,
        name: nameParts.length > 0 ? primaryName : 'Chennai Location',
        displayName: displayParts.join(', '),
        locality: localityParts.join(', ') || 'Chennai, Tamil Nadu',
        lat,
        lon,
        type: p.osm_value || 'place',
        category: p.osm_key || 'place',
        source: 'photon' as const,
      };
    })
    .filter((item): item is NormalizedPlace => item !== null);
}

async function fetchNominatimSearch(queryText: string, bounded: boolean): Promise<NormalizedPlace[]> {
  await throttleNominatim();
  const params = new URLSearchParams({
    q: queryText,
    format: 'jsonv2',
    addressdetails: '1',
    namedetails: '1',
    countrycodes: 'in',
    viewbox: CHENNAI_VIEWBOX,
    bounded: bounded ? '1' : '0',
    limit: '8',
  });
  const url = `https://nominatim.openstreetmap.org/search?${params.toString()}`;
  const resp = await fetch(url, {
    headers: {
      'User-Agent': USER_AGENT,
      'Accept-Language': 'en-IN,en;q=0.9',
    },
    signal: AbortSignal.timeout(7000),
  });
  if (!resp.ok) {
    throw new Error(`Nominatim responded with ${resp.status}`);
  }
  const json = (await resp.json()) as NominatimItem[];
  return normalizeNominatim(json);
}

async function fetchPhotonSearch(queryText: string): Promise<NormalizedPlace[]> {
  const params = new URLSearchParams({
    q: queryText,
    lat: String(CHENNAI_CENTER.lat),
    lon: String(CHENNAI_CENTER.lon),
    limit: '8',
    lang: 'en',
  });
  const url = `https://photon.komoot.io/api/?${params.toString()}`;
  const resp = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(6000),
  });
  if (!resp.ok) {
    throw new Error(`Photon responded with ${resp.status}`);
  }
  const json = (await resp.json()) as { features?: PhotonFeature[] };
  return normalizePhoton(json.features || []);
}

function scorePlaceMatch(place: NormalizedPlace, rawQuery: string, expandedQuery: string): number {
  const qClean = rawQuery
    .toLowerCase()
    .replace(/,\s*(chennai|tamil\s*nadu|india)\b/gi, '')
    .trim();
  const expClean = expandedQuery
    .toLowerCase()
    .replace(/,\s*(chennai|tamil\s*nadu|india)\b/gi, '')
    .trim();
  const nameLower = place.name.toLowerCase().trim();
  const displayLower = place.displayName.toLowerCase();

  let score = 0;

  if (isInGreaterChennai(place.lat, place.lon)) {
    score += 200;
  }

  // Exact / prefix / substring name match
  if (nameLower === qClean || nameLower === expClean) {
    score += 140;
  } else if (nameLower.startsWith(qClean) || nameLower.startsWith(expClean)) {
    score += 95;
  } else if (nameLower.includes(qClean) || nameLower.includes(expClean)) {
    score += 65;
  } else {
    // Check token overlap (e.g. "Tambaram Railway Station" vs "Tambaram")
    const tokens = qClean.split(/[\s,]+/).filter((t) => t.length >= 3);
    const matchedTokens = tokens.filter((t) => nameLower.includes(t));
    if (tokens.length > 0 && matchedTokens.length === tokens.length) {
      score += 80;
    } else if (matchedTokens.length > 0) {
      score += matchedTokens.length * 22;
    } else if (displayLower.includes(qClean)) {
      score += 15;
    }
  }

  // Prefer actual neighbourhoods, suburbs, towns, stations, colleges, hospitals over random shops/highways
  const localityTypes = new Set([
    'suburb',
    'neighbourhood',
    'quarter',
    'town',
    'village',
    'city_district',
    'residential',
    'station',
    'halt',
    'bus_station',
    'aerodrome',
    'university',
    'college',
    'hospital',
  ]);
  if (localityTypes.has(place.type)) {
    score += 35;
  } else if (place.category === 'boundary' || place.category === 'place' || place.category === 'railway') {
    score += 20;
  } else if (place.category === 'highway' && !/road|salai|omr|ecr|expressway|street|lane|avenue/i.test(qClean)) {
    score -= 15;
  }

  if (place.source === 'nominatim') {
    score += 10;
  }

  // Small proximity tie-breaker only
  const distKm = haversineKm(place.lat, place.lon, CHENNAI_CENTER.lat, CHENNAI_CENTER.lon);
  score -= Math.min(12, distKm * 0.25);

  return score;
}

function deduplicateAndRankChennai(
  places: NormalizedPlace[],
  rawQuery: string,
  expandedQuery: string,
): NormalizedPlace[] {
  const seen = new Set<string>();
  const unique: NormalizedPlace[] = [];
  for (const p of places) {
    const bucketKey = `${p.name.toLowerCase().slice(0, 28)}-${p.lat.toFixed(3)}-${p.lon.toFixed(3)}`;
    if (!seen.has(bucketKey)) {
      seen.add(bucketKey);
      unique.push(p);
    }
  }
  const inChennai = unique.filter((p) => isInGreaterChennai(p.lat, p.lon));
  const pool = inChennai.length > 0 ? inChennai : unique;
  return pool
    .sort(
      (a, b) =>
        scorePlaceMatch(b, rawQuery, expandedQuery) -
        scorePlaceMatch(a, rawQuery, expandedQuery),
    )
    .slice(0, 8);
}

async function createServer() {
  const app = express();
  app.use(express.json());

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', service: 'VazhikavalAI' });
  });

  // Geocode endpoint with Chennai bias + multi-provider fallback (Nominatim + Photon)
  app.get('/api/geocode', async (req, res) => {
    const rawQ = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (rawQ.length < 2 || rawQ.length > 160) {
      res.status(400).json({ error: 'Search query must be between 2 and 160 characters.' });
      return;
    }

    const cacheKey = rawQ.toLowerCase();
    const cached = getCached<NormalizedPlace[]>(geocodeCache, cacheKey);
    if (cached) {
      res.json({ results: cached, cached: true });
      return;
    }

    const expanded = expandChennaiQuery(rawQ);
    const hasChennaiMention = /chennai|tamil\s*nadu|600\d{3}/i.test(expanded);
    const chennaiBiased = hasChennaiMention ? expanded : `${expanded}, Chennai`;

    try {
      let combined: NormalizedPlace[] = [];

      // Primary: Nominatim bounded to Greater Chennai
      try {
        const nomBounded = await fetchNominatimSearch(chennaiBiased, true);
        combined.push(...nomBounded);
      } catch {
        // Continue to fallbacks if Nominatim times out or rate-limits
      }

      // If few results or specific comma-separated landmark like "Meenakshi Sundararajan Engineering College, Kodambakkam"
      if (combined.length < 3) {
        try {
          const phoResults = await fetchPhotonSearch(chennaiBiased);
          combined.push(...phoResults);
        } catch {
          // Ignore Photon error if Nominatim succeeded
        }
      }

      // If still empty and query contains comma, try primary place segment + Chennai
      if (combined.length === 0 && rawQ.includes(',')) {
        const firstPart = rawQ.split(',')[0].trim();
        if (firstPart.length >= 2) {
          try {
            const retryPho = await fetchPhotonSearch(`${firstPart}, Chennai`);
            combined.push(...retryPho);
          } catch {
            // ignore
          }
          if (combined.length === 0) {
            try {
              const retryNom = await fetchNominatimSearch(`${firstPart}, Chennai`, true);
              combined.push(...retryNom);
            } catch {
              // ignore
            }
          }
        }
      }

      // Final unbounded Nominatim fallback biased by viewbox
      if (combined.length === 0) {
        try {
          const nomUnbounded = await fetchNominatimSearch(rawQ, false);
          combined.push(...nomUnbounded);
        } catch {
          // ignore
        }
      }

      const ranked = deduplicateAndRankChennai(combined, rawQ, expanded);
      if (ranked.length > 0) {
        setCached(geocodeCache, cacheKey, ranked);
      }
      res.json({ results: ranked });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to reach geocoding service.',
        results: [],
      });
    }
  });

  // Reverse geocoding endpoint for GPS and map clicks
  app.get('/api/reverse', async (req, res) => {
    const lat = Number(req.query.lat);
    const lon = Number(req.query.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      res.status(400).json({ error: 'Valid latitude and longitude coordinates are required.' });
      return;
    }

    const cacheKey = `${lat.toFixed(5)},${lon.toFixed(5)}`;
    const cached = getCached<NormalizedPlace>(reverseCache, cacheKey);
    if (cached) {
      res.json({ place: cached });
      return;
    }

    try {
      await throttleNominatim();
      const params = new URLSearchParams({
        lat: String(lat),
        lon: String(lon),
        format: 'jsonv2',
        addressdetails: '1',
        zoom: '18',
      });
      const resp = await fetch(`https://nominatim.openstreetmap.org/reverse?${params.toString()}`, {
        headers: {
          'User-Agent': USER_AGENT,
          'Accept-Language': 'en-IN,en;q=0.9',
        },
        signal: AbortSignal.timeout(7000),
      });

      if (resp.ok) {
        const item = (await resp.json()) as NominatimItem & { error?: string };
        if (!item.error && item.display_name) {
          const primaryName =
            item.name?.trim() ||
            item.address?.road ||
            item.address?.suburb ||
            item.display_name.split(',')[0]?.trim() ||
            `Selected Pin (${lat.toFixed(4)}, ${lon.toFixed(4)})`;
          const place: NormalizedPlace = {
            id: `rev-${cacheKey}`,
            name: primaryName,
            displayName: item.display_name,
            locality: formatNominatimLocality(item),
            lat,
            lon,
            type: item.type || 'pin',
            category: item.class || 'pin',
            source: 'nominatim',
          };
          setCached(reverseCache, cacheKey, place);
          res.json({ place });
          return;
        }
      }
    } catch {
      // Fall back to Photon reverse
    }

    try {
      const phoResp = await fetch(
        `https://photon.komoot.io/reverse?lat=${encodeURIComponent(String(lat))}&lon=${encodeURIComponent(String(lon))}`,
        {
          headers: { 'User-Agent': USER_AGENT },
          signal: AbortSignal.timeout(5000),
        },
      );
      if (phoResp.ok) {
        const json = (await phoResp.json()) as { features?: PhotonFeature[] };
        const normalized = normalizePhoton(json.features || []);
        if (normalized.length > 0) {
          setCached(reverseCache, cacheKey, normalized[0]);
          res.json({ place: normalized[0] });
          return;
        }
      }
    } catch {
      // Fallback coordinate label
    }

    const fallbackPlace: NormalizedPlace = {
      id: `pin-${cacheKey}`,
      name: `Chennai Location (${lat.toFixed(4)}, ${lon.toFixed(4)})`,
      displayName: `Coordinates ${lat.toFixed(5)}, ${lon.toFixed(5)}, Chennai`,
      locality: 'Chennai, Tamil Nadu',
      lat,
      lon,
      type: 'coordinate',
      category: 'pin',
      source: 'nominatim',
    };
    res.json({ place: fallbackPlace });
  });

  // Real road routing via OSRM
  app.get('/api/route', async (req, res) => {
    const startLat = Number(req.query.startLat);
    const startLon = Number(req.query.startLon);
    const endLat = Number(req.query.endLat);
    const endLon = Number(req.query.endLon);

    if (
      !Number.isFinite(startLat) ||
      !Number.isFinite(startLon) ||
      !Number.isFinite(endLat) ||
      !Number.isFinite(endLon) ||
      startLat < -90 ||
      startLat > 90 ||
      endLat < -90 ||
      endLat > 90 ||
      startLon < -180 ||
      startLon > 180 ||
      endLon < -180 ||
      endLon > 180
    ) {
      res.status(400).json({ error: 'Invalid start or destination coordinates.' });
      return;
    }

    if (haversineKm(startLat, startLon, endLat, endLon) < 0.05) {
      res.status(400).json({ error: 'Source and destination are virtually identical. Choose locations at least 50 meters apart.' });
      return;
    }

    const cacheKey = `${startLat.toFixed(5)},${startLon.toFixed(5)}->${endLat.toFixed(5)},${endLon.toFixed(5)}`;
    const cached = getCached<{ routes: unknown[] }>(routeCache, cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }

    try {
      const osrmUrl =
        `https://router.project-osrm.org/route/v1/driving/` +
        `${startLon},${startLat};${endLon},${endLat}` +
        `?overview=full&geometries=geojson&alternatives=3&steps=true&annotations=true`;

      const resp = await fetch(osrmUrl, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(10000),
      });

      if (!resp.ok) {
        res.status(502).json({ error: `Routing service returned status ${resp.status}.` });
        return;
      }

      const data = (await resp.json()) as {
        code: string;
        message?: string;
        routes?: Array<{
          distance: number;
          duration: number;
          geometry: { coordinates: [number, number][] };
          legs: Array<{
            summary?: string;
            distance: number;
            duration: number;
            steps?: Array<{
              name?: string;
              ref?: string;
              distance: number;
              duration: number;
              mode?: string;
              maneuver?: {
                type?: string;
                modifier?: string;
                location?: [number, number];
              };
              intersections?: Array<{
                classes?: string[];
                bearings?: number[];
              }>;
            }>;
            annotation?: {
              speed?: number[];
            };
          }>;
        }>;
      };

      if (data.code !== 'Ok' || !data.routes || data.routes.length === 0) {
        res.status(404).json({
          error: data.message || 'No drivable road route found between these two locations.',
        });
        return;
      }

      const normalizedRoutes = data.routes.slice(0, 3).map((route, index) => {
        const leg = route.legs[0];
        const coordsLatLng: [number, number][] = route.geometry.coordinates.map(([lon, lat]) => [lat, lon]);
        const steps = (leg?.steps || []).map((s) => ({
          name: s.name || '',
          ref: s.ref || '',
          distanceMeters: s.distance || 0,
          durationSeconds: s.duration || 0,
          maneuverType: s.maneuver?.type || 'turn',
          maneuverModifier: s.maneuver?.modifier || '',
          intersectionCount: s.intersections?.length || 1,
          classes: Array.from(
            new Set((s.intersections || []).flatMap((inter) => inter.classes || [])),
          ),
        }));

        const speeds = leg?.annotation?.speed || [];
        const validSpeeds = speeds.filter((sp) => Number.isFinite(sp) && sp > 0);
        const avgSpeedKmh =
          validSpeeds.length > 0
            ? (validSpeeds.reduce((acc, v) => acc + v, 0) / validSpeeds.length) * 3.6
            : route.duration > 0
              ? (route.distance / route.duration) * 3.6
              : 25;

        return {
          rawIndex: index,
          distanceMeters: route.distance,
          durationSeconds: route.duration,
          summary: leg?.summary || '',
          coordinates: coordsLatLng,
          steps,
          avgSpeedKmh: Number(avgSpeedKmh.toFixed(1)),
        };
      });

      const payload = { routes: normalizedRoutes };
      setCached(routeCache, cacheKey, payload);
      res.json(payload);
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to calculate route via OSRM.',
      });
    }
  });

  // Live weather & daylight conditions via Open-Meteo
  app.get('/api/weather', async (req, res) => {
    const lat = Number(req.query.lat) || CHENNAI_CENTER.lat;
    const lon = Number(req.query.lon) || CHENNAI_CENTER.lon;
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      res.status(400).json({ error: 'Invalid coordinates for weather lookup.' });
      return;
    }

    const cacheKey = `${lat.toFixed(2)},${lon.toFixed(2)}`;
    const cached = getCached<unknown>(weatherCache, cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }

    try {
      const url =
        `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(String(lat))}` +
        `&longitude=${encodeURIComponent(String(lon))}` +
        `&current=temperature_2m,relative_humidity_2m,precipitation,rain,weather_code,wind_speed_10m,visibility,is_day` +
        `&timezone=Asia%2FKolkata`;

      const resp = await fetch(url, { signal: AbortSignal.timeout(6000) });
      if (!resp.ok) {
        throw new Error(`Weather API responded with ${resp.status}`);
      }
      const data = (await resp.json()) as {
        current?: {
          time?: string;
          temperature_2m?: number;
          relative_humidity_2m?: number;
          precipitation?: number;
          rain?: number;
          weather_code?: number;
          wind_speed_10m?: number;
          visibility?: number;
          is_day?: number;
        };
      };

      const current = data.current || {};
      const payload = {
        available: true,
        source: 'Open-Meteo Live Weather',
        temperatureC: current.temperature_2m ?? 30,
        humidityPct: current.relative_humidity_2m ?? 70,
        precipitationMm: current.precipitation ?? 0,
        rainMm: current.rain ?? 0,
        weatherCode: current.weather_code ?? 0,
        windSpeedKmh: current.wind_speed_10m ?? 12,
        visibilityMeters: current.visibility ?? 10000,
        isDay: current.is_day === 1,
        observedAt: current.time ?? new Date().toISOString(),
      };
      setCached(weatherCache, cacheKey, payload, WEATHER_TTL_MS);
      res.json(payload);
    } catch {
      // Graceful fallback clearly labeled as estimated
      const istHour = Number(
        new Intl.DateTimeFormat('en-US', {
          timeZone: 'Asia/Kolkata',
          hour: 'numeric',
          hour12: false,
        }).format(new Date()),
      );
      res.json({
        available: false,
        source: 'Estimated (Weather service unavailable)',
        temperatureC: 31,
        humidityPct: 72,
        precipitationMm: 0,
        rainMm: 0,
        weatherCode: 1,
        windSpeedKmh: 11,
        visibilityMeters: 10000,
        isDay: istHour >= 6 && istHour < 18,
        observedAt: new Date().toISOString(),
      });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`VazhikavalAI server listening on http://localhost:${PORT}`);
  });
}

createServer().catch((err) => {
  console.error('Failed to start VazhikavalAI server:', err);
  process.exit(1);
});
