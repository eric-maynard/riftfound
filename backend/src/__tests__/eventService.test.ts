import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const db = vi.hoisted(() => ({
  type: 'sqlite' as 'sqlite' | 'postgres',
  sqlite: null as unknown,
  pool: null as unknown,
}));

vi.mock('../config/database.js', () => ({
  useSqlite: () => db.type === 'sqlite',
  useDynamoDB: () => false,
  getSqlite: () => db.sqlite,
  getPool: () => db.pool,
}));
// Not used on the SQL paths; mocked so the AWS client and real env are never loaded.
vi.mock('../adapters/dynamoAdapter.js', () => ({
  getEventsDynamoDB: vi.fn(),
  getEventByIdDynamoDB: vi.fn(),
  getScrapeInfoDynamoDB: vi.fn(),
}));

import { getEvents, getEventById } from '../services/eventService.js';
import { EventQuerySchema } from '../models/event.js';
import { EVENT_GROUPS, eventGroup } from '../models/eventGroup.js';
import { EVENT_CASES, FIXTURE_LAT, FIXTURE_LNG, fixtureStartDate, idsInGroup, storedFormats } from './helpers/fixtures.js';
import { openMemoryDatabase, type TestDatabase } from './helpers/sqlite.js';

const query = (params: Record<string, string>) => EventQuerySchema.parse({ limit: '100', ...params });

async function ids(params: Record<string, string>): Promise<string[]> {
  const { events } = await getEvents(query(params));
  return events.map(e => e.externalId).sort();
}

/** The scraper's SQLite schema, with or without the two format columns. */
function createSchema(sqlite: TestDatabase, withFormatColumns: boolean): void {
  sqlite.exec(`
    CREATE TABLE shops (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      external_id INTEGER UNIQUE NOT NULL,
      name TEXT NOT NULL,
      latitude REAL,
      longitude REAL
    );
    CREATE TABLE events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      external_id TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      location TEXT,
      address TEXT,
      city TEXT,
      state TEXT,
      country TEXT,
      latitude REAL,
      longitude REAL,
      start_date TEXT NOT NULL,
      start_time TEXT,
      end_date TEXT,
      event_type TEXT,
      ${withFormatColumns ? 'play_format TEXT, player_format TEXT,' : ''}
      organizer TEXT,
      player_count INTEGER,
      capacity INTEGER,
      price TEXT,
      url TEXT,
      image_url TEXT,
      sources TEXT,
      shop_id INTEGER REFERENCES shops(id),
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      scraped_at TEXT NOT NULL
    );
  `);
  sqlite.prepare('INSERT INTO shops (id, external_id, name, latitude, longitude) VALUES (1, 1, ?, ?, ?)')
    .run('Fixture Games', FIXTURE_LAT, FIXTURE_LNG);
}

function insertCases(sqlite: TestDatabase, withFormatColumns: boolean): void {
  const startDate = fixtureStartDate().toISOString();
  for (const c of EVENT_CASES) {
    if (withFormatColumns) {
      sqlite.prepare(
        `INSERT INTO events (external_id, name, start_date, event_type, play_format, player_format, shop_id, scraped_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, datetime('now'))`
      ).run(c.id, c.id, startDate, c.eventType, storedFormats(c).playFormat ?? null, storedFormats(c).playerFormat ?? null);
    } else {
      sqlite.prepare(
        `INSERT INTO events (external_id, name, start_date, event_type, shop_id, scraped_at)
         VALUES (?, ?, ?, ?, 1, datetime('now'))`
      ).run(c.id, c.id, startDate, c.eventType);
    }
  }
}

describe('SQLite event service', () => {
  let sqlite: TestDatabase;

  beforeEach(async () => {
    db.type = 'sqlite';
    sqlite = await openMemoryDatabase();
    createSchema(sqlite, true);
    insertCases(sqlite, true);
    db.sqlite = sqlite;
  });

  afterEach(() => {
    sqlite.close();
  });

  it.each(EVENT_GROUPS)('eventGroup=%s returns exactly that group', async group => {
    expect(await ids({ eventGroup: group })).toEqual(idsInGroup(group));
  });

  it('puts a draft Nexus Cup and a legacy Pre-Rift in Limited, not Competitive', async () => {
    const limited = await ids({ eventGroup: 'Limited' });
    expect(limited).toContain('nexus-cup-draft-2v2');
    expect(limited).toContain('legacy-pre-rift');
    expect(await ids({ eventGroup: 'competitive' })).not.toContain('nexus-cup-draft-2v2');
  });

  it('agrees with eventGroup() for every row, NULL columns included', async () => {
    for (const group of EVENT_GROUPS) {
      const { events, total } = await getEvents(query({ eventGroup: group }));
      expect(total).toBe(events.length);
      for (const event of events) {
        expect(eventGroup(event), event.externalId).toBe(group);
      }
    }
    const all = (await Promise.all(EVENT_GROUPS.map(group => ids({ eventGroup: group })))).flat();
    expect(all.sort()).toEqual(EVENT_CASES.map(c => c.id).sort());
  });

  it('applies the filter on the location path and counts the filtered total', async () => {
    const near = { lat: String(FIXTURE_LAT), lng: String(FIXTURE_LNG), radiusKm: '40' };
    expect(await ids({ ...near, eventGroup: 'casual' })).toEqual(idsInGroup('casual'));

    const page = await getEvents(query({ eventGroup: 'limited', limit: '2' }));
    expect(page.events).toHaveLength(2);
    expect(page.total).toBe(idsInGroup('limited').length);
  });

  it('keeps the exact-match eventType filter working, alone and with eventGroup', async () => {
    expect(await ids({ eventType: 'Nexus Night' })).toEqual(['legacy-nexus-night', 'nexus-night', 'nexus-night-sealed']);
    expect(await ids({ eventType: 'Other' })).toEqual(['legacy-other']);
    expect(await ids({ eventType: 'Nexus Cup', eventGroup: 'limited' })).toEqual(['nexus-cup-draft-2v2', 'nexus-cup-sealed']);
    expect(await ids({})).toHaveLength(EVENT_CASES.length);
  });

  it('returns gameFormat and playerFormat, null for rows that predate them', async () => {
    const { events } = await getEvents(query({}));
    const byId = new Map(events.map(e => [e.externalId, e]));
    expect(byId.get('nexus-cup-draft-2v2')).toMatchObject({ eventType: 'Nexus Cup', gameFormat: 'Draft', playerFormat: '2v2' });
    expect(byId.get('legacy-pre-rift')).toMatchObject({ eventType: 'Pre-Rift', gameFormat: null, playerFormat: null });

    const single = await getEventById(byId.get('nexus-cup-draft-2v2')!.id);
    expect(single).toMatchObject({ gameFormat: 'Draft', playerFormat: '2v2' });
  });
});

describe('SQLite event service on a database without the format columns', () => {
  let sqlite: TestDatabase;

  beforeEach(async () => {
    db.type = 'sqlite';
    sqlite = await openMemoryDatabase();
    createSchema(sqlite, false);
    insertCases(sqlite, false);
    db.sqlite = sqlite;
  });

  afterEach(() => {
    sqlite.close();
  });

  it('still lists events, with both fields null', async () => {
    const { events } = await getEvents(query({}));
    expect(events).toHaveLength(EVENT_CASES.length);
    for (const event of events) {
      expect(event.gameFormat).toBeNull();
      expect(event.playerFormat).toBeNull();
    }
  });

  it('groups by event type alone instead of failing', async () => {
    for (const group of EVENT_GROUPS) {
      const expected = EVENT_CASES.filter(c => eventGroup({ eventType: c.eventType }) === group).map(c => c.id).sort();
      expect(await ids({ eventGroup: group })).toEqual(expected);
    }
  });
});

describe('PostgreSQL event service (SQL shape only, no server)', () => {
  let queries: { sql: string; params: unknown[] }[];
  let hasPlayFormatColumn: boolean;

  beforeEach(() => {
    db.type = 'postgres';
    queries = [];
    db.pool = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (sql.includes('information_schema.columns')) return { rows: hasPlayFormatColumn ? [{}] : [] };
        if (/SELECT COUNT\(\*\)/.test(sql)) return { rows: [{ count: '0' }] };
        return { rows: [] };
      },
    };
  });

  const eventQueries = () => queries.filter(q => !q.sql.includes('information_schema.columns'));
  const placeholders = (sql: string) => [...sql.matchAll(/\$(\d+)/g)].map(m => Number(m[1]));

  // Runs first: the module remembers a positive column check, never a negative one.
  it('groups by event type alone while the play_format column is missing', async () => {
    hasPlayFormatColumn = false;
    await getEvents(query({ eventGroup: 'limited' }));

    expect(queries[0].sql).toContain('information_schema.columns');
    for (const q of eventQueries()) {
      expect(q.sql).not.toContain('play_format');
      expect(q.sql).toContain("COALESCE(e.event_type, '') IN ('Pre-Rift')");
    }
  });

  it('adds the group condition to both the count and the page query', async () => {
    hasPlayFormatColumn = true;
    await getEvents(query({ eventGroup: 'Competitive', eventType: 'Nexus Cup', lat: '37.77', lng: '-122.42' }));

    const [count, page] = eventQueries();
    for (const q of [count, page]) {
      expect(q.sql).toContain("UPPER(TRIM(COALESCE(e.play_format, ''))) IN ('LIMITED_SEALED', 'SEALED', 'LIMITED_DRAFT', 'DRAFT')");
      expect(q.sql).toContain("IN ('Summoner Skirmish', 'Nexus Cup', 'Challenge Series', 'Showdown Series', 'Regional', 'Continental', 'World Championship')");
      expect(q.sql).toContain('e.event_type = $1');
      // Every numbered placeholder has a value, and no value is left over.
      expect(Math.max(...placeholders(q.sql))).toBe(q.params.length);
    }
    expect(count.params[0]).toBe('Nexus Cup');
    expect(page.params.slice(-2)).toEqual([100, 0]);
  });

  it('does not look the column up again once it has been seen', async () => {
    hasPlayFormatColumn = true;
    await getEvents(query({ eventGroup: 'other' }));
    expect(queries.some(q => q.sql.includes('information_schema.columns'))).toBe(false);
    expect(eventQueries()[0].sql).toContain("COALESCE(e.play_format, '')");
  });

  it('leaves a query without eventGroup untouched', async () => {
    await getEvents(query({ eventType: 'Nexus Night' }));
    expect(queries).toHaveLength(2);
    for (const q of queries) {
      expect(q.sql).not.toContain('COALESCE');
      expect(Math.max(...placeholders(q.sql))).toBe(q.params.length);
    }
  });
});
