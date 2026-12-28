import { describe, it, expect } from 'vitest';
import { mapEventType, RIOT_TOURNAMENT_TYPES } from '../sources/playriftbound.js';
import { DEFAULT_WHR_OPTIONS, tierWeightFor } from '../ranking/whr.js';
import { DEFAULT_PRERELEASE_OPTIONS } from '../ranking/sets.js';

/**
 * The rating pass keys on the *mapped* event type names: `tierWeights` and the
 * validation ladder in ranking/validate.ts are keyed on them, and
 * `prereleaseTypes` decides which set an event counts towards. Those names are
 * copied onto every results fact and outlive the event rows, so a rename here
 * would silently stop matching history.
 *
 * mapEventType changed in one respect - an unknown enum value is now
 * title-cased instead of becoming `Other` - and this pins that the change is
 * invisible to the rating pass.
 */
describe('event type names the rating pass keys on', () => {
  // The names as ranking/validate.ts spells them, in its ladder order.
  const RANKING_NAMES = [
    'World Championship',
    'Continental',
    'Regional',
    'Showdown Series',
    'Challenge Series',
    'Nexus Cup',
    'Summoner Skirmish',
    'Pre-Rift',
    'Nexus Night',
    'Open Play',
    'Learn to Play',
  ];

  it("produces exactly the ranking's names for Riot's enum, no more and no fewer", () => {
    expect(RIOT_TOURNAMENT_TYPES.map(mapEventType).sort()).toEqual([...RANKING_NAMES].sort());
  });

  it('lands every mapped name on its own tier weight', () => {
    const weights = Object.fromEntries(RANKING_NAMES.map((name, index) => [name, index + 2]));
    const options = { tierWeights: weights, defaultTierWeight: 1 };
    for (const type of RIOT_TOURNAMENT_TYPES) {
      const name = mapEventType(type);
      expect(tierWeightFor(name, options), name).toBe(weights[name]);
    }
  });

  it('still treats Pre-Rift as the prerelease type', () => {
    expect(DEFAULT_PRERELEASE_OPTIONS.prereleaseTypes).toContain(mapEventType('PRE_RIFT'));
  });

  it('gives a title-cased unknown type the default tier weight, as Other got before', () => {
    const unknown = mapEventType('SOME_NEW_TIER');
    expect(unknown).toBe('Some New Tier');
    const options = { tierWeights: { 'Nexus Night': 2, 'Summoner Skirmish': 3 }, defaultTierWeight: 1 };
    expect(tierWeightFor(unknown, options)).toBe(tierWeightFor('Other', options));
    expect(tierWeightFor(unknown, DEFAULT_WHR_OPTIONS)).toBe(DEFAULT_WHR_OPTIONS.defaultTierWeight);
    // And it is not mistaken for a prerelease.
    expect(DEFAULT_PRERELEASE_OPTIONS.prereleaseTypes).not.toContain(unknown);
  });
});
