import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * No PostgreSQL server here: `pg` is replaced by a pool that records the SQL it
 * is given. That is enough to check the statements stay consistent (every
 * column has a placeholder and a value in the same position), not that
 * PostgreSQL accepts them.
 */
const pg = vi.hoisted(() => ({
  queries: [] as { sql: string; params?: unknown[] }[],
  failNextAlter: false,
}));

vi.mock('../config.js', () => ({
  env: { DB_TYPE: 'postgres', DB_HOST: 'localhost', DB_PORT: 5432, DB_NAME: 'riftfound', DB_USER: 'test', DB_PASSWORD: 'test' },
}));
vi.mock('pg', () => ({
  Pool: class {
    async query(sql: string, params?: unknown[]) {
      pg.queries.push({ sql, params });
      if (/^\s*ALTER TABLE/i.test(sql) && pg.failNextAlter) {
        pg.failNextAlter = false;
        throw new Error('relation "events" does not exist');
      }
      return { rows: [{ created: true }], rowCount: 1 };
    }
    async end() {}
  },
}));

import { closePool, upsertEventWithStore, type ScrapedEvent } from '../database.js';

const nexusCup: ScrapedEvent = {
  externalId: 'prb-117248820934100462',
  name: 'Saturday 2v2 Draft Nexus Cup',
  startDate: new Date('2027-01-09T19:00:00Z'),
  eventType: 'Nexus Cup',
  playFormat: 'LIMITED_DRAFT',
  playerFormat: 'TWO_V_TWO',
  sources: ['playriftbound'],
};

const isAlter = (q: { sql: string }) => /^\s*ALTER TABLE events/i.test(q.sql);
const isInsert = (q: { sql: string }) => /^\s*INSERT INTO events/i.test(q.sql);

beforeEach(() => {
  pg.queries.length = 0;
  pg.failNextAlter = false;
});

afterEach(async () => {
  await closePool();
});

describe("PostgreSQL storage of Riot's event format and player format", () => {
  it('adds the columns idempotently, once, before the first event write', async () => {
    await upsertEventWithStore(nexusCup, null);
    await upsertEventWithStore(nexusCup, null);

    expect(pg.queries.map(q => (isAlter(q) ? 'alter' : isInsert(q) ? 'insert' : 'other'))).toEqual([
      'alter', 'insert', 'insert',
    ]);
    const alter = pg.queries[0].sql;
    expect(alter).toMatch(/ADD COLUMN IF NOT EXISTS play_format\b/);
    expect(alter).toMatch(/ADD COLUMN IF NOT EXISTS player_format\b/);
  });

  it('writes both fields in the position their columns are listed', async () => {
    await upsertEventWithStore(nexusCup, null);
    const insert = pg.queries.find(isInsert)!;

    const columns = insert.sql.slice(insert.sql.indexOf('(') + 1, insert.sql.indexOf(') VALUES')).split(',').map(c => c.trim());
    const values = insert.sql.slice(insert.sql.indexOf('VALUES (') + 8, insert.sql.indexOf('ON CONFLICT')).trim().replace(/\)$/, '').split(',').map(v => v.trim());
    const params = insert.params!;

    // One value per column, numbered placeholders in order, the last one NOW() for scraped_at.
    expect(values).toHaveLength(columns.length);
    expect(values.slice(0, -1)).toEqual(params.map((_, i) => `$${i + 1}`));
    expect(columns[columns.length - 1]).toBe('scraped_at');

    expect(params[columns.indexOf('play_format')]).toBe('LIMITED_DRAFT');
    expect(params[columns.indexOf('player_format')]).toBe('TWO_V_TWO');
    expect(params[columns.indexOf('event_type')]).toBe('Nexus Cup');
    expect(params[columns.indexOf('external_id')]).toBe('prb-117248820934100462');

    expect(insert.sql).toMatch(/play_format = EXCLUDED\.play_format/);
    expect(insert.sql).toMatch(/player_format = EXCLUDED\.player_format/);
  });

  it('writes NULL for an event with neither field', async () => {
    await upsertEventWithStore({ externalId: '1039321', name: 'Thursday Nexus Nights', startDate: new Date('2027-01-07T01:00:00Z') }, null);
    const insert = pg.queries.find(isInsert)!;
    const columns = insert.sql.slice(insert.sql.indexOf('(') + 1, insert.sql.indexOf(') VALUES')).split(',').map(c => c.trim());
    expect(insert.params![columns.indexOf('play_format')]).toBeNull();
    expect(insert.params![columns.indexOf('player_format')]).toBeNull();
  });

  it('retries the column migration after a failure instead of caching it', async () => {
    pg.failNextAlter = true;
    await expect(upsertEventWithStore(nexusCup, null)).rejects.toThrow('relation "events" does not exist');
    expect(pg.queries.filter(isInsert)).toHaveLength(0);

    await upsertEventWithStore(nexusCup, null);
    expect(pg.queries.filter(isAlter)).toHaveLength(2);
    expect(pg.queries.filter(isInsert)).toHaveLength(1);
  });
});
