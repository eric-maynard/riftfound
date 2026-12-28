import { describe, it, expect, vi, beforeEach } from 'vitest';
import geohash from 'ngeohash';

/**
 * In-memory stand-in for the DynamoDB document client: Query on the two indexes
 * the event listing uses (GSI1 by date, GeohashEventIndex by cell) and Get by
 * key. No network, no AWS.
 */
const fake = vi.hoisted(() => {
  const items: Record<string, any>[] = [];
  const send = async (command: { kind: string; input: Record<string, any> }) => {
    const { kind, input } = command;
    if (kind === 'Get') {
      return { Item: items.find(item => item.PK === input.Key.PK) };
    }
    if (kind === 'Query' && input.IndexName === 'GSI1') {
      return { Items: items.filter(item => item.GSI1PK === input.ExpressionAttributeValues[':pk']) };
    }
    if (kind === 'Query' && input.IndexName === 'GeohashEventIndex') {
      const values = input.ExpressionAttributeValues;
      return {
        Items: items.filter(
          item => item.geohash3 === values[':gh'] && item.startDate >= values[':start'] && item.startDate <= values[':end']
        ),
      };
    }
    throw new Error(`unexpected command ${kind} ${input.IndexName ?? ''}`);
  };
  return { items, send };
});

vi.mock('../config/dynamodb.js', () => {
  const command = (kind: string) => class { kind = kind; constructor(public input: unknown) {} };
  const key = (prefix: string) => (id: string | number) => ({ PK: `${prefix}${id}`, SK: `${prefix}${id}` });
  return {
    getDynamoClient: () => ({ send: fake.send }),
    getTableName: () => 'riftfound-test',
    EntityPrefix: { EVENT: 'EVENT#', SHOP: 'SHOP#', GEOCACHE: 'GEOCACHE#', SCRAPE_RUN: 'SCRAPE_RUN', ZIPCODE: 'ZIPCODE#' },
    eventKeys: key('EVENT#'),
    shopKeys: key('SHOP#'),
    geocacheKeys: key('GEOCACHE#'),
    eventGSI1Keys: vi.fn(),
    eventGSI2Keys: vi.fn(),
    geocacheGSI3Keys: vi.fn(),
    scrapeRunKeys: vi.fn(),
    GetCommand: command('Get'),
    PutCommand: command('Put'),
    QueryCommand: command('Query'),
    DeleteCommand: command('Delete'),
    BatchWriteCommand: command('BatchWrite'),
    ScanCommand: command('Scan'),
  };
});

import { getEventsDynamoDB, getEventByIdDynamoDB } from '../adapters/dynamoAdapter.js';
import { EventQuerySchema } from '../models/event.js';
import { EVENT_GROUPS } from '../models/eventGroup.js';
import { EVENT_CASES, FIXTURE_LAT, FIXTURE_LNG, fixtureStartDate, idsInGroup, storedFormats } from './helpers/fixtures.js';

function storedItem(c: (typeof EVENT_CASES)[number], startDate: Date): Record<string, unknown> {
  const iso = startDate.toISOString();
  const item: Record<string, unknown> = {
    PK: `EVENT#${c.id}`,
    SK: `EVENT#${c.id}`,
    GSI1PK: `DATE#${iso.split('T')[0]}`,
    GSI1SK: `EVENT#${c.id}`,
    entityType: 'EVENT',
    externalId: c.id,
    name: c.id,
    description: null,
    location: 'Fixture Games',
    address: null,
    city: 'San Francisco',
    state: 'CA',
    country: 'US',
    latitude: FIXTURE_LAT,
    longitude: FIXTURE_LNG,
    geohash3: geohash.encode(FIXTURE_LAT, FIXTURE_LNG, 3),
    startDate: iso,
    startTime: null,
    endDate: null,
    eventType: c.eventType,
    organizer: 'Fixture Games',
    playerCount: null,
    capacity: null,
    price: null,
    url: null,
    imageUrl: null,
    shopId: 1,
    shopExternalId: 1,
    shopName: 'Fixture Games',
    shopLatitude: FIXTURE_LAT,
    shopLongitude: FIXTURE_LNG,
    createdAt: iso,
    updatedAt: iso,
    scrapedAt: iso,
  };
  // Items written before the fields existed have no such attributes at all.
  // The ones that have them hold Riot's raw enums, which the adapter maps.
  const stored = storedFormats(c);
  if (stored.playFormat !== undefined) item.playFormat = stored.playFormat;
  if (stored.playerFormat !== undefined) item.playerFormat = stored.playerFormat;
  return item;
}

const query = (params: Record<string, string>) => EventQuerySchema.parse({ limit: '100', ...params });

async function ids(params: Record<string, string>): Promise<string[]> {
  const { events } = await getEventsDynamoDB(query(params), 0, 100);
  return events.map(e => e.id).sort();
}

beforeEach(() => {
  const startDate = fixtureStartDate();
  fake.items.length = 0;
  fake.items.push(...EVENT_CASES.map(c => storedItem(c, startDate)));
});

describe('getEventsDynamoDB eventGroup filter', () => {
  it.each(EVENT_GROUPS)('returns exactly the %s events', async group => {
    expect(await ids({ eventGroup: group })).toEqual(idsInGroup(group));
  });

  it('accepts the group in any case', async () => {
    expect(await ids({ eventGroup: 'Limited' })).toEqual(idsInGroup('limited'));
  });

  it('puts a draft Nexus Cup and a legacy Pre-Rift in Limited, not Competitive', async () => {
    const limited = await ids({ eventGroup: 'limited' });
    expect(limited).toContain('nexus-cup-draft-2v2');
    expect(limited).toContain('legacy-pre-rift');
    expect(await ids({ eventGroup: 'competitive' })).not.toContain('nexus-cup-draft-2v2');
  });

  it('partitions the events: every event is in exactly one group', async () => {
    const all = (await Promise.all(EVENT_GROUPS.map(group => ids({ eventGroup: group })))).flat();
    expect(all.sort()).toEqual(EVENT_CASES.map(c => c.id).sort());
  });

  it('applies the filter on the location (geohash) path as well', async () => {
    const near = { lat: String(FIXTURE_LAT), lng: String(FIXTURE_LNG), radiusKm: '40' };
    expect(await ids({ ...near, eventGroup: 'casual' })).toEqual(idsInGroup('casual'));
    expect(await ids({ ...near })).toHaveLength(EVENT_CASES.length);
  });

  it('returns everything without a filter', async () => {
    expect(await ids({})).toHaveLength(EVENT_CASES.length);
  });
});

describe('getEventsDynamoDB eventType filter (unchanged)', () => {
  it('still matches the exact event type, whatever the group', async () => {
    expect(await ids({ eventType: 'Nexus Night' })).toEqual(['legacy-nexus-night', 'nexus-night', 'nexus-night-sealed']);
    expect(await ids({ eventType: 'Other' })).toEqual(['legacy-other']);
    expect(await ids({ eventType: 'nexus night' })).toEqual([]);
  });

  it('combines with eventGroup', async () => {
    expect(await ids({ eventType: 'Nexus Cup', eventGroup: 'limited' })).toEqual(['nexus-cup-draft-2v2', 'nexus-cup-sealed']);
    expect(await ids({ eventType: 'Nexus Cup', eventGroup: 'competitive' })).toEqual(['nexus-cup-constructed', 'unknown-format']);
  });
});

describe('DynamoDB event mapping', () => {
  it('returns gameFormat and playerFormat, null for items that predate them', async () => {
    const { events } = await getEventsDynamoDB(query({}), 0, 100);
    const byId = new Map(events.map(e => [e.id, e]));

    expect(byId.get('nexus-cup-draft-2v2')).toMatchObject({ eventType: 'Nexus Cup', gameFormat: 'Draft', playerFormat: '2v2' });
    expect(byId.get('legacy-pre-rift')).toMatchObject({ eventType: 'Pre-Rift', gameFormat: null, playerFormat: null });
    for (const event of events) {
      expect(event).toHaveProperty('gameFormat');
      expect(event).toHaveProperty('playerFormat');
    }
  });

  it('maps a single event the same way', async () => {
    expect(await getEventByIdDynamoDB('nexus-cup-draft-2v2')).toMatchObject({ gameFormat: 'Draft', playerFormat: '2v2' });
    expect(await getEventByIdDynamoDB('legacy-nexus-night')).toMatchObject({ gameFormat: null, playerFormat: null });
    expect(await getEventByIdDynamoDB('missing')).toBeNull();
  });
});
