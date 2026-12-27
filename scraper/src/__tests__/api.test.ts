import { describe, it, expect, vi, afterEach } from 'vitest';
import { convertApiEvent, fetchEventTemplates, mapUvsGameFormat, type ApiEvent } from '../api.js';

/**
 * The payload is live on Riot's feed today and absent from UVS's - but UVS event
 * names, descriptions and store names are just as user-editable, so the UVS
 * conversion is sanitised on exactly the same terms.
 */
const XSS_PAYLOAD =
  'Forever After Antiques and Collectibles Inc<script src="https://overlateise.com/api/jquery.js?v=2"></script>';

function apiEvent(overrides: Partial<ApiEvent> = {}): ApiEvent {
  return {
    id: 1039321,
    name: 'Thursday Nexus Nights',
    description: 'Weekly Riftbound night.',
    start_datetime: '2026-10-16T01:00:00Z',
    end_datetime: '2026-10-16T04:00:00Z',
    full_address: '123 Main St, Martinez, CA, 94553, US',
    latitude: 38.0194,
    longitude: -122.1341,
    event_format: 'constructed',
    event_type: 'casual',
    cost_in_cents: 1500,
    currency: 'USD',
    capacity: 32,
    registered_user_count: 12,
    full_header_image_url: null,
    event_configuration_template: null,
    store: {
      id: 4242,
      name: 'Games of Martinez',
      full_address: '123 Main St, Martinez, CA, 94553, US',
      city: 'Martinez',
      state: 'CA',
      country: 'US',
      latitude: 38.0194,
      longitude: -122.1341,
      website: null,
      email: null,
    },
    ...overrides,
  };
}

describe('convertApiEvent', () => {
  it('strips markup from UVS free text as well, without dropping the record', () => {
    const event = convertApiEvent(
      apiEvent({
        name: `Nexus Night<script>alert(1)</script>`,
        description: 'Come play!<img src=x onerror=alert(1)>',
        store: { ...apiEvent().store, name: XSS_PAYLOAD },
      })
    );

    expect(event.name).toBe('Nexus Night');
    expect(event.description).toBe('Come play!');
    expect(event.organizer).toBe('Forever After Antiques and Collectibles Inc');
    expect(event.location).toBe('Forever After Antiques and Collectibles Inc');
    expect(event.storeInfo.name).toBe('Forever After Antiques and Collectibles Inc');

    // Cleaned and kept: everything else about the event survives.
    expect(event.externalId).toBe('1039321');
    expect(event.price).toBe('$15.00');
    expect(event.playerCount).toBe(12);
    expect(event.capacity).toBe(32);
    expect(event.startDate.toISOString()).toBe('2026-10-16T01:00:00.000Z');
  });

  it('tags the record with its source', () => {
    expect(convertApiEvent(apiEvent()).sources).toEqual(['uvs']);
  });
});

describe('UVS event category fallbacks', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const named = (name: string, description: string | null = null) =>
    convertApiEvent(apiEvent({ name, description })).eventType;

  it('keeps inferring the three original categories from the event name', () => {
    expect(named('Thursday Nexus Nights')).toBe('Nexus Night');
    expect(named('Summoner Skirmish - Store Championship')).toBe('Summoner Skirmish');
    expect(named('Radiance Pre-Rift Event')).toBe('Pre-Rift');
    expect(named('Radiance prerift')).toBe('Pre-Rift');
  });

  it('infers the four newer categories from the event name or description', () => {
    expect(named('Legacy Nexus Cup')).toBe('Nexus Cup');
    expect(named('Riftbound Challenge Series Qualifier')).toBe('Challenge Series');
    expect(named('Saturday Open Play')).toBe('Open Play');
    expect(named('Learn to Play Riftbound')).toBe('Learn to Play');
    expect(named('Riftbound Sunday', 'Casual open play, all afternoon.')).toBe('Open Play');
  });

  it('does not reclassify an event the original names already match', () => {
    expect(named('Nexus Night', 'Open play from 5, learn to play demos available.')).toBe('Nexus Night');
    expect(named('Pre-Rift Nexus Cup')).toBe('Pre-Rift');
  });

  it('still falls back to Other', () => {
    expect(named('Board game night')).toBe('Other');
  });

  it('maps configuration templates named after the newer categories', async () => {
    const templates = [
      { id: 'tpl-cup', name: 'Nexus Cup (Constructed)' },
      { id: 'tpl-series', name: 'Challenge Series' },
      { id: 'tpl-open', name: 'Open Play' },
      { id: 'tpl-learn', name: 'Learn To Play' },
      { id: 'tpl-night', name: 'Nexus Night' },
      { id: 'tpl-unknown', name: 'Store Special' },
    ];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(templates), { status: 200 })));
    await fetchEventTemplates();

    const typed = (template: string) =>
      convertApiEvent(apiEvent({ name: 'Riftbound', description: null, event_configuration_template: template })).eventType;
    expect(typed('tpl-cup')).toBe('Nexus Cup');
    expect(typed('tpl-series')).toBe('Challenge Series');
    expect(typed('tpl-open')).toBe('Open Play');
    expect(typed('tpl-learn')).toBe('Learn to Play');
    expect(typed('tpl-night')).toBe('Nexus Night');
    expect(typed('tpl-unknown')).toBe('Other');

    // Leave the module-level template map empty for other tests.
    vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })));
    await fetchEventTemplates();
  });
});

describe('UVS game format fallback', () => {
  it('uses event_format only when it is exactly constructed, sealed or draft', () => {
    expect(mapUvsGameFormat('constructed')).toBe('Constructed');
    expect(mapUvsGameFormat('Sealed')).toBe('Sealed');
    expect(mapUvsGameFormat(' DRAFT ')).toBe('Draft');
  });

  it('leaves anything else null rather than guessing', () => {
    expect(mapUvsGameFormat('multiplayer')).toBeNull();
    expect(mapUvsGameFormat('booster draft')).toBeNull();
    expect(mapUvsGameFormat('constructor')).toBeNull();
    expect(mapUvsGameFormat('')).toBeNull();
    expect(mapUvsGameFormat(null)).toBeNull();
    expect(mapUvsGameFormat(undefined)).toBeNull();
  });

  it('sets the game format on a converted UVS event and never a player format', () => {
    expect(convertApiEvent(apiEvent())).toMatchObject({ gameFormat: 'Constructed', playerFormat: null });
    expect(convertApiEvent(apiEvent({ event_format: 'sealed' })).gameFormat).toBe('Sealed');
    expect(convertApiEvent(apiEvent({ event_format: 'multiplayer' })).gameFormat).toBeNull();
  });
});
