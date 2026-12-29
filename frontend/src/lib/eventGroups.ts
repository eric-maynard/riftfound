/**
 * Event groups: the three colour groups the calendar uses, plus Other - the
 * group list, the rule that puts an event in a group, and one chip colour per
 * group, in one place.
 *
 * The calendar grid chip, the "+N more" day list, the type picker's dots and
 * the hover card's tag each carried their own copy of the colour map with a
 * comment saying it had to match the others. That is how a contrast fix gets
 * applied to one chip and quietly missed on the rest.
 *
 * **The rule**, applied in this order:
 *
 *   limited      gameFormat is Sealed or Draft, or eventType is Pre-Rift
 *                (events stored or cached before the format was captured have
 *                none, and every Pre-Rift is a limited event)
 *   competitive  otherwise, eventType is Summoner Skirmish, Nexus Cup,
 *                Challenge Series, Showdown Series, Regional, Continental or
 *                World Championship
 *   casual       otherwise, eventType is Nexus Night, Open Play or Learn to Play
 *   other        everything else, including a type nobody has classified yet
 *
 * backend/src/models/eventGroup.ts implements the same rule for the API's
 * `eventGroup` filter; change both together.
 *
 * **The colours.** Each group keeps the colour of the event type it grew out
 * of, so nothing on the calendar changed colour when types became groups.
 *
 * **The ink is measured against the chip, not against the page.** A chip's
 * label is `--fc-event-text-color` / `.day-event-item`'s colour, both
 * `--color-bg` (#363b43); the trophy's glyph is #21222c. These are solid hex,
 * so there is nothing to composite - but every value here is measured against
 * both inks:
 *
 *   #bd93f9  Casual (was Nexus Night)             label 4.67:1   trophy 6.55:1
 *   #ff79c6  Competitive (was Summoner Skirmish)  label 4.72:1   trophy 6.62:1
 *   #73d393  Limited (was Pre-Rift)               label 6.15:1   trophy 8.62:1
 *   #9ea8c7  Other                                label 4.77:1   trophy 6.68:1
 *
 * `Other` was Dracula's "comment" slate #6272a4. That put its own label at
 * **2.39:1** against AA's 4.5, and no ink could rescue it: pure black only
 * reaches 4.46:1 on that slate. It also held the trophy to **3.36:1**, the
 * binding case across all four chips against the 3:1 graphics floor. So the
 * chip itself had to move. It is lightened along its own hue - 226 held,
 * saturation held at 27%, L 51% -> 70% - which is the same move
 * `--color-text-muted` made away from the same original value, and lands it in
 * the lightness band its three peers already occupy (64-78%).
 *
 * `--color-border` keeps #6272a4 and is deliberately not imported here: a
 * hairline is not text, and the select chevrons drawn in that slate are not
 * text either.
 */

export type EventGroupId = 'limited' | 'casual' | 'competitive' | 'other';

export interface EventGroupInfo {
  id: EventGroupId;
  label: string;
  color: string;
}

// In the order the filter lists them, which is the order the old type list had.
export const EVENT_GROUPS: readonly EventGroupInfo[] = [
  { id: 'competitive', label: 'Competitive', color: '#ff79c6' }, // Pink
  { id: 'casual', label: 'Casual', color: '#bd93f9' }, // Purple
  { id: 'limited', label: 'Limited', color: '#73d393' }, // Soft pastel green
  { id: 'other', label: 'Other', color: '#9ea8c7' }, // Lightened slate - see above
];

/** The fallback chip: an unclassified type is an "Other" event. */
export const OTHER_EVENT_COLOR = EVENT_GROUPS[EVENT_GROUPS.length - 1].color;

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

/** The chip colour an event is drawn in: its group's colour. */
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
