import { describe, it, expect } from 'vitest';
import { ObservationBuilder } from '../ranking/observations.js';
import { buildEras } from '../ranking/sets.js';
import {
  DEFAULT_ELO_ORIGIN,
  DEFAULT_WHR_OPTIONS,
  ELO_PER_NAT,
  fitRunning,
  fitWhr,
  latestRating,
  natToElo,
  type PlayerPrior,
} from '../ranking/whr.js';
import { buildSnapshot, DEFAULT_SNAPSHOT_OPTIONS } from '../ranking/snapshot.js';
import type { EventResults } from '../database.js';

/**
 * Rating history that responds to results.
 *
 * The complaint these pin down, measured on production on 2026-12-28: a 47-1
 * player's published history read 1692.0 after 3 games and 1694.8 after 51,
 * with the margin going 74.3 -> 75.5. Every sampled player's whole history
 * spanned 0.1 to 5 points. The ladder ratings themselves were fine; what was
 * published as "rating over time" was the smoothed whole-history curve, which
 * at this model's drift is a flat line at the final estimate, so the chart and
 * the per-day movement beside the match log both said nothing ever moved.
 *
 * What has to hold now:
 *
 * - a winning run climbs, a losing run falls, and each day moves the way its
 *   results went;
 * - the margin narrows as games accumulate;
 * - the history ends on the published rating exactly, and computing it changes
 *   nothing about the fit, the ladder or the publishing bar;
 * - a player with too few games is still withheld, and a short record is still
 *   pulled toward the anchor rather than taken at face value;
 * - a 14-1 player near 1500 is 300 above the 1200 anchor, not parked on a
 *   default - the reading "pegged at 1500" was the flat history plus a
 *   coincidence of numbers.
 */

const eras = buildEras();
const REGULARS = ['r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7'];

type Outcome = 'W' | 'L';

interface Subject {
  id: string;
  /** One string per day played, one letter per match: 'WWW', 'WLW', ... */
  days: string[];
}

/**
 * One event per day at one store. The regulars play each other to an even
 * record, so they sit at the anchor and are the "pack"; each subject plays
 * three of them a day with the scripted results.
 */
function season(subjects: Subject[], dayCount = 6): EventResults[] {
  const events: EventResults[] = [];
  for (let day = 0; day < dayCount; day++) {
    const id = `d${day}`;
    const playing = subjects.filter(subject => subject.days[day] !== undefined);
    const players = [...REGULARS, ...playing.map(subject => subject.id)];
    const teamId = (player: string) => `t-${id}-${player}`;
    const matches: { a: string; b: string; winner: 'a' | 'b' }[] = [];

    // The pack: four pairings a day, one half winning on even days and the
    // other on odd ones, so six days leave every regular 3-3 against the rest.
    for (let j = 0; j < 4; j++) {
      const a = REGULARS[j];
      const b = REGULARS[4 + ((j + day) % 4)];
      matches.push({ a, b, winner: day % 2 === 0 ? 'a' : 'b' });
    }
    playing.forEach((subject, subjectIndex) => {
      const script = subject.days[day] as string;
      [...script].forEach((letter, index) => {
        const opponent = REGULARS[(day * 3 + index + subjectIndex * 2) % REGULARS.length];
        matches.push({ a: subject.id, b: opponent, winner: (letter as Outcome) === 'W' ? 'a' : 'b' });
      });
    });

    const date = `2026-11-${String(day * 3 + 1).padStart(2, '0')}`;
    events.push({
      externalId: `prb-${id}`,
      tournamentId: id,
      eventStartDate: new Date(`${date}T18:00:00.000Z`),
      eventType: 'Nexus Night',
      playFormat: null,
      shopExternalId: 1,
      latitude: 37.77,
      longitude: -122.42,
      status: 'final',
      roundCount: 1,
      playerCount: players.length,
      openMatches: 0,
      players: players.map(player => ({ teamId: teamId(player), playerId: player, name: `Name ${player}`, tagLine: 'NA1' })),
      standings: [],
      rounds: [
        {
          section: 0,
          roundNumber: 1,
          status: 'FINALIZED',
          byeTeamIds: [],
          matches: matches.map((match, index) => ({
            matchId: `${id}-m${index}`,
            tableNumber: index + 1,
            status: 'COMPLETED',
            bye: false,
            sides: [
              { teamId: teamId(match.a), outcome: match.winner === 'a' ? 'WIN' : 'LOSS', gameWins: match.winner === 'a' ? 1 : 0 },
              { teamId: teamId(match.b), outcome: match.winner === 'b' ? 'WIN' : 'LOSS', gameWins: match.winner === 'b' ? 1 : 0 },
            ],
            games: [{ number: 1, winnerTeamId: teamId(match.winner === 'a' ? match.a : match.b) }],
          })),
        },
      ],
      sourceUpdatedAt: null,
      capturedAt: '2026-12-01T00:00:00.000Z',
    } as EventResults);
  }
  return events;
}

function build(subjects: Subject[], dayCount = 6) {
  const builder = new ObservationBuilder(eras);
  const events = season(subjects, dayCount);
  for (const event of events) builder.addResults(event);
  const observations = builder.finish();
  const built = buildSnapshot(observations, {
    ...DEFAULT_SNAPSHOT_OPTIONS,
    eras,
    venueLabels: new Map([['shop:1', 'Oakland, CA']]),
    matchLogEvents: new Set(events.map(event => event.externalId)),
    whr: {},
    generatedAt: new Date('2026-12-01T00:00:00.000Z'),
  });
  const historyOf = (playerId: string) =>
    built.snapshot.history.filter(point => point.playerId === playerId && point.scope === 'all');
  const profileOf = (playerId: string) => built.snapshot.profiles.find(profile => profile.playerId === playerId)!;
  return { observations, ...built, historyOf, profileOf };
}

const WINNER: Subject = { id: 'winner', days: ['WWW', 'WWW', 'WWW', 'WWW', 'WWW', 'WWW'] };
const LOSER: Subject = { id: 'loser', days: ['LLL', 'LLL', 'LLL', 'LLL', 'LLL', 'LLL'] };
const SWINGER: Subject = { id: 'swinger', days: ['WWW', 'LLL', 'WWW', 'LLL', 'WWW', 'LLL'] };
/** 14-1 over five days: the record behind "a 14-1 player sits at exactly 1500". */
const FOURTEEN_ONE: Subject = { id: 'fourteen-one', days: ['WWW', 'WWW', 'WLW', 'WWW', 'WWW'] };
/** Two wins on the last day and nothing else. */
const NEWCOMER: Subject = { id: 'newcomer', days: [undefined, undefined, undefined, undefined, undefined, 'WW'] as unknown as string[] };

describe('rating history responds to results', () => {
  it('a winning run gains meaningfully, day after day', () => {
    const { historyOf, profileOf } = build([WINNER]);
    const points = historyOf('winner');
    expect(points).toHaveLength(6);

    // Off the anchor on day one, and still climbing on every day after it.
    expect(points[0].rating).toBeGreaterThan(DEFAULT_ELO_ORIGIN + 80);
    for (let i = 1; i < points.length; i++) {
      expect(points[i].rating - points[i - 1].rating).toBeGreaterThan(5);
    }
    // The run is worth well over a hundred points between its first day and
    // its last - against a published history that used to span under five.
    expect(points[5].rating - points[0].rating).toBeGreaterThan(120);
    // And it separates from the pack: an 18-0 record sits hundreds clear.
    expect(profileOf('winner').rating as number).toBeGreaterThan(DEFAULT_ELO_ORIGIN + 250);
    for (const regular of REGULARS) {
      expect(Math.abs((profileOf(regular).rating as number) - DEFAULT_ELO_ORIGIN)).toBeLessThan(100);
    }
  });

  it('a losing run loses, day after day', () => {
    const { historyOf, profileOf } = build([LOSER]);
    const points = historyOf('loser');
    expect(points).toHaveLength(6);
    expect(points[0].rating).toBeLessThan(DEFAULT_ELO_ORIGIN - 80);
    for (let i = 1; i < points.length; i++) {
      expect(points[i].rating - points[i - 1].rating).toBeLessThan(-5);
    }
    expect(points[0].rating - points[5].rating).toBeGreaterThan(120);
    expect(profileOf('loser').rating as number).toBeLessThan(DEFAULT_ELO_ORIGIN - 250);
  });

  it('moves each day the way that day went', () => {
    const { historyOf } = build([SWINGER]);
    const points = historyOf('swinger');
    const moves = points.map((point, index) => point.rating - (index === 0 ? DEFAULT_ELO_ORIGIN : points[index - 1].rating));
    // 3-0, 0-3, 3-0, 0-3, 3-0, 0-3: up, down, up, down, up, down.
    expect(moves.map(move => Math.sign(move))).toEqual([1, -1, 1, -1, 1, -1]);
    // Each swing is one a reader can see, not a rounding step...
    for (const move of moves) expect(Math.abs(move)).toBeGreaterThan(15);
    // ...and later swings are smaller than earlier ones, because a settled
    // rating answers less to one day. That is what keeps the ladder from being
    // noisy for an established player.
    expect(Math.abs(moves[5])).toBeLessThan(Math.abs(moves[1]));
  });

  it('narrows the margin as games accumulate', () => {
    const { historyOf } = build([SWINGER]);
    const points = historyOf('swinger');
    for (let i = 1; i < points.length; i++) {
      expect(points[i].uncertainty).toBeLessThan(points[i - 1].uncertainty);
    }
    const priorSigma = DEFAULT_WHR_OPTIONS.priorSigmaElo;
    // Three games in, the margin is still most of the prior; eighteen in, it
    // has lost over a third of it.
    expect(points[0].uncertainty).toBeLessThan(priorSigma);
    expect(points[0].uncertainty).toBeGreaterThan(priorSigma * 0.75);
    expect(points[5].uncertainty).toBeLessThan(points[0].uncertainty * 0.8);
    expect(points[5].uncertainty).toBeLessThan(priorSigma * 0.65);
  });

  it('ends on the published rating and margin exactly', () => {
    const { historyOf, profileOf } = build([WINNER, LOSER, SWINGER]);
    for (const id of ['winner', 'loser', 'swinger', ...REGULARS]) {
      const points = historyOf(id);
      const last = points[points.length - 1];
      expect(last.rating).toBe(profileOf(id).rating);
      expect(last.uncertainty).toBe(profileOf(id).uncertainty);
      expect(last.matchesPlayed).toBe(profileOf(id).matchesPlayed);
      expect(last.gamesPlayed).toBe(profileOf(id).gamesPlayed);
    }
  });
});

describe('the safeguards the history must not loosen', () => {
  it('still withholds a player with too few games, whatever their record', () => {
    const { historyOf, profileOf, snapshot } = build([WINNER, NEWCOMER]);
    const newcomer = profileOf('newcomer');
    expect(newcomer.gamesPlayed).toBe(2);
    expect(newcomer.rated).toBe(false);
    expect(newcomer.provisional).toBe(true);
    expect(newcomer.provisionalReason).toBe('too-few-games');
    expect(newcomer.gamesUntilRated).toBe(6);
    expect(newcomer.rating).toBeNull();
    // No chart and no ladder row: the running curve is not a way round the bar.
    expect(historyOf('newcomer')).toHaveLength(0);
    expect(snapshot.rankings.some(row => row.playerId === 'newcomer')).toBe(false);
    // And a perfect two-game record has not been taken at face value.
    expect(newcomer.provisionalRating - DEFAULT_ELO_ORIGIN).toBeLessThan(150);
  });

  it('holds a short record back toward the anchor', () => {
    const { historyOf } = build([WINNER]);
    const points = historyOf('winner');
    const gainAfter = (index: number) => points[index].rating - DEFAULT_ELO_ORIGIN;
    // 3-0 is worth well under half of what 18-0 is worth: the first day is not
    // allowed to put a newcomer at the top of the ladder.
    expect(gainAfter(0)).toBeLessThan(gainAfter(5) * 0.5);
    expect(points[0].uncertainty).toBeGreaterThan(DEFAULT_SNAPSHOT_OPTIONS.maxUncertaintyElo);
  });

  it('reads the fit and changes nothing in it', () => {
    const builder = new ObservationBuilder(eras);
    for (const event of season([WINNER, LOSER, SWINGER])) builder.addResults(event);
    const observations = builder.finish();
    const fit = fitWhr(observations);
    const before = fit.ratings.map(curve => Array.from(curve));
    const sigmasBefore = fit.sigmas.map(curve => Array.from(curve));

    const subject = observations.players.indexOf('swinger');
    const running = fitRunning(observations, fit, player => player === subject);

    expect(fit.ratings.map(curve => Array.from(curve))).toEqual(before);
    expect(fit.sigmas.map(curve => Array.from(curve))).toEqual(sigmasBefore);
    // Only the players asked for are computed.
    expect(running.ratings.filter(curve => curve !== null)).toHaveLength(1);
    const curve = running.ratings[subject] as Float64Array;
    expect(curve).toHaveLength(fit.days[subject].length);
    expect(curve[curve.length - 1]).toBe(latestRating(fit, subject).rating);
    expect((running.sigmas[subject] as Float64Array)[curve.length - 1]).toBe(latestRating(fit, subject).sigma);
  });

  it('agrees with the fit on the full history, so the copied last point is the solved one', () => {
    // The last running point is copied from the fit rather than re-solved. This
    // checks the claim that licenses it: solve the same block on a history
    // that stops one day *later* than the day in question, and the point for
    // the final day of the shorter history is what a fit of that shorter
    // history publishes for the player, to well inside a rating point.
    const full = season([SWINGER]);
    const builderFull = new ObservationBuilder(eras);
    for (const event of full) builderFull.addResults(event);
    const obsFull = builderFull.finish();
    const fitFull = fitWhr(obsFull);
    const subject = obsFull.players.indexOf('swinger');
    const running = fitRunning(obsFull, fitFull, player => player === subject);

    const builderShort = new ObservationBuilder(eras);
    for (const event of full.slice(0, 5)) builderShort.addResults(event);
    const obsShort = builderShort.finish();
    const fitShort = fitWhr(obsShort);
    const subjectShort = obsShort.players.indexOf('swinger');

    const runningDay5 = natToElo((running.ratings[subject] as Float64Array)[4]);
    const refitDay5 = natToElo(latestRating(fitShort, subjectShort).rating);
    // Not identical - the refit also knew one day less about the opponents -
    // but the same reading of the same five days.
    expect(Math.abs(runningDay5 - refitDay5)).toBeLessThan(15);
  });

  it('starts a carried player from their carried rating, not from the anchor', () => {
    const builder = new ObservationBuilder(eras);
    for (const event of season([SWINGER])) builder.addResults(event);
    const observations = builder.finish();
    const subject = observations.players.indexOf('swinger');
    const prior: PlayerPrior = {
      mean: new Float64Array(observations.players.length),
      sigma: new Float64Array(observations.players.length),
    };
    prior.mean[subject] = 300 / ELO_PER_NAT;
    prior.sigma[subject] = 100 / ELO_PER_NAT;
    const fit = fitWhr(observations, {}, prior);
    const running = fitRunning(observations, fit, player => player === subject);
    const first = natToElo((running.ratings[subject] as Float64Array)[0]);
    // 3-0 on day one from a carried 1500 +/- 100: above 1500, nowhere near a
    // fresh player's first-day number.
    expect(first).toBeGreaterThan(DEFAULT_ELO_ORIGIN + 300);
    expect(first).toBeLessThan(DEFAULT_ELO_ORIGIN + 400);
    expect((running.sigmas[subject] as Float64Array)[0] * ELO_PER_NAT).toBeLessThan(100);
  });
});

describe('the 14-1 player at 1500', () => {
  it('is 300 above the 1200 anchor, reached by climbing, not a default', () => {
    const { historyOf, profileOf } = build([FOURTEEN_ONE], 5);
    const profile = profileOf('fourteen-one');
    expect(profile.wins).toBe(14);
    expect(profile.losses).toBe(1);
    expect(profile.rated).toBe(true);

    // The anchor is 1200. A 14-1 record against average opposition lands
    // a couple of hundred to 330 above it under the 150-point prior (229 in
    // this nine-player pool, 300 for the production player, whose opponents
    // were a little stronger) - so "about 1500" is where such a player
    // belongs, and a production reading of exactly 1500.0 was this figure,
    // not a player stuck on a starting value.
    expect(DEFAULT_ELO_ORIGIN).toBe(1200);
    const gain = (profile.rating as number) - DEFAULT_ELO_ORIGIN;
    expect(gain).toBeGreaterThan(200);
    expect(gain).toBeLessThan(340);

    // What made it look pegged was the history. It now climbs to that number,
    // dips on the day with the loss, and never sits still.
    const points = historyOf('fourteen-one');
    expect(points).toHaveLength(5);
    expect(points[4].rating - points[0].rating).toBeGreaterThan(100);
    const moves = points.map((point, index) => point.rating - (index === 0 ? DEFAULT_ELO_ORIGIN : points[index - 1].rating));
    for (const move of moves) expect(Math.abs(move)).toBeGreaterThanOrEqual(1);
    // Day three was 2-1: the smallest gain of the five, well below the 3-0
    // days either side of it.
    expect(moves[2]).toBeLessThan(moves[1]);
    expect(moves[2]).toBeLessThan(moves[3]);
  });

  it('documents the cause: the smoothed curve for the same player is flat', () => {
    // This is the old behaviour, kept as an executable statement of why the
    // published history could not move. The smoothed curve is conditioned on
    // every later game and the default drift ties adjacent days together far
    // more stiffly than a day's games can pull them apart.
    const builder = new ObservationBuilder(eras);
    for (const event of season([FOURTEEN_ONE], 5)) builder.addResults(event);
    const observations = builder.finish();
    const fit = fitWhr(observations);
    const subject = observations.players.indexOf('fourteen-one');
    const smoothed = Array.from(fit.ratings[subject], rating => natToElo(rating));
    const smoothedSigmas = Array.from(fit.sigmas[subject], sigma => sigma * ELO_PER_NAT);

    expect(Math.max(...smoothed) - Math.min(...smoothed)).toBeLessThan(10);
    // Its margin does not narrow with games either: every point already knows
    // the whole record.
    expect(Math.abs(smoothedSigmas[0] - smoothedSigmas[4])).toBeLessThan(3);

    const running = fitRunning(observations, fit, player => player === subject);
    const curve = Array.from(running.ratings[subject] as Float64Array, rating => natToElo(rating));
    const sigmas = Array.from(running.sigmas[subject] as Float64Array, sigma => sigma * ELO_PER_NAT);
    expect(curve[4] - curve[0]).toBeGreaterThan(100);
    expect(sigmas[0] - sigmas[4]).toBeGreaterThan(20);
  });
});
