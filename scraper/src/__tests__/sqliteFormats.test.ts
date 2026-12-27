import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

const env = vi.hoisted(() => ({ DB_TYPE: 'sqlite', SQLITE_PATH: '' }));
vi.mock('../config.js', () => ({ env }));
vi.mock('better-sqlite3', async () => {
  const { sqliteDriverModule } = await import('./helpers/sqliteDriver.js');
  return sqliteDriverModule(() => vi.importActual('better-sqlite3'));
});

import { closePool, upsertEventWithStore, type ScrapedEvent } from '../database.js';

/** The events table exactly as the scraper created it before the format columns existed. */
const LEGACY_EVENTS_TABLE = `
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
    organizer TEXT,
    player_count INTEGER,
    price TEXT,
    url TEXT,
    image_url TEXT,
    sources TEXT,
    shop_id INTEGER,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')),
    scraped_at TEXT NOT NULL
  );
`;

function nexusCup(overrides: Partial<ScrapedEvent> = {}): ScrapedEvent {
  return {
    externalId: 'prb-117248820934100462',
    name: 'Saturday 2v2 Draft Nexus Cup',
    latitude: 37.020373,
    longitude: -121.5604812,
    startDate: new Date('2027-01-09T19:00:00Z'),
    eventType: 'Nexus Cup',
    gameFormat: 'Draft',
    playerFormat: '2v2',
    capacity: 16,
    price: '$25.00',
    sources: ['playriftbound'],
    ...overrides,
  };
}

interface StoredRow {
  external_id: string;
  event_type: string | null;
  game_format: string | null;
  player_format: string | null;
  capacity: number | null;
  sources: string | null;
}

let dir: string;

function readRow(externalId: string): StoredRow | undefined {
  const db = new Database(env.SQLITE_PATH);
  try {
    return db.prepare('SELECT * FROM events WHERE external_id = ?').get(externalId) as StoredRow | undefined;
  } finally {
    db.close();
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'riftfound-sqlite-'));
  env.SQLITE_PATH = join(dir, 'events.db');
});

afterEach(async () => {
  await closePool();
  rmSync(dir, { recursive: true, force: true });
});

describe('SQLite storage of game format and player format', () => {
  it('stores both fields on insert', async () => {
    const result = await upsertEventWithStore(nexusCup(), null);
    expect(result.created).toBe(true);
    expect(readRow('prb-117248820934100462')).toMatchObject({
      event_type: 'Nexus Cup',
      game_format: 'Draft',
      player_format: '2v2',
      capacity: 16,
      sources: 'playriftbound',
    });
  });

  it('updates both fields when the event is scraped again', async () => {
    await upsertEventWithStore(nexusCup({ gameFormat: null, playerFormat: null }), null);
    expect(readRow('prb-117248820934100462')).toMatchObject({ game_format: null, player_format: null });

    const result = await upsertEventWithStore(nexusCup(), null);
    expect(result.created).toBe(false);
    expect(readRow('prb-117248820934100462')).toMatchObject({ game_format: 'Draft', player_format: '2v2' });
  });

  it('stores NULL for an event that has neither field', async () => {
    const legacyShaped: ScrapedEvent = {
      externalId: '1039321',
      name: 'Thursday Nexus Nights',
      startDate: new Date('2027-01-07T01:00:00Z'),
      eventType: 'Nexus Night',
      sources: ['uvs'],
    };
    await upsertEventWithStore(legacyShaped, null);
    expect(readRow('1039321')).toMatchObject({ event_type: 'Nexus Night', game_format: null, player_format: null });
  });

  it('adds the columns to a database created before they existed, keeping its rows', async () => {
    const old = new Database(env.SQLITE_PATH);
    old.exec(LEGACY_EVENTS_TABLE);
    old.prepare(
      `INSERT INTO events (external_id, name, start_date, event_type, scraped_at) VALUES (?, ?, ?, ?, datetime('now'))`
    ).run('prb-117248820934100462', 'Saturday 2v2 Draft Nexus Cup', '2027-01-09T19:00:00.000Z', 'Other');
    old.prepare(
      `INSERT INTO events (external_id, name, start_date, event_type, scraped_at) VALUES (?, ?, ?, ?, datetime('now'))`
    ).run('1039321', 'Thursday Nexus Nights', '2027-01-07T01:00:00.000Z', 'Nexus Night');
    old.close();

    // The next scrape of the first event fills the new columns in.
    const result = await upsertEventWithStore(nexusCup(), null);
    expect(result.created).toBe(false);
    expect(readRow('prb-117248820934100462')).toMatchObject({
      event_type: 'Nexus Cup',
      game_format: 'Draft',
      player_format: '2v2',
    });
    // The untouched legacy row is still there, with NULL in both new columns.
    expect(readRow('1039321')).toMatchObject({ event_type: 'Nexus Night', game_format: null, player_format: null });
  });

  it('runs the migration again without error on an up-to-date database', async () => {
    await upsertEventWithStore(nexusCup(), null);
    await closePool();
    await upsertEventWithStore(nexusCup({ playerFormat: '1v1' }), null);
    expect(readRow('prb-117248820934100462')).toMatchObject({ game_format: 'Draft', player_format: '1v1' });
  });
});
