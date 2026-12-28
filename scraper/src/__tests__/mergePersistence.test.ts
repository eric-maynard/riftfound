import { describe, it, expect } from 'vitest';
import { mergedFieldChanges, preserveMergedFields } from '../merge.js';

const START = '2026-10-16T01:00:00.000Z';

/** A row after a playriftbound field-merge. */
const mergedRow = {
  startDate: START,
  eventType: 'Pre-Rift',
  url: 'https://playriftbound.com/en-us/events/abc',
  playerCount: 12,
  capacity: 16,
  price: '$40.00',
  playFormat: 'SEALED',
  sources: ['uvs', 'playriftbound'],
};

/** The bare UVS record a worker writes for the same event. */
const uvsWrite = {
  startDate: START,
  eventType: 'Nexus Night',
  url: null,
  playerCount: 12,
  capacity: 16,
  price: '$40.00',
  // A UVS worker has no format field, so its write always carries null.
  playFormat: null,
  sources: ['uvs'],
};

describe('preserveMergedFields', () => {
  it('keeps the merged type, url and sources when the UVS pass re-writes a merged row', () => {
    const result = preserveMergedFields(uvsWrite, mergedRow, START);
    expect(result.eventType).toBe('Pre-Rift');
    expect(result.url).toBe(mergedRow.url);
    expect(result.sources).toEqual(['uvs', 'playriftbound']);
    // Riot owns playFormat and only ever learns it at discovery time, so a UVS
    // re-write dropping it would lose it permanently for that event.
    expect(result.playFormat).toBe('SEALED');
    expect(mergedFieldChanges(mergedRow, result)).toBeNull();
  });

  it("keeps Riot's player format when the UVS pass re-writes a merged row", () => {
    const merged = { ...mergedRow, eventType: 'Nexus Cup', playFormat: 'LIMITED_DRAFT', playerFormat: 'TWO_V_TWO' };
    const result = preserveMergedFields({ ...uvsWrite, playerFormat: null }, merged, START);
    expect(result.playFormat).toBe('LIMITED_DRAFT');
    expect(result.playerFormat).toBe('TWO_V_TWO');
    expect(mergedFieldChanges(merged, result)).toBeNull();
  });

  it('lets UVS values win where they are present', () => {
    const result = preserveMergedFields({ ...uvsWrite, price: '$45.00', playerCount: 14 }, mergedRow, START);
    expect(result.price).toBe('$45.00');
    expect(result.playerCount).toBe(14);
  });

  it('drops the merge when the UVS event was retimed', () => {
    const result = preserveMergedFields(uvsWrite, mergedRow, '2026-10-17T01:00:00.000Z');
    expect(result).toBe(uvsWrite);
  });

  it('does nothing for rows that were never merged, or for playriftbound writes', () => {
    expect(preserveMergedFields(uvsWrite, { ...mergedRow, sources: ['uvs'] }, START)).toBe(uvsWrite);
    const prbWrite = { ...uvsWrite, sources: ['playriftbound'] };
    expect(preserveMergedFields(prbWrite, mergedRow, START)).toBe(prbWrite);
  });
});

describe('mergedFieldChanges', () => {
  it('returns only the merge-owned attributes that differ', () => {
    expect(mergedFieldChanges(uvsWrite, mergedRow)).toEqual({
      eventType: 'Pre-Rift',
      url: mergedRow.url,
      playFormat: 'SEALED',
      sources: ['uvs', 'playriftbound'],
    });
  });

  it('writes the player format onto a stored row that predates it', () => {
    // mergedRow has no playerFormat key at all, like an item written before the field.
    expect(mergedFieldChanges(mergedRow, { ...mergedRow, playerFormat: 'TWO_V_TWO' })).toEqual({
      playerFormat: 'TWO_V_TWO',
    });
    expect(mergedFieldChanges(mergedRow, { ...mergedRow, playerFormat: null })).toBeNull();
  });

  it('treats undefined and null as equal', () => {
    expect(mergedFieldChanges({ url: undefined, sources: null }, { url: null, sources: [] })).toBeNull();
  });
});
