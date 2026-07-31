// src/inhouse/balance.ts
// Hidden balance rating and the `!shuffle` team split (§10).
//
// The rating is EXPOSED TO NOBODY — not the player, not admins, not the API,
// not a debug command. It exists solely as an input to the shuffle. Visible
// anywhere, it becomes a ladder within a week, and a ladder is exactly what
// this community is built to not have.
//
// Practical consequences of that rule, which are easy to erode later:
//   - no function here returns a rating to a caller that renders it
//   - `shuffle()` returns teams only, never the score it used
//   - the chat response for `!shuffle` never mentions balance or fairness

import type { InhouseStore } from './store.js';
import { logger } from '../logger.js';

/** Starting rating for a player nobody has data on. */
export const DEFAULT_RATING = 1000;

/** How far a single result moves a rating. Deliberately gentle. */
const K_FACTOR = 24;

/** Ratings stop moving much once we have plenty of data on a player. */
const CONFIDENCE_GAMES = 20;

export interface ShuffleResult {
  radiant: string[];
  dire: string[];
  /**
   * How many distinct splits were considered. Surfaced only for logging —
   * never put this in a chat message, it invites "reroll until I like it".
   */
  candidatesEvaluated: number;
}

/**
 * Split ten Steam IDs into two teams of five with the closest achievable
 * rating totals.
 *
 * Ten players give C(10,5)/2 = 126 distinct splits, so this enumerates all of
 * them exhaustively rather than approximating. At that size it costs nothing
 * and removes a whole class of "the shuffle is rigged" argument.
 *
 * `jitter` breaks ties randomly so consecutive shuffles of the same ten people
 * don't always produce the identical split — that is what makes the one
 * available reroll meaningful (§10).
 */
export function shuffle(
  steamId32s: string[],
  ratings: Map<string, number>,
  jitter = true
): ShuffleResult {
  if (steamId32s.length !== 10) {
    // Fall back to a plain random split rather than refusing: a 5v4 admin
    // force-start still wants sides picked.
    const shuffled = [...steamId32s].sort(() => Math.random() - 0.5);
    const half = Math.ceil(shuffled.length / 2);
    return { radiant: shuffled.slice(0, half), dire: shuffled.slice(half), candidatesEvaluated: 0 };
  }

  const ratingOf = (id: string): number => ratings.get(id) ?? DEFAULT_RATING;

  let best: { radiant: string[]; dire: string[]; score: number } | null = null;
  let evaluated = 0;

  // Enumerate 5-element subsets by bitmask. Fixing player 0 on Radiant removes
  // the mirror-image duplicate of every split.
  for (let mask = 0; mask < 1 << 10; mask++) {
    if (popcount(mask) !== 5) continue;
    if ((mask & 1) === 0) continue; // player 0 always on Radiant

    const radiant: string[] = [];
    const dire: string[] = [];
    for (let i = 0; i < 10; i++) {
      (mask & (1 << i) ? radiant : dire).push(steamId32s[i]);
    }

    const diff = Math.abs(
      radiant.reduce((sum, id) => sum + ratingOf(id), 0) -
        dire.reduce((sum, id) => sum + ratingOf(id), 0)
    );
    // Tiny random term so equally-balanced splits are chosen at random.
    const score = diff + (jitter ? Math.random() * 0.5 : 0);
    evaluated++;

    if (!best || score < best.score) best = { radiant, dire, score };
  }

  // Unreachable for a 10-element input, but keeps the return type honest.
  if (!best) {
    return { radiant: steamId32s.slice(0, 5), dire: steamId32s.slice(5), candidatesEvaluated: evaluated };
  }

  logger.debug(`Shuffle: evaluated ${evaluated} splits, chose one with delta ${best.score.toFixed(1)}`);
  return { radiant: best.radiant, dire: best.dire, candidatesEvaluated: evaluated };
}

function popcount(n: number): number {
  let count = 0;
  let v = n;
  while (v) {
    v &= v - 1;
    count++;
  }
  return count;
}

/**
 * Update ratings from a finished match, Elo-style on the team average.
 *
 * Individual performance is deliberately NOT an input. Only the result counts,
 * which keeps the rating a measure of "did your side win" rather than a
 * shadow performance score that someone could eventually reverse-engineer into
 * a ranking.
 */
export async function applyMatchResult(
  store: InhouseStore,
  radiant: string[],
  dire: string[],
  radiantWon: boolean
): Promise<void> {
  const all = [...radiant, ...dire];
  if (!all.length) return;

  const records = await store.getBalanceRecords(all);
  const ratingOf = (id: string): number => records.get(id)?.rating ?? DEFAULT_RATING;
  const gamesRatedOf = (id: string): number => records.get(id)?.gamesRated ?? 0;

  const avg = (ids: string[]): number =>
    ids.length ? ids.reduce((sum, id) => sum + ratingOf(id), 0) / ids.length : DEFAULT_RATING;

  // Standard Elo expectation on the 400-point scale.
  const expectedRadiant = 1 / (1 + Math.pow(10, (avg(dire) - avg(radiant)) / 400));
  const expectedDire = 1 - expectedRadiant;

  const updates: Array<Promise<void>> = [];

  const push = (ids: string[], expected: number, won: boolean): void => {
    for (const id of ids) {
      const gamesRated = gamesRatedOf(id);
      const delta = K_FACTOR * dampingFor(gamesRated) * ((won ? 1 : 0) - expected);
      updates.push(store.updateBalanceRating(id, Math.round(ratingOf(id) + delta), gamesRated + 1));
    }
  };

  push(radiant, expectedRadiant, radiantWon);
  push(dire, expectedDire, !radiantWon);

  await Promise.all(updates);
  logger.info(`Balance ratings updated for ${all.length} players`);
}

/**
 * Ratings stop moving much once we have plenty of data on a player, so a single
 * unlucky night doesn't swing someone's future teams.
 */
export function dampingFor(gamesRated: number): number {
  return gamesRated >= CONFIDENCE_GAMES ? 0.5 : 1;
}
