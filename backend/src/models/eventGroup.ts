/**
 * Event groups: the three colour groups the calendar shows, plus Other.
 *
 * The rule, applied in this order:
 *
 *   limited      gameFormat is Sealed or Draft, or eventType is Pre-Rift
 *                (rows stored before gameFormat existed have no format, and
 *                every Pre-Rift is a limited event)
 *   competitive  otherwise, eventType is Summoner Skirmish, Nexus Cup or
 *                Challenge Series
 *   casual       otherwise, eventType is Nexus Night, Open Play or Learn to Play
 *   other        everything else
 *
 * frontend/src/utils/eventGroups.ts implements the same rule; change both
 * together.
 */

export const EVENT_GROUPS = ['limited', 'casual', 'competitive', 'other'] as const;

export type EventGroup = (typeof EVENT_GROUPS)[number];

const LIMITED_GAME_FORMATS: readonly string[] = ['Sealed', 'Draft'];
const LIMITED_EVENT_TYPES: readonly string[] = ['Pre-Rift'];
const COMPETITIVE_EVENT_TYPES: readonly string[] = ['Summoner Skirmish', 'Nexus Cup', 'Challenge Series'];
const CASUAL_EVENT_TYPES: readonly string[] = ['Nexus Night', 'Open Play', 'Learn to Play'];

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
 * Pass `hasGameFormatColumn: false` for a database the scraper has not migrated
 * yet: every row is then treated as having no game format.
 */
export function eventGroupSqlCondition(group: EventGroup, hasGameFormatColumn = true): string {
  const eventType = `COALESCE(e.event_type, '')`;
  const gameFormat = hasGameFormatColumn ? `COALESCE(e.game_format, '')` : `''`;
  const limited =
    `(${gameFormat} IN (${sqlList(LIMITED_GAME_FORMATS)}) OR ${eventType} IN (${sqlList(LIMITED_EVENT_TYPES)}))`;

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
