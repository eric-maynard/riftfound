import type { ScrapedEvent } from './database.js';
import { sanitizeScrapedEvent, sanitizeStoreInfo } from './sanitize.js';
import { SOURCE_UVS } from './merge.js';

const API_BASE = 'https://api.cloudflare.riftbound.uvsgames.com/hydraproxy/api/v2';
const PAGE_SIZE = 250; // API caps at 250 regardless of requested size
const DAYS_FORWARD = 90; // Only fetch events within 90 days

// API response types
export interface ApiStore {
  id: number;
  name: string;
  full_address: string;
  city: string;
  state: string;
  country: string;
  latitude: number;
  longitude: number;
  website: string | null;
  email: string | null;
}

export interface ApiEvent {
  id: number;
  name: string;
  description: string | null;
  start_datetime: string;
  end_datetime: string | null;
  full_address: string;
  latitude: number;
  longitude: number;
  event_format: string;
  event_type: string;
  cost_in_cents: number;
  currency: string;
  capacity: number;
  registered_user_count: number;
  full_header_image_url: string | null;
  store: ApiStore;
  event_configuration_template: string | null;
}

interface ApiResponse {
  page_size: number;
  count: number;
  total: number;
  current_page_number: number;
  next_page_number: number | null;
  results: ApiEvent[];
}

/** A UVS Games event in the scraper's unified shape, with its store attached. */
export type UvsEvent = ScrapedEvent & { storeInfo: ApiStore };

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Format a price for display. Shared with the playriftbound source so both
 * sources produce identical price strings ('Free', '$15.00').
 */
export function formatPrice(cents: number, currency: string): string {
  if (cents === 0) return 'Free';
  const dollars = cents / 100;
  const symbol = currency === 'USD' ? '$' : currency === 'EUR' ? '€' : currency === 'GBP' ? '£' : '';
  return `${symbol}${dollars.toFixed(2)}`;
}

// Parse city from full_address when API city field is unreliable
// Address format: "Street, City, State, Zip, Country" or "Street, City, State Zip, Country"
function parseCityFromAddress(fullAddress: string, storeCity: string | null, storeState: string | null): string | null {
  // If store city looks valid (not same as state, not a 2-letter code), use it
  if (storeCity && storeCity !== storeState && storeCity.length > 2) {
    return storeCity;
  }

  // Parse from full_address: "1569 Olivina Ave, Ste 121, Livermore, CA, 94551, US"
  // Split by comma and find the city (usually 2nd or 3rd from end before state/zip/country)
  const parts = fullAddress.split(',').map(p => p.trim());
  if (parts.length >= 4) {
    // Try to find city - it's typically before state abbreviation
    // Pattern: [..., City, State, Zip, Country] or [..., City, State Zip, Country]
    for (let i = parts.length - 3; i >= 1; i--) {
      const part = parts[i];
      // Skip if it looks like a zip code, state abbreviation, or country
      if (/^\d{5}/.test(part)) continue; // Zip code
      if (/^[A-Z]{2}$/.test(part)) continue; // State abbr
      if (/^[A-Z]{2,3}$/.test(part) && ['US', 'USA', 'UK', 'CA'].includes(part)) continue; // Country
      if (part.length <= 3) continue; // Too short
      return part;
    }
  }

  return storeCity;
}

const PRE_RIFT_RE = /pre[\s-]?rift/i;

// Checked in this order, after Pre-Rift. The original names come first so no
// event that is classified today changes category.
const CATEGORY_PHRASES: [phrase: string, category: string][] = [
  ['summoner skirmish', 'Summoner Skirmish'],
  ['nexus night', 'Nexus Night'],
  ['nexus cup', 'Nexus Cup'],
  ['challenge series', 'Challenge Series'],
  ['learn to play', 'Learn to Play'],
  ['open play', 'Open Play'],
];

function categoryFromText(text: string): string | null {
  if (PRE_RIFT_RE.test(text)) return 'Pre-Rift';
  const lower = text.toLowerCase();
  for (const [phrase, category] of CATEGORY_PHRASES) {
    if (lower.includes(phrase)) return category;
  }
  return null;
}

function inferEventCategory(name: string, description: string | null): string {
  // Infer category from event name and description
  return categoryFromText(`${name} ${description || ''}`) ?? 'Other';
}

// Map from template UUID to event category
let templateCategoryMap: Map<string, string> = new Map();

function categoryFromTemplateName(templateName: string): string | null {
  return categoryFromText(templateName);
}

const UVS_GAME_FORMATS = new Map<string, string>([
  ['constructed', 'Constructed'],
  ['sealed', 'Sealed'],
  ['draft', 'Draft'],
]);

/**
 * UVS `event_format` -> the scraper's game format. Only an exact
 * constructed / sealed / draft is used; anything else is left null rather than
 * guessed at. Riot's value replaces this one when the two records are merged.
 */
export function mapUvsGameFormat(eventFormat: string | null | undefined): string | null {
  if (typeof eventFormat !== 'string') return null;
  return UVS_GAME_FORMATS.get(eventFormat.trim().toLowerCase()) ?? null;
}

/**
 * Fetch event configuration templates and build a UUID → category map.
 * Only maps templates whose name matches a known category.
 */
export async function fetchEventTemplates(): Promise<void> {
  try {
    const url = `${API_BASE}/event-configuration-templates/?game_slug=riftbound`;
    const response = await fetch(url, {
      headers: {
        'User-Agent': 'Riftfound/1.0 (Event Aggregator)',
        'Accept': 'application/json',
      },
    });

    if (!response.ok) {
      console.warn(`Failed to fetch event templates: HTTP ${response.status}`);
      return;
    }

    const templates: { id: string; name: string }[] = await response.json();
    const map = new Map<string, string>();

    for (const t of templates) {
      const category = categoryFromTemplateName(t.name);
      if (category) {
        map.set(t.id, category);
      }
    }

    templateCategoryMap = map;
    console.log(`Loaded ${map.size} event template categories (${templates.length} templates total)`);
  } catch (error) {
    console.warn('Failed to fetch event templates, falling back to name inference:', error);
  }
}

export function convertApiEvent(apiEvent: ApiEvent): ScrapedEvent & { storeInfo: ApiStore } {
  const startDate = new Date(apiEvent.start_datetime);
  const endDate = apiEvent.end_datetime ? new Date(apiEvent.end_datetime) : null;

  // Store time as null - frontend will extract from startDate ISO string
  // This avoids timezone conversion issues with server locale

  // Store owners type these fields themselves, so strip any markup before the
  // record is compared, merged or written anywhere (see sanitize.ts).
  return sanitizeScrapedEvent({
    externalId: String(apiEvent.id),
    name: apiEvent.name,
    description: apiEvent.description,
    location: apiEvent.store?.name || null,
    address: apiEvent.full_address,
    city: parseCityFromAddress(apiEvent.full_address, apiEvent.store?.city || null, apiEvent.store?.state || null),
    state: apiEvent.store?.state || null,
    country: apiEvent.store?.country || null,
    latitude: apiEvent.latitude,
    longitude: apiEvent.longitude,
    startDate,
    startTime: null, // Frontend will convert from UTC startDate to local time
    endDate,
    eventType: (apiEvent.event_configuration_template && templateCategoryMap.get(apiEvent.event_configuration_template))
      || inferEventCategory(apiEvent.name, apiEvent.description),
    gameFormat: mapUvsGameFormat(apiEvent.event_format),
    playerFormat: null, // UVS has no player format field
    organizer: apiEvent.store?.name || null,
    playerCount: apiEvent.registered_user_count,
    capacity: apiEvent.capacity,
    price: formatPrice(apiEvent.cost_in_cents, apiEvent.currency),
    url: null, // API doesn't provide event URL
    imageUrl: apiEvent.full_header_image_url,
    sources: [SOURCE_UVS],
    // Include store info for upsert
    storeInfo: sanitizeStoreInfo(apiEvent.store),
  });
}

/**
 * Fetch all upcoming events from the API.
 * Yields batches of events as pages are fetched.
 */
export async function* fetchEventsFromApi(
  pageDelayMs = 1000
): AsyncGenerator<{ page: number; events: (ScrapedEvent & { storeInfo: ApiStore })[] }, void, unknown> {
  let page = 1;
  let hasMore = true;
  const today = new Date().toISOString();

  console.log(`Fetching events from API (page size: ${PAGE_SIZE})...`);

  while (hasMore) {
    const endDate = new Date();
    endDate.setDate(endDate.getDate() + DAYS_FORWARD);
    const url = `${API_BASE}/events/?start_date_after=${encodeURIComponent(today)}&start_date_before=${encodeURIComponent(endDate.toISOString())}&display_status=upcoming&latitude=0&longitude=0&num_miles=20000&upcoming_only=true&game_slug=riftbound&page=${page}&page_size=${PAGE_SIZE}`;

    console.log(`Fetching page ${page}...`);

    try {
      const response = await fetch(url, {
        headers: {
          'User-Agent': 'Riftfound/1.0 (Event Aggregator)',
          'Accept': 'application/json',
        },
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      const data: ApiResponse = await response.json();
      const events = data.results.map(convertApiEvent);

      console.log(`  Page ${page}: ${events.length} events (${data.count} total remaining)`);

      yield { page, events };

      hasMore = data.next_page_number !== null;
      page++;

      // Small delay between pages to be nice to the API
      if (hasMore) {
        await sleep(pageDelayMs);
      }
    } catch (error) {
      console.error(`Error fetching page ${page}:`, error);
      throw error;
    }
  }

  console.log(`API fetch complete after ${page - 1} pages.`);
}

/**
 * Get total event count and page info without fetching all data.
 */
export async function getEventCount(): Promise<{ total: number; pageCount: number }> {
  const today = new Date().toISOString();
  const endDate = new Date();
  endDate.setDate(endDate.getDate() + DAYS_FORWARD);
  const url = `${API_BASE}/events/?start_date_after=${encodeURIComponent(today)}&start_date_before=${encodeURIComponent(endDate.toISOString())}&display_status=upcoming&latitude=0&longitude=0&num_miles=20000&upcoming_only=true&game_slug=riftbound&page=1&page_size=${PAGE_SIZE}`;

  const response = await fetch(url, {
    headers: {
      'User-Agent': 'Riftfound/1.0 (Event Aggregator)',
      'Accept': 'application/json',
    },
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  const data: ApiResponse = await response.json();
  const pageCount = Math.ceil(data.total / PAGE_SIZE);
  return { total: data.total, pageCount };
}

/**
 * Fetch a single page of events from the API.
 * Used for distributed scraping approach.
 */
export async function fetchEventsPage(
  page: number
): Promise<{ events: (ScrapedEvent & { storeInfo: ApiStore })[]; hasMore: boolean }> {
  const today = new Date().toISOString();
  const endDate = new Date();
  endDate.setDate(endDate.getDate() + DAYS_FORWARD);
  const url = `${API_BASE}/events/?start_date_after=${encodeURIComponent(today)}&start_date_before=${encodeURIComponent(endDate.toISOString())}&display_status=upcoming&latitude=0&longitude=0&num_miles=20000&upcoming_only=true&game_slug=riftbound&page=${page}&page_size=${PAGE_SIZE}`;

  const response = await fetch(url, {
    headers: {
      'User-Agent': 'Riftfound/1.0 (Event Aggregator)',
      'Accept': 'application/json',
    },
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${response.statusText}`);
  }

  const data: ApiResponse = await response.json();
  const events = data.results.map(convertApiEvent);

  return {
    events,
    hasMore: data.next_page_number !== null,
  };
}

/** Statuses on the UVS event detail endpoint that mean the event is off the calendar. */
const GONE_EVENT_STATUSES = new Set(['CANCELED', 'CANCELLED', 'UNLISTED']);

/**
 * Ask UVS directly whether an event still exists, before deleting it for having
 * dropped out of the listing. 'gone' only on a 404 or an explicit cancelled /
 * unlisted status; anything unexpected is 'unknown' and the event is kept.
 * Throws on rate limiting / server errors so the caller stops verifying.
 */
export async function fetchEventLiveness(externalId: string): Promise<'gone' | 'live' | 'unknown'> {
  const response = await fetch(`${API_BASE}/events/${encodeURIComponent(externalId)}/`, {
    headers: {
      'User-Agent': 'Riftfound/1.0 (Event Aggregator)',
      'Accept': 'application/json',
    },
    signal: AbortSignal.timeout(15_000),
  });

  if (response.status === 404) return 'gone';
  if (response.status === 429 || response.status >= 500) {
    throw new Error(`HTTP ${response.status} verifying event ${externalId}`);
  }
  if (!response.ok) return 'unknown';

  const data = await response.json() as { id?: number; event_status?: string };
  if (String(data.id) !== externalId) return 'unknown';
  if (data.event_status && GONE_EVENT_STATUSES.has(data.event_status.toUpperCase())) return 'gone';
  return data.event_status === 'SCHEDULED' ? 'live' : 'unknown';
}
