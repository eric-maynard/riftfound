import { describe, it, expect } from 'vitest';
import {
  EVENT_GROUPS,
  eventBadges,
  eventColor,
  eventGroup,
  eventGroupInfo,
  parseGroupFilter,
} from '../eventGroups';

describe('EVENT_GROUPS', () => {
  it('offers the three groups plus Other, in the three existing colours plus the slate', () => {
    expect(EVENT_GROUPS.map(g => g.id)).toEqual(['competitive', 'casual', 'limited', 'other']);
    expect(Object.fromEntries(EVENT_GROUPS.map(g => [g.label, g.color]))).toEqual({
      Limited: '#73d393',
      Competitive: '#ff79c6',
      Casual: '#bd93f9',
      // Not Dracula's #6272a4: that slate fails AA against the chip's own label
      // (2.39:1), which is why this branch had already moved the Other chip.
      Other: '#9ea8c7',
    });
  });
});

// Same cases as backend/src/__tests__/eventGroup.test.ts: the two copies of the
// rule must agree.
describe('eventGroup', () => {
  it('puts sealed and draft events in Limited whatever their type', () => {
    expect(eventGroup({ eventType: 'Nexus Cup', gameFormat: 'Draft' })).toBe('limited');
    expect(eventGroup({ eventType: 'Nexus Cup', gameFormat: 'Sealed' })).toBe('limited');
    expect(eventGroup({ eventType: 'Nexus Night', gameFormat: 'Sealed' })).toBe('limited');
    expect(eventGroup({ eventType: 'Summoner Skirmish', gameFormat: 'Draft' })).toBe('limited');
    expect(eventGroup({ eventType: null, gameFormat: 'Draft' })).toBe('limited');
  });

  it('puts a Pre-Rift with no game format in Limited (events cached or stored before the field existed)', () => {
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
    expect(eventGroup({ eventType: 'nexus night' })).toBe('other');
  });
});

describe('eventColor', () => {
  it('keeps the colours the three original types had', () => {
    expect(eventColor({ eventType: 'Summoner Skirmish' })).toBe('#ff79c6');
    expect(eventColor({ eventType: 'Nexus Night' })).toBe('#bd93f9');
    expect(eventColor({ eventType: 'Pre-Rift' })).toBe('#73d393');
    expect(eventColor({ eventType: 'Other' })).toBe('#9ea8c7');
    expect(eventColor({ eventType: null })).toBe('#9ea8c7');
  });

  it('colours the newer types by group, and a limited event green whatever its type', () => {
    expect(eventColor({ eventType: 'Nexus Cup', gameFormat: 'Constructed' })).toBe('#ff79c6');
    expect(eventColor({ eventType: 'Challenge Series', gameFormat: 'Constructed' })).toBe('#ff79c6');
    expect(eventColor({ eventType: 'Open Play', gameFormat: 'Constructed' })).toBe('#bd93f9');
    expect(eventColor({ eventType: 'Learn to Play' })).toBe('#bd93f9');
    expect(eventColor({ eventType: 'Nexus Cup', gameFormat: 'Draft' })).toBe('#73d393');
    expect(eventColor({ eventType: 'Nexus Night', gameFormat: 'Sealed' })).toBe('#73d393');
  });

  it('looks a group up by id', () => {
    expect(eventGroupInfo('limited')).toEqual({ id: 'limited', label: 'Limited', color: '#73d393' });
  });
});

describe('parseGroupFilter', () => {
  it('maps the values old shared links carry to their group', () => {
    expect(parseGroupFilter('Summoner Skirmish')).toBe('competitive');
    expect(parseGroupFilter('Nexus Night')).toBe('casual');
    expect(parseGroupFilter('Pre-Rift')).toBe('limited');
    expect(parseGroupFilter('Other')).toBe('other');
  });

  it('maps the newer type names the same way', () => {
    expect(parseGroupFilter('Nexus Cup')).toBe('competitive');
    expect(parseGroupFilter('Challenge Series')).toBe('competitive');
    expect(parseGroupFilter('Open Play')).toBe('casual');
    expect(parseGroupFilter('Learn to Play')).toBe('casual');
  });

  it('accepts group ids and labels in any case', () => {
    expect(parseGroupFilter('limited')).toBe('limited');
    expect(parseGroupFilter('Casual')).toBe('casual');
    expect(parseGroupFilter('COMPETITIVE')).toBe('competitive');
    expect(parseGroupFilter(' other ')).toBe('other');
    expect(parseGroupFilter('pre-rift')).toBe('limited');
  });

  it('returns null for a missing or unknown value', () => {
    expect(parseGroupFilter(null)).toBeNull();
    expect(parseGroupFilter(undefined)).toBeNull();
    expect(parseGroupFilter('')).toBeNull();
    expect(parseGroupFilter('Multiplayer')).toBeNull();
    expect(parseGroupFilter('constructor')).toBeNull();
  });

  it('only ever returns a group the filter offers', () => {
    const ids = EVENT_GROUPS.map(g => g.id);
    for (const value of ['Summoner Skirmish', 'Nexus Night', 'Pre-Rift', 'Other', 'limited']) {
      expect(ids).toContain(parseGroupFilter(value));
    }
  });
});

describe('eventBadges', () => {
  it('calls out Draft, Sealed and 2v2', () => {
    expect(eventBadges({ gameFormat: 'Draft', playerFormat: '2v2' })).toEqual(['Draft', '2v2']);
    expect(eventBadges({ gameFormat: 'Sealed', playerFormat: '1v1' })).toEqual(['Sealed']);
    expect(eventBadges({ gameFormat: 'Constructed', playerFormat: '2v2' })).toEqual(['2v2']);
  });

  it('shows nothing for the default formats or for events without the fields', () => {
    expect(eventBadges({ gameFormat: 'Constructed', playerFormat: '1v1' })).toEqual([]);
    expect(eventBadges({ gameFormat: null, playerFormat: null })).toEqual([]);
    expect(eventBadges({})).toEqual([]);
    expect(eventBadges({ gameFormat: 'Limited Cube', playerFormat: 'Free For All' })).toEqual([]);
  });
});
