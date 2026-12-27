import { describe, it, expect } from 'vitest';
import { EVENT_GROUPS, eventGroup, eventGroupSqlCondition } from '../models/eventGroup.js';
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
      expect(sql).toContain("COALESCE(e.game_format, '')");
      expect(sql).toContain("COALESCE(e.event_type, '')");
      expect(sql).not.toMatch(/[;?$]/);
    }
  });

  it('does not reference game_format when the column does not exist yet', () => {
    for (const group of EVENT_GROUPS) {
      expect(eventGroupSqlCondition(group, false)).not.toContain('game_format');
    }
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
