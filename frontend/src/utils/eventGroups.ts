/**
 * Event groups: the three colour groups the calendar uses, plus Other.
 *
 * This is the one place for the group list, the colours and the rule that puts
 * an event in a group. The rule, applied in this order:
 *
 *   limited      gameFormat is Sealed or Draft, or eventType is Pre-Rift
 *                (events stored or cached before gameFormat existed have no
 *                format, and every Pre-Rift is a limited event)
 *   competitive  otherwise, eventType is Summoner Skirmish, Nexus Cup or
 *                Challenge Series
 *   casual       otherwise, eventType is Nexus Night, Open Play or Learn to Play
 *   other        everything else
 *
 * backend/src/models/eventGroup.ts implements the same rule for the API's
 * `eventGroup` filter; change both together.
 */

export type EventGroupId = 'limited' | 'casual' | 'competitive' | 'other';

export interface EventGroupInfo {
  id: EventGroupId;
  label: string;
  color: string;
}

// In the order the filter lists them. Each group keeps the colour of the event
// type it grew out of, in the order the old type list had (Dracula palette).
export const EVENT_GROUPS: readonly EventGroupInfo[] = [
  { id: 'competitive', label: 'Competitive', color: '#ff79c6' }, // Pink (was Summoner Skirmish)
  { id: 'casual', label: 'Casual', color: '#bd93f9' }, // Purple (was Nexus Night)
  { id: 'limited', label: 'Limited', color: '#73d393' }, // Soft pastel green (was Pre-Rift)
  { id: 'other', label: 'Other', color: '#6272a4' }, // Muted blue-grey
];

const LIMITED_GAME_FORMATS: readonly string[] = ['Sealed', 'Draft'];
const LIMITED_EVENT_TYPES: readonly string[] = ['Pre-Rift'];
const COMPETITIVE_EVENT_TYPES: readonly string[] = ['Summoner Skirmish', 'Nexus Cup', 'Challenge Series'];
const CASUAL_EVENT_TYPES: readonly string[] = ['Nexus Night', 'Open Play', 'Learn to Play'];

type GroupableEvent = { eventType?: string | null; gameFormat?: string | null };

export function eventGroup(event: GroupableEvent): EventGroupId {
  const eventType = event.eventType ?? '';
  const gameFormat = event.gameFormat ?? '';
  if (LIMITED_GAME_FORMATS.includes(gameFormat) || LIMITED_EVENT_TYPES.includes(eventType)) return 'limited';
  if (COMPETITIVE_EVENT_TYPES.includes(eventType)) return 'competitive';
  if (CASUAL_EVENT_TYPES.includes(eventType)) return 'casual';
  return 'other';
}

export function eventGroupInfo(id: EventGroupId): EventGroupInfo {
  return EVENT_GROUPS.find(group => group.id === id) ?? EVENT_GROUPS[EVENT_GROUPS.length - 1];
}

/** The colour an event is drawn in: its group's colour. */
export function eventColor(event: GroupableEvent): string {
  return eventGroupInfo(eventGroup(event)).color;
}

const KNOWN_EVENT_TYPES: readonly string[] = [
  ...LIMITED_EVENT_TYPES,
  ...COMPETITIVE_EVENT_TYPES,
  ...CASUAL_EVENT_TYPES,
];

/**
 * Read a filter value (the `format` URL parameter) as a group.
 *
 * Accepts a group id or label in any case. It also accepts an event type name,
 * because links shared before the groups existed carry one of 'Summoner
 * Skirmish', 'Nexus Night', 'Pre-Rift' or 'Other': those map to the group the
 * type belongs to (Competitive, Casual, Limited, Other) instead of being
 * dropped. Anything else is null (no filter).
 */
export function parseGroupFilter(value: string | null | undefined): EventGroupId | null {
  const wanted = value?.trim().toLowerCase();
  if (!wanted) return null;

  const group = EVENT_GROUPS.find(g => g.id === wanted || g.label.toLowerCase() === wanted);
  if (group) return group.id;

  const legacyType = KNOWN_EVENT_TYPES.find(type => type.toLowerCase() === wanted);
  return legacyType ? eventGroup({ eventType: legacyType }) : null;
}

/**
 * Short labels worth calling out next to an event: Draft, Sealed and 2v2.
 * Constructed and 1v1 are the norm and get no badge.
 */
export function eventBadges(event: { gameFormat?: string | null; playerFormat?: string | null }): string[] {
  const badges: string[] = [];
  if (event.gameFormat === 'Draft' || event.gameFormat === 'Sealed') badges.push(event.gameFormat);
  if (event.playerFormat === '2v2') badges.push('2v2');
  return badges;
}
