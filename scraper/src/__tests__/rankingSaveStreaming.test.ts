import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { claimRankingAttemptDynamoDB, saveRankingSnapshotDynamoDB } from '../dynamodb.js';
import { sanitizeRankingSnapshot } from '../sanitize.js';
import type { RankingSnapshot } from '../ranking/items.js';

/**
 * The save streams its rows instead of building them all first (the refit was
 * killed at 4.9GB when it did). These pin what streaming must not change: every
 * row lands exactly once, and markers never outrun the rows they vouch for.
 */

type Put = { PutRequest?: { Item: Record<string, unknown> } };
let puts: Record<string, unknown>[] = [];
let respond: (batch: Put[]) => Put[] = () => [];

beforeEach(() => {
  puts = [];
  respond = () => [];
  vi.spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation((async (command: {
    constructor: { name: string };
    input: { RequestItems?: Record<string, Put[]> };
  }) => {
    if (command.constructor.name !== 'BatchWriteCommand') return {};
    const [table, batch] = Object.entries(command.input.RequestItems!)[0];
    expect(batch.length).toBeLessThanOrEqual(25);
    const deferred = respond(batch);
    for (const put of batch) if (!deferred.includes(put) && put.PutRequest) puts.push(put.PutRequest.Item);
    return { UnprocessedItems: deferred.length > 0 ? { [table]: deferred } : {} };
  }) as never);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function snapshot(rows: number): RankingSnapshot {
  return {
    profiles: [],
    history: Array.from({ length: rows }, (_, i) => ({
      playerId: `p-${i}`, scope: 'all', date: '2026-12-01', rating: 1200 + i,
      uncertainty: 90, matchesPlayed: 1, gamesPlayed: 2,
    })),
    matchLog: [],
    matchLogEvents: ['e-1', 'e-2'],
    rankings: [], metas: [], components: [], sets: [], venues: [], scenes: [],
  };
}

const ofType = (type: string) => puts.filter(item => item.entityType === type);

describe('streamed ranking save', () => {
  it.each([0, 1, 25, 26, 1_003])('writes each of %i rows exactly once', async rows => {
    const summary = await saveRankingSnapshotDynamoDB(snapshot(rows), 2);
    const written = ofType('PLAYER_RATING');
    expect(written).toHaveLength(rows);
    expect(new Set(written.map(item => item.PK)).size).toBe(rows);
    expect(summary.historyPoints).toBe(rows);
    expect(ofType('RANKING_LOG')).toHaveLength(2);
  });

  it('retries deferred rows until they land', async () => {
    vi.useFakeTimers();
    let calls = 0;
    respond = batch => (++calls <= 4 ? batch.slice(0, 3) : []);
    const save = saveRankingSnapshotDynamoDB(snapshot(60), 2);
    await vi.runAllTimersAsync();
    await save;
    expect(new Set(ofType('PLAYER_RATING').map(item => item.PK)).size).toBe(60);
  });

  it('fails without marking events logged when rows never land', async () => {
    vi.useFakeTimers();
    respond = batch => batch;
    const save = saveRankingSnapshotDynamoDB(snapshot(60), 2);
    const outcome = expect(save).rejects.toThrow(/deferred/);
    await vi.runAllTimersAsync();
    await outcome;
    expect(ofType('RANKING_LOG')).toHaveLength(0);
  });

  const serverError = () => Object.assign(new Error('Internal server error'), {
    name: 'InternalServerError', $fault: 'server', $metadata: { httpStatusCode: 500 },
  });

  it('rides out a burst of server errors', async () => {
    vi.useFakeTimers();
    let calls = 0;
    respond = () => { if (++calls <= 8) throw serverError(); return []; };
    const save = saveRankingSnapshotDynamoDB(snapshot(60), 2);
    await vi.runAllTimersAsync();
    await save;
    expect(ofType('PLAYER_RATING')).toHaveLength(60);
    expect(ofType('RANKING_LOG')).toHaveLength(2);
  });

  it('gives up on endless server errors, and at once on a client error', async () => {
    vi.useFakeTimers();
    respond = () => { throw serverError(); };
    const endless = expect(saveRankingSnapshotDynamoDB(snapshot(5), 2)).rejects.toThrow('Internal server error');
    await vi.runAllTimersAsync();
    await endless;

    let calls = 0;
    respond = () => { calls++; throw Object.assign(new Error('bad key'), { name: 'ValidationException', $fault: 'client' }); };
    await expect(saveRankingSnapshotDynamoDB(snapshot(5), 2)).rejects.toThrow('bad key');
    expect(calls).toBe(1);
    expect(ofType('RANKING_LOG')).toHaveLength(0);
  });

  it('sanitises in place rather than holding a second copy', () => {
    const raw = snapshot(0);
    raw.metas = [{ scope: 'all', label: '<b>All time</b>' } as never];
    const clean = sanitizeRankingSnapshot(raw);
    expect(clean.metas).toBe(raw.metas);
    expect(clean.metas[0].label).toBe('All time');
  });
});

describe('claiming a refit attempt', () => {
  it('claims with a cutoff the gap ago, and declines when one is recent', async () => {
    const send = vi.spyOn(DynamoDBDocumentClient.prototype, 'send').mockResolvedValueOnce({} as never);
    expect(await claimRankingAttemptDynamoDB(23, new Date('2026-12-30T06:00:00Z'))).toBe(true);
    const input = (send.mock.calls.at(-1)![0] as unknown as { input: Record<string, never> }).input;
    expect(input.ExpressionAttributeValues).toEqual({ ':cutoff': '2026-12-29T07:00:00.000Z' });

    const recent = Object.assign(new Error('no'), { name: 'ConditionalCheckFailedException' });
    send.mockRejectedValueOnce(recent as never);
    expect(await claimRankingAttemptDynamoDB(23)).toBe(false);
    send.mockRejectedValueOnce(new Error('down') as never);
    await expect(claimRankingAttemptDynamoDB(23)).rejects.toThrow('down');
  });
});
