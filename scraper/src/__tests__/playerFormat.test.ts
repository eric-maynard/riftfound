import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
// Must come before the ../database.js import: it chooses the backend *and*
// seeds a database whose events table predates the format columns.
import { LEGACY_EVENT_ID } from './helpers/legacySqliteEnv.js';
import { closePool, upsertEventWithStore, type ScrapedEvent } from '../database.js';
import { hasEventChanged, type DynamoEventItem } from '../dynamodb.js';

/**
 * Storage for Riot's `playerFormat` (`player_format` in SQL), the companion of
 * `playFormat` (see playFormat.test.ts). It follows the same rules: stored
 * verbatim, nullable, added to an existing table by an additive ALTER, and
 * noticed by the DynamoDB change check so rows already stored acquire it.
 *
 * The events API is the reader that maps it (`TWO_V_TWO` -> `2v2`), so the
 * column is read back here directly rather than through a scraper loader.
 */

function storedRow(externalId: string): { event_type: string | null; play_format: string | null; player_format: string | null } {
  const db = new Database(process.env.SQLITE_PATH!, { readonly: true });
  try {
    return db
      .prepare('SELECT event_type, play_format, player_format FROM events WHERE external_id = ?')
      .get(externalId) as { event_type: string | null; play_format: string | null; player_format: string | null };
  } finally {
    db.close();
  }
}

function event(externalId: string, overrides: Partial<ScrapedEvent> = {}): ScrapedEvent {
  return {
    externalId,
    name: 'Saturday 2v2 Draft Nexus Cup',
    startDate: new Date('2027-01-09T19:00:00Z'),
    eventType: 'Nexus Cup',
    latitude: 38.0162814,
    longitude: -121.816311,
    sources: ['playriftbound'],
    ...overrides,
  };
}

describe('the player_format column migrates onto an existing database', () => {
  it('stores a draft 2v2 Nexus Cup on a table created without the column', async () => {
    // Opening the database ran the additive ALTER TABLE; without it this insert
    // would fail on an unknown column.
    await upsertEventWithStore(
      event('prb-300000000000000001', { playFormat: 'LIMITED_DRAFT', playerFormat: 'TWO_V_TWO' }),
      null
    );
    expect(storedRow('prb-300000000000000001')).toEqual({
      event_type: 'Nexus Cup',
      play_format: 'LIMITED_DRAFT',
      player_format: 'TWO_V_TWO',
    });
  });

  it('leaves the row that predates the column null', () => {
    expect(storedRow(LEGACY_EVENT_ID)).toEqual({ event_type: 'Nexus Night', play_format: null, player_format: null });
  });

  it('round-trips a null for an event with no player format', async () => {
    await upsertEventWithStore(event('prb-300000000000000002'), null);
    expect(storedRow('prb-300000000000000002').player_format).toBeNull();
  });

  it('updates the column on an event first stored without one, and keeps it verbatim', async () => {
    await upsertEventWithStore(event('prb-300000000000000003'), null);
    await upsertEventWithStore(event('prb-300000000000000003', { playerFormat: 'SOMETHING_RIOT_ADDS_LATER' }), null);
    expect(storedRow('prb-300000000000000003').player_format).toBe('SOMETHING_RIOT_ADDS_LATER');
  });

  it('sanitises the value at the storage boundary', async () => {
    await upsertEventWithStore(
      event('prb-300000000000000004', { playerFormat: 'TWO_V_TWO<script>alert(1)</script>' }),
      null
    );
    expect(storedRow('prb-300000000000000004').player_format).toBe('TWO_V_TWO');
  });
});

describe('hasEventChanged notices the player format appearing', () => {
  const base = {
    PK: 'EVENT#prb-1',
    SK: 'EVENT#prb-1',
    GSI1PK: 'DATE#2027-01-09',
    GSI1SK: 'EVENT#prb-1',
    entityType: 'EVENT' as const,
    externalId: 'prb-1',
    name: 'Saturday 2v2 Draft Nexus Cup',
    description: null,
    location: 'Games of Martinez',
    address: '123 Main St, Martinez, CA 94553, USA',
    city: 'Martinez',
    state: 'CA',
    country: 'US',
    latitude: 38.0194,
    longitude: -122.1341,
    startDate: '2027-01-09T19:00:00.000Z',
    startTime: null,
    endDate: null,
    eventType: 'Nexus Cup',
    organizer: 'Games of Martinez',
    playerCount: 4,
    capacity: 16,
    price: '$25.00',
    url: 'https://playriftbound.com/en-us/events/1',
    imageUrl: null,
    sources: ['playriftbound'],
    playFormat: 'LIMITED_DRAFT',
    playerFormat: null,
    shopId: 2_000_000_001,
    shopExternalId: 2_000_000_001,
    shopName: 'Games of Martinez',
    shopLatitude: 38.0194,
    shopLongitude: -122.1341,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    scrapedAt: '2026-12-01T00:00:00.000Z',
  } satisfies DynamoEventItem;

  /** An item as it sits in the table today: a playFormat, but no playerFormat attribute. */
  function storedBeforeTheField(): DynamoEventItem {
    const { playerFormat: _absent, ...rest } = base;
    return rest as DynamoEventItem;
  }

  it('is a change when a stored row is about to get a player format', () => {
    expect(hasEventChanged(base, { ...base, playerFormat: 'TWO_V_TWO' })).toBe(true);
    expect(hasEventChanged(storedBeforeTheField(), { ...base, playerFormat: 'ONE_V_ONE' })).toBe(true);
  });

  it('is not a change when the attribute is missing and the new value is null', () => {
    // Otherwise every UVS-only row would be rewritten once just to store a null.
    expect(hasEventChanged(storedBeforeTheField(), { ...base, playerFormat: null })).toBe(false);
    expect(hasEventChanged({ ...base, playerFormat: 'TWO_V_TWO' }, { ...base, playerFormat: 'TWO_V_TWO' })).toBe(false);
  });

  it('is a change when the player format changes value', () => {
    expect(hasEventChanged({ ...base, playerFormat: 'ONE_V_ONE' }, { ...base, playerFormat: 'TWO_V_TWO' })).toBe(true);
  });
});

describe('cleanup', () => {
  it('closes the pool', async () => {
    await closePool();
  });
});
