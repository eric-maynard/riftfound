/**
 * Event groups: the three colour groups the calendar shows, plus Other.
 *
 * The rule, applied in this order:
 *
 *   limited      gameFormat is Sealed or Draft, or eventType is Pre-Rift
 *                (rows stored before the format was captured have none, and
 *                every Pre-Rift is a limited event)
 *   competitive  otherwise, eventType is Summoner Skirmish, Nexus Cup,
 *                Challenge Series, Showdown Series, Regional, Continental or
 *                World Championship
 *   casual       otherwise, eventType is Nexus Night, Open Play or Learn to Play
 *   other        everything else
 *
 * frontend/src/lib/eventGroups.ts implements the same rule; change both
 * together.
 */

export const EVENT_GROUPS = ['limited', 'casual', 'competitive', 'other'] as const;

export type EventGroup = (typeof EVENT_GROUPS)[number];

const LIMITED_GAME_FORMATS: readonly string[] = ['Sealed', 'Draft'];
const LIMITED_EVENT_TYPES: readonly string[] = ['Pre-Rift'];
const COMPETITIVE_EVENT_TYPES: readonly string[] = [
  'Summoner Skirmish',
  'Nexus Cup',
  'Challenge Series',
  'Showdown Series',
  'Regional',
  'Continental',
  'World Championship',
];
const CASUAL_EVENT_TYPES: readonly string[] = ['Nexus Night', 'Open Play', 'Learn to Play'];

/**
 * Riot's event `format` enum, as the scraper stores it verbatim in `playFormat`
 * / `play_format`, -> the API's `gameFormat`. The scraper deliberately does not
 * normalise ("readers map it"); this is that reader. The bare SEALED / DRAFT
 * spellings are accepted beside Riot's LIMITED_ ones.
 */
const GAME_FORMATS: Readonly<Record<string, string>> = {
  CONSTRUCTED: 'Constructed',
  LIMITED_SEALED: 'Sealed',
  SEALED: 'Sealed',
  LIMITED_DRAFT: 'Draft',
  DRAFT: 'Draft',
};

/** Riot's `playerFormat` enum, stored verbatim -> the API's `playerFormat`. */
const PLAYER_FORMATS: Readonly<Record<string, string>> = {
  ONE_V_ONE: '1v1',
  TWO_V_TWO: '2v2',
};

/**
 * Display value for a stored enum. A value that is not in `names` is
 * title-cased ('LIMITED_CUBE' -> 'Limited Cube') so a new enum value shows up
 * under its own name; null for a missing value and for anything that is not
 * enum-shaped.
 */
function enumDisplayName(value: unknown, names: Readonly<Record<string, string>>): string | null {
  if (typeof value !== 'string') return null;
  const key = value.trim().toUpperCase();
  if (Object.hasOwn(names, key)) return names[key];
  if (!/^[A-Z0-9]+(_[A-Z0-9]+)*$/.test(key) || key.length > 64) return null;
  return key
    .split('_')
    .map(word => word[0] + word.slice(1).toLowerCase())
    .join(' ');
}

/** Stored `playFormat` -> 'Constructed' | 'Sealed' | 'Draft' (null when missing). */
export function mapGameFormat(playFormat: unknown): string | null {
  return enumDisplayName(playFormat, GAME_FORMATS);
}

/** Stored `playerFormat` -> '1v1' | '2v2' (null when missing). */
export function mapPlayerFormat(playerFormat: unknown): string | null {
  return enumDisplayName(playerFormat, PLAYER_FORMATS);
}

/** The stored `playFormat` values that mean a limited event, for the SQL form of the rule. */
const LIMITED_PLAY_FORMATS: readonly string[] = Object.keys(GAME_FORMATS).filter(raw =>
  LIMITED_GAME_FORMATS.includes(GAME_FORMATS[raw])
);

export function eventGroup(event: { eventType?: string | null; gameFormat?: string | null }): EventGroup {
  const eventType = event.eventType ?? '';
  const gameFormat = event.gameFormat ?? '';
  if (LIMITED_GAME_FORMATS.includes(gameFormat) || LIMITED_EVENT_TYPES.includes(eventType)) return 'limited';
  if (COMPETITIVE_EVENT_TYPES.includes(eventType)) return 'competitive';
  if (CASUAL_EVENT_TYPES.includes(eventType)) return 'casual';
  return 'other';
}

function sqlList(values: readonly string[]): string {
  return values.map(value => `'${value.replace(/'/g, "''")}'`).join(', ');
}

/**
 * The same rule as a SQL condition over the events table aliased `e` (SQLite
 * and PostgreSQL). `group` must already be a validated EventGroup; every value
 * interpolated here is one of the constants above, never request input.
 * COALESCE keeps NULL columns out of the boolean logic, so a row with no type
 * or no format lands in exactly one group, as it does in eventGroup().
 *
 * The format is read from `play_format`, where the scraper keeps Riot's enum
 * verbatim, so the comparison is against the raw spellings mapGameFormat()
 * turns into Sealed / Draft.
 *
 * Pass `hasPlayFormatColumn: false` for a database without that column (a
 * PostgreSQL one created from an older init.sql): every row is then treated as
 * having no format.
 */
export function eventGroupSqlCondition(group: EventGroup, hasPlayFormatColumn = true): string {
  const eventType = `COALESCE(e.event_type, '')`;
  const playFormat = hasPlayFormatColumn ? `UPPER(TRIM(COALESCE(e.play_format, '')))` : `''`;
  const limited =
    `(${playFormat} IN (${sqlList(LIMITED_PLAY_FORMATS)}) OR ${eventType} IN (${sqlList(LIMITED_EVENT_TYPES)}))`;

  switch (group) {
    case 'limited':
      return limited;
    case 'competitive':
      return `(NOT ${limited} AND ${eventType} IN (${sqlList(COMPETITIVE_EVENT_TYPES)}))`;
    case 'casual':
      return `(NOT ${limited} AND ${eventType} IN (${sqlList(CASUAL_EVENT_TYPES)}))`;
    case 'other':
      return `(NOT ${limited} AND ${eventType} NOT IN (${sqlList([...COMPETITIVE_EVENT_TYPES, ...CASUAL_EVENT_TYPES])}))`;
  }
}
