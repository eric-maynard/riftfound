import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * In-memory stand-in for the DynamoDB document client: just enough of Get, Put,
 * Query (GSI1 by date, with ProjectionExpression applied) and Update for the
 * event round-trips below. No network, no AWS.
 */
const fake = vi.hoisted(() => {
  type Item = Record<string, unknown>;
  const table = new Map<string, Item>();
  const puts: Item[] = [];
  const projections: string[] = [];

  const send = async (command: { kind: string; input: Record<string, any> }) => {
    const { kind, input } = command;
    if (kind === 'Get') {
      const item = table.get(input.Key.PK);
      return { Item: item ? structuredClone(item) : undefined };
    }
    if (kind === 'Put') {
      // Like the real client with removeUndefinedValues: undefined attributes are not stored.
      const item = Object.fromEntries(Object.entries(input.Item).filter(([, v]) => v !== undefined));
      table.set(input.Item.PK, structuredClone(item));
      puts.push(structuredClone(item));
      return {};
    }
    if (kind === 'Query') {
      projections.push(input.ProjectionExpression);
      const names: Record<string, string> = input.ExpressionAttributeNames ?? {};
      const attributes = (input.ProjectionExpression as string).split(',').map(a => names[a.trim()] ?? a.trim());
      const Items = [...table.values()]
        .filter(item => item.GSI1PK === input.ExpressionAttributeValues[':pk'])
        .map(item => Object.fromEntries(attributes.filter(a => a in item).map(a => [a, item[a]])));
      return { Items };
    }
    if (kind === 'Update') {
      const item = table.get(input.Key.PK);
      if (!item) throw Object.assign(new Error('missing'), { name: 'ConditionalCheckFailedException' });
      const names: Record<string, string> = input.ExpressionAttributeNames ?? {};
      for (const assignment of (input.UpdateExpression as string).replace(/^SET /, '').split(', ')) {
        const [target, value] = assignment.split(' = ');
        item[names[target] ?? target] = input.ExpressionAttributeValues[value];
      }
      return {};
    }
    throw new Error(`unexpected command ${kind}`);
  };

  return { table, puts, projections, send };
});

vi.mock('../config.js', () => ({
  env: { DB_TYPE: 'dynamodb', AWS_REGION: 'us-west-2', DYNAMODB_TABLE_NAME: 'riftfound-test' },
}));
vi.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: class {} }));
vi.mock('@aws-sdk/lib-dynamodb', () => {
  const command = (kind: string) => class { kind = kind; constructor(public input: unknown) {} };
  return {
    DynamoDBDocumentClient: { from: () => ({ send: fake.send }) },
    GetCommand: command('Get'),
    PutCommand: command('Put'),
    QueryCommand: command('Query'),
    UpdateCommand: command('Update'),
    DeleteCommand: command('Delete'),
    BatchWriteCommand: command('BatchWrite'),
    ScanCommand: command('Scan'),
  };
});

import {
  applyMergedEventFieldsDynamoDB,
  loadUpcomingEventsDynamoDB,
  upsertEventWithStoreDynamoDB,
} from '../dynamodb.js';
import type { ScrapedEvent } from '../database.js';

const startDate = new Date(Date.now() + 5 * 86_400_000);

function nexusCup(overrides: Partial<ScrapedEvent> = {}): ScrapedEvent {
  return {
    externalId: 'prb-117248820934100462',
    name: 'Saturday 2v2 Draft Nexus Cup',
    latitude: 37.020373,
    longitude: -121.5604812,
    startDate,
    eventType: 'Nexus Cup',
    playFormat: 'LIMITED_DRAFT',
    playerFormat: 'TWO_V_TWO',
    capacity: 16,
    price: '$25.00',
    url: 'https://playriftbound.com/en-us/events/117248820934100462',
    sources: ['playriftbound'],
    ...overrides,
  };
}

/** A UVS event as written before the format fields existed (no keys at all). */
function legacyNexusNight(overrides: Partial<ScrapedEvent> = {}): ScrapedEvent {
  return {
    externalId: '1039321',
    name: 'Thursday Nexus Nights',
    latitude: 38.0194,
    longitude: -122.1341,
    startDate,
    eventType: 'Nexus Night',
    playerCount: 12,
    capacity: 32,
    price: '$15.00',
    sources: ['uvs'],
    ...overrides,
  };
}

const stored = (externalId: string) => fake.table.get(`EVENT#${externalId}`) as Record<string, unknown>;

/** Turn a stored item into one written by the previous scraper version. */
function stripFormatAttributes(externalId: string): void {
  const item = stored(externalId);
  delete item.playFormat;
  delete item.playerFormat;
}

beforeEach(() => {
  fake.table.clear();
  fake.puts.length = 0;
  fake.projections.length = 0;
});

describe('DynamoDB event items: event format and player format', () => {
  it('writes both attributes for a draft 2v2 Nexus Cup', async () => {
    const result = await upsertEventWithStoreDynamoDB(nexusCup(), null);
    expect(result).toMatchObject({ created: true, skipped: false });
    expect(stored('prb-117248820934100462')).toMatchObject({
      eventType: 'Nexus Cup',
      playFormat: 'LIMITED_DRAFT',
      playerFormat: 'TWO_V_TWO',
    });
  });

  it('skips the write when nothing changed, formats included', async () => {
    await upsertEventWithStoreDynamoDB(nexusCup(), null);
    const again = await upsertEventWithStoreDynamoDB(nexusCup(), null);
    expect(again).toMatchObject({ created: false, skipped: true });
    expect(fake.puts).toHaveLength(1);
  });

  it('rewrites the item when only the player format changed', async () => {
    await upsertEventWithStoreDynamoDB(nexusCup(), null);
    const changed = await upsertEventWithStoreDynamoDB(nexusCup({ playerFormat: 'ONE_V_ONE' }), null);
    expect(changed).toMatchObject({ created: false, skipped: false });
    expect(stored('prb-117248820934100462')).toMatchObject({ playFormat: 'LIMITED_DRAFT', playerFormat: 'ONE_V_ONE' });
  });

  it('rewrites the item when only the game format changed', async () => {
    await upsertEventWithStoreDynamoDB(nexusCup(), null);
    const changed = await upsertEventWithStoreDynamoDB(nexusCup({ playFormat: 'LIMITED_SEALED' }), null);
    expect(changed).toMatchObject({ created: false, skipped: false });
    expect(stored('prb-117248820934100462')).toMatchObject({ playFormat: 'LIMITED_SEALED', playerFormat: 'TWO_V_TWO' });
  });

  it('gives an item written before the fields existed its formats on the next scrape', async () => {
    await upsertEventWithStoreDynamoDB(nexusCup(), null);
    stripFormatAttributes('prb-117248820934100462');
    const createdAt = stored('prb-117248820934100462').createdAt;

    const result = await upsertEventWithStoreDynamoDB(nexusCup(), null);

    expect(result).toMatchObject({ created: false, skipped: false });
    expect(stored('prb-117248820934100462')).toMatchObject({ playFormat: 'LIMITED_DRAFT', playerFormat: 'TWO_V_TWO', createdAt });
  });

  it('does not rewrite an old item just to store two nulls', async () => {
    await upsertEventWithStoreDynamoDB(legacyNexusNight(), null);
    stripFormatAttributes('1039321');

    const result = await upsertEventWithStoreDynamoDB(legacyNexusNight(), null);

    expect(result).toMatchObject({ created: false, skipped: true });
    expect(fake.puts).toHaveLength(1);
    expect(stored('1039321')).not.toHaveProperty('playFormat');
  });

  it("keeps Riot's formats on a merged row when the UVS pass writes it again", async () => {
    await upsertEventWithStoreDynamoDB(
      legacyNexusNight({ eventType: 'Nexus Cup', playFormat: 'LIMITED_DRAFT', playerFormat: 'TWO_V_TWO', sources: ['uvs', 'playriftbound'] }),
      null
    );

    // A UVS write never carries either field (api.ts reads neither), so it must not blank them.
    const result = await upsertEventWithStoreDynamoDB(legacyNexusNight(), null);

    expect(result.skipped).toBe(true);
    expect(stored('1039321')).toMatchObject({
      eventType: 'Nexus Cup',
      playFormat: 'LIMITED_DRAFT',
      playerFormat: 'TWO_V_TWO',
      sources: ['uvs', 'playriftbound'],
    });
  });
});

describe('DynamoDB stored event summaries', () => {
  it('reads the formats back, and null for items that predate them', async () => {
    await upsertEventWithStoreDynamoDB(nexusCup(), null);
    await upsertEventWithStoreDynamoDB(legacyNexusNight(), null);
    stripFormatAttributes('1039321');

    const rows = await loadUpcomingEventsDynamoDB(90);
    const byId = new Map(rows.map(row => [row.externalId, row]));

    expect(byId.get('prb-117248820934100462')).toMatchObject({
      eventType: 'Nexus Cup',
      playFormat: 'LIMITED_DRAFT',
      playerFormat: 'TWO_V_TWO',
    });
    expect(byId.get('1039321')).toMatchObject({ eventType: 'Nexus Night', playFormat: null, playerFormat: null });
    expect(fake.projections.every(p => /\bplayFormat\b/.test(p) && /\bplayerFormat\b/.test(p))).toBe(true);
  });

  it('applies merged formats to an existing row and never creates one', async () => {
    await upsertEventWithStoreDynamoDB(legacyNexusNight(), null);
    stripFormatAttributes('1039321');

    expect(await applyMergedEventFieldsDynamoDB('1039321', { playFormat: 'LIMITED_SEALED', playerFormat: 'ONE_V_ONE' })).toBe(true);
    expect(stored('1039321')).toMatchObject({ playFormat: 'LIMITED_SEALED', playerFormat: 'ONE_V_ONE', eventType: 'Nexus Night' });

    expect(await applyMergedEventFieldsDynamoDB('does-not-exist', { playFormat: 'LIMITED_DRAFT' })).toBe(false);
    expect(fake.table.has('EVENT#does-not-exist')).toBe(false);
  });
});
