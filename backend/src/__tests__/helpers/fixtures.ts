import type { EventGroup } from '../../models/eventGroup.js';

/** One stored event per case the group rule has to get right. */
export interface EventCase {
  id: string;
  eventType: string | null;
  /**
   * What the API returns. `undefined` = stored before the field existed (no
   * attribute / NULL column). The stored form is Riot's raw enum: see
   * storedFormats().
   */
  gameFormat?: string | null;
  playerFormat?: string | null;
  group: EventGroup;
}

const RAW_PLAY_FORMAT: Record<string, string> = {
  Constructed: 'CONSTRUCTED',
  Sealed: 'LIMITED_SEALED',
  Draft: 'LIMITED_DRAFT',
  'Limited Cube': 'LIMITED_CUBE',
};
const RAW_PLAYER_FORMAT: Record<string, string> = { '1v1': 'ONE_V_ONE', '2v2': 'TWO_V_TWO' };

/**
 * A case's formats as the scraper stores them: Riot's enums verbatim, in
 * `playFormat` (`play_format`) and `playerFormat` (`player_format`).
 */
export function storedFormats(c: EventCase): { playFormat?: string | null; playerFormat?: string | null } {
  return {
    playFormat: c.gameFormat == null ? c.gameFormat : RAW_PLAY_FORMAT[c.gameFormat],
    playerFormat: c.playerFormat == null ? c.playerFormat : RAW_PLAYER_FORMAT[c.playerFormat],
  };
}

export const EVENT_CASES: EventCase[] = [
  // Rows written before gameFormat / playerFormat existed
  { id: 'legacy-pre-rift', eventType: 'Pre-Rift', group: 'limited' },
  { id: 'legacy-nexus-night', eventType: 'Nexus Night', group: 'casual' },
  { id: 'legacy-summoner-skirmish', eventType: 'Summoner Skirmish', group: 'competitive' },
  { id: 'legacy-other', eventType: 'Other', group: 'other' },
  { id: 'legacy-no-type', eventType: null, group: 'other' },

  // Rows with the new fields
  { id: 'pre-rift-sealed', eventType: 'Pre-Rift', gameFormat: 'Sealed', playerFormat: '1v1', group: 'limited' },
  { id: 'nexus-cup-draft-2v2', eventType: 'Nexus Cup', gameFormat: 'Draft', playerFormat: '2v2', group: 'limited' },
  { id: 'nexus-cup-sealed', eventType: 'Nexus Cup', gameFormat: 'Sealed', playerFormat: '1v1', group: 'limited' },
  { id: 'nexus-night-sealed', eventType: 'Nexus Night', gameFormat: 'Sealed', playerFormat: '1v1', group: 'limited' },
  { id: 'nexus-cup-constructed', eventType: 'Nexus Cup', gameFormat: 'Constructed', playerFormat: '1v1', group: 'competitive' },
  { id: 'challenge-series', eventType: 'Challenge Series', gameFormat: 'Constructed', playerFormat: '1v1', group: 'competitive' },
  { id: 'summoner-skirmish', eventType: 'Summoner Skirmish', gameFormat: 'Constructed', playerFormat: '1v1', group: 'competitive' },
  { id: 'nexus-night', eventType: 'Nexus Night', gameFormat: 'Constructed', playerFormat: '1v1', group: 'casual' },
  { id: 'open-play', eventType: 'Open Play', gameFormat: 'Constructed', playerFormat: null, group: 'casual' },
  { id: 'learn-to-play', eventType: 'Learn to Play', gameFormat: null, playerFormat: null, group: 'casual' },
  { id: 'unknown-type', eventType: 'Some New Type', gameFormat: 'Constructed', playerFormat: '1v1', group: 'other' },
  { id: 'unknown-type-draft', eventType: 'Some New Type', gameFormat: 'Draft', playerFormat: '1v1', group: 'limited' },
  { id: 'unknown-format', eventType: 'Nexus Cup', gameFormat: 'Limited Cube', playerFormat: '1v1', group: 'competitive' },
];

export function idsInGroup(group: EventGroup): string[] {
  return EVENT_CASES.filter(c => c.group === group).map(c => c.id).sort();
}

/** San Francisco; every fixture event sits here. */
export const FIXTURE_LAT = 37.7749;
export const FIXTURE_LNG = -122.4194;

/** Start time shared by the fixture events: two days from now, inside every default query window. */
export function fixtureStartDate(): Date {
  return new Date(Date.now() + 2 * 86_400_000);
}
