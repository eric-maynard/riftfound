import { describe, it, expect } from 'vitest';
import { EVENT_GROUPS, eventGroup, eventGroupSqlCondition, mapGameFormat, mapPlayerFormat } from '../models/eventGroup.js';
import { EventQuerySchema } from '../models/event.js';
import { EVENT_CASES } from './helpers/fixtures.js';

describe('eventGroup', () => {
  it('puts sealed and draft events in Limited whatever their type', () => {
    expect(eventGroup({ eventType: 'Nexus Cup', gameFormat: 'Draft' })).toBe('limited');
    expect(eventGroup({ eventType: 'Nexus Cup', gameFormat: 'Sealed' })).toBe('limited');
    expect(eventGroup({ eventType: 'Nexus Night', gameFormat: 'Sealed' })).toBe('limited');
    expect(eventGroup({ eventType: 'Summoner Skirmish', gameFormat: 'Draft' })).toBe('limited');
    expect(eventGroup({ eventType: null, gameFormat: 'Draft' })).toBe('limited');
  });

  it('puts a Pre-Rift with no game format in Limited (rows stored before the field existed)', () => {
    expect(eventGroup({ eventType: 'Pre-Rift' })).toBe('limited');
    expect(eventGroup({ eventType: 'Pre-Rift', gameFormat: null })).toBe('limited');
    expect(eventGroup({ eventType: 'Pre-Rift', gameFormat: 'Sealed' })).toBe('limited');
  });

  it('puts the constructed tournament types in Competitive', () => {
    expect(eventGroup({ eventType: 'Summoner Skirmish', gameFormat: 'Constructed' })).toBe('competitive');
    expect(eventGroup({ eventType: 'Nexus Cup', gameFormat: 'Constructed' })).toBe('competitive');
    expect(eventGroup({ eventType: 'Challenge Series', gameFormat: 'Constructed' })).toBe('competitive');
    for (const eventType of ['Showdown Series', 'Regional', 'Continental', 'World Championship']) {
      expect(eventGroup({ eventType, gameFormat: 'Constructed' })).toBe('competitive');
    }
    expect(eventGroup({ eventType: 'Summoner Skirmish' })).toBe('competitive');
  });

  it('puts the casual types in Casual', () => {
    expect(eventGroup({ eventType: 'Nexus Night', gameFormat: 'Constructed' })).toBe('casual');
    expect(eventGroup({ eventType: 'Open Play', gameFormat: 'Constructed' })).toBe('casual');
    expect(eventGroup({ eventType: 'Learn to Play', gameFormat: null })).toBe('casual');
    expect(eventGroup({ eventType: 'Nexus Night' })).toBe('casual');
  });

  it('puts everything else in Other', () => {
    expect(eventGroup({ eventType: 'Other' })).toBe('other');
    expect(eventGroup({ eventType: 'Some New Type', gameFormat: 'Constructed' })).toBe('other');
    expect(eventGroup({ eventType: null, gameFormat: null })).toBe('other');
    expect(eventGroup({})).toBe('other');
    // Type names are matched exactly, as the eventType filter does.
    expect(eventGroup({ eventType: 'nexus night' })).toBe('other');
  });

  it('agrees with the shared fixture cases', () => {
    for (const c of EVENT_CASES) {
      expect(eventGroup(c), c.id).toBe(c.group);
    }
  });
});

describe('eventGroupSqlCondition', () => {
  it('builds a condition for every group from constants only', () => {
    for (const group of EVENT_GROUPS) {
      const sql = eventGroupSqlCondition(group);
      expect(sql).toContain("COALESCE(e.play_format, '')");
      expect(sql).toContain("COALESCE(e.event_type, '')");
      expect(sql).not.toMatch(/[;?$]/);
    }
  });

  it('does not reference play_format when the column does not exist yet', () => {
    for (const group of EVENT_GROUPS) {
      expect(eventGroupSqlCondition(group, false)).not.toContain('play_format');
    }
  });

  it("matches the stored raw spellings that mapGameFormat turns into Sealed or Draft", () => {
    expect(eventGroupSqlCondition('limited')).toContain(
      "UPPER(TRIM(COALESCE(e.play_format, ''))) IN ('LIMITED_SEALED', 'SEALED', 'LIMITED_DRAFT', 'DRAFT')"
    );
  });
});

describe('mapGameFormat', () => {
  // The scraper stores Riot's `format` enum verbatim as playFormat; the API is the reader that maps it.
  it("maps Riot's stored format values", () => {
    expect(mapGameFormat('CONSTRUCTED')).toBe('Constructed');
    expect(mapGameFormat('LIMITED_SEALED')).toBe('Sealed');
    expect(mapGameFormat('LIMITED_DRAFT')).toBe('Draft');
    expect(mapGameFormat('SEALED')).toBe('Sealed');
    expect(mapGameFormat('DRAFT')).toBe('Draft');
    expect(mapGameFormat(' limited_draft ')).toBe('Draft');
  });

  it('title-cases an unknown value and returns null for a missing one', () => {
    expect(mapGameFormat('LIMITED_CUBE')).toBe('Limited Cube');
    expect(mapGameFormat(null)).toBeNull();
    expect(mapGameFormat(undefined)).toBeNull();
    expect(mapGameFormat('')).toBeNull();
    expect(mapGameFormat('<b>draft</b>')).toBeNull();
    expect(mapGameFormat(42)).toBeNull();
    expect(mapGameFormat('constructor')).toBe('Constructor');
    expect(mapGameFormat('__proto__')).toBeNull();
  });

  it('feeds the group rule: a stored limited format is Limited whatever the type', () => {
    expect(eventGroup({ eventType: 'Nexus Cup', gameFormat: mapGameFormat('LIMITED_DRAFT') })).toBe('limited');
    expect(eventGroup({ eventType: 'Nexus Night', gameFormat: mapGameFormat('LIMITED_SEALED') })).toBe('limited');
    expect(eventGroup({ eventType: 'Nexus Cup', gameFormat: mapGameFormat('CONSTRUCTED') })).toBe('competitive');
    expect(eventGroup({ eventType: 'Nexus Cup', gameFormat: mapGameFormat('LIMITED_CUBE') })).toBe('competitive');
  });
});

describe('mapPlayerFormat', () => {
  it("maps Riot's stored player format values", () => {
    expect(mapPlayerFormat('ONE_V_ONE')).toBe('1v1');
    expect(mapPlayerFormat('TWO_V_TWO')).toBe('2v2');
  });

  it('title-cases an unknown value and returns null for a missing one', () => {
    expect(mapPlayerFormat('FREE_FOR_ALL')).toBe('Free For All');
    expect(mapPlayerFormat(null)).toBeNull();
    expect(mapPlayerFormat(undefined)).toBeNull();
    expect(mapPlayerFormat('')).toBeNull();
  });
});

describe('EventQuerySchema eventGroup', () => {
  const parse = (query: Record<string, string>) => EventQuerySchema.safeParse(query);

  it('accepts the four groups, case-insensitively', () => {
    for (const [input, expected] of [
      ['limited', 'limited'],
      ['Casual', 'casual'],
      ['COMPETITIVE', 'competitive'],
      [' Other ', 'other'],
    ]) {
      const result = parse({ eventGroup: input });
      expect(result.success && result.data.eventGroup, input).toBe(expected);
    }
  });

  it('rejects anything else', () => {
    expect(parse({ eventGroup: 'Nexus Night' }).success).toBe(false);
    expect(parse({ eventGroup: "limited' OR 1=1 --" }).success).toBe(false);
    expect(parse({ eventGroup: '' }).success).toBe(false);
  });

  it('is optional and leaves the eventType filter as it was', () => {
    const result = parse({ eventType: 'Nexus Night' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.eventType).toBe('Nexus Night');
      expect(result.data.eventGroup).toBeUndefined();
    }
  });
});
