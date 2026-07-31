// src/inhouse/attendance.ts
// Result ingestion (§12) — the ledger the whole social layer rests on.
//
// `match_ended` gives us a match ID. OpenDota is polled until the match is
// parsed, then we write the attendance ledger, generate the silly awards, and
// update the hidden balance rating.
//
// Two things are load-bearing here:
//
//  - **Attendance derives from the match, not from signups.** Signing up isn't
//    playing. Someone who reserved a slot and never entered the lobby gets no
//    credit; someone who walked in without ever pressing Join does.
//
//  - **Ingestion is eventually consistent, not synchronous.** OpenDota lags,
//    sometimes by many minutes, and a match may never parse at all. This is a
//    retrying job with a give-up point, not a blocking call.

import type { InhouseStore } from './store.js';
import type { AttendanceRecord, InhouseGame } from './types.js';
import { applyMatchResult } from './balance.js';
import { selectAwards, type Award } from './fun.js';
import { logger } from '../logger.js';

const OPENDOTA_BASE = process.env.OPENDOTA_BASE_URL || 'https://api.opendota.com/api';

export interface OpenDotaPlayer {
  account_id?: number;
  player_slot?: number;
  hero_id?: number;
  personaname?: string;
  [key: string]: unknown;
}

export interface OpenDotaMatch {
  match_id: number;
  radiant_win: boolean;
  duration: number;
  start_time: number;
  /** Present once the replay has been parsed. Many award metrics need it. */
  version?: number | null;
  players: OpenDotaPlayer[];
  [key: string]: unknown;
}

/** `player_slot` < 128 means Radiant. This is the OpenDota/Valve convention. */
export function sideFromSlot(playerSlot: number | undefined): 'radiant' | 'dire' {
  return (playerSlot ?? 0) < 128 ? 'radiant' : 'dire';
}

export async function fetchMatch(matchId: number): Promise<OpenDotaMatch | null> {
  const key = process.env.OPENDOTA_API_KEY;
  const url = `${OPENDOTA_BASE}/matches/${matchId}${key ? `?api_key=${encodeURIComponent(key)}` : ''}`;

  try {
    const response = await fetch(url, { headers: { accept: 'application/json' } });
    if (response.status === 404) return null;
    if (!response.ok) {
      logger.warn(`OpenDota returned ${response.status} for match ${matchId}`);
      return null;
    }

    const data = (await response.json()) as OpenDotaMatch;
    // OpenDota answers 200 with a mostly-empty body for matches it hasn't
    // ingested yet, so presence of the player array is the real readiness check.
    if (!Array.isArray(data.players) || data.players.length === 0) return null;
    return data;
  } catch (error) {
    logger.warn(`OpenDota fetch failed for match ${matchId}: ${String(error)}`);
    return null;
  }
}

export interface IngestOptions {
  /** Give up after this long. Default 30 minutes. */
  maxWaitMs?: number;
  /** Delay between polls. Default 60s, backing off to 5 min. */
  initialDelayMs?: number;
  /**
   * Wait for a *parsed* match (version != null) before writing awards.
   * The ledger itself only needs the unparsed summary, so this never blocks
   * attendance — it just means awards may be skipped on a match that never
   * parses.
   */
  preferParsed?: boolean;
}

export interface IngestResult {
  gameId: string;
  matchId: number;
  attendance: AttendanceRecord[];
  awards: Award[];
  radiantWin: boolean;
  durationSeconds: number;
  parsed: boolean;
}

/**
 * Poll OpenDota until the match appears, then write everything derived from it.
 *
 * Safe to call more than once for the same game: the ledger write is keyed on
 * (gameId, steamId32) and a pre-check short-circuits a completed ingestion, so
 * a retried job can't double-count anyone's attendance.
 */
export async function ingestMatchResult(
  store: InhouseStore,
  game: InhouseGame,
  matchId: number,
  options: IngestOptions = {}
): Promise<IngestResult | null> {
  const maxWaitMs = options.maxWaitMs ?? 30 * 60_000;
  const preferParsed = options.preferParsed ?? true;
  let delay = options.initialDelayMs ?? 60_000;

  if (await store.hasAttendance(game.id)) {
    logger.info(`Attendance for game ${game.id} already written — skipping ingestion`);
    return null;
  }

  const deadline = Date.now() + maxWaitMs;
  let match: OpenDotaMatch | null = null;
  let sawUnparsed: OpenDotaMatch | null = null;

  while (Date.now() < deadline) {
    match = await fetchMatch(matchId);

    if (match) {
      const parsed = match.version !== null && match.version !== undefined;
      if (parsed || !preferParsed) break;

      // Keep the unparsed copy: if the replay never parses we still want the
      // attendance ledger, which needs nothing beyond the player list.
      sawUnparsed = match;
      match = null;
    }

    await sleep(Math.min(delay, Math.max(0, deadline - Date.now())));
    delay = Math.min(delay * 1.5, 5 * 60_000);
  }

  const finalMatch = match ?? sawUnparsed;
  if (!finalMatch) {
    logger.error(`Gave up ingesting match ${matchId} for game ${game.id} after ${maxWaitMs}ms`);
    await store.transitionState(game.id, 'abandoned', { endReason: 'match result never arrived' });
    return null;
  }

  return writeMatchResult(store, game, finalMatch);
}

/** The write half of ingestion, split out so it can be driven from a webhook too. */
export async function writeMatchResult(
  store: InhouseStore,
  game: InhouseGame,
  match: OpenDotaMatch
): Promise<IngestResult> {
  const parsed = match.version !== null && match.version !== undefined;
  const playedOn = new Date(match.start_time * 1000).toISOString().slice(0, 10);

  // ── Attendance ledger ──
  const records: AttendanceRecord[] = [];
  const radiant: string[] = [];
  const dire: string[] = [];

  for (const player of match.players) {
    // Anonymous / private profiles come through as account_id 0 or absent. They
    // played, but we cannot attribute the row, so it is skipped rather than
    // written against a bogus ID.
    if (!player.account_id) continue;

    const steamId32 = String(player.account_id);
    const side = sideFromSlot(player.player_slot);
    (side === 'radiant' ? radiant : dire).push(steamId32);

    const linked = await store.findPlayerBySteamId(steamId32);
    records.push({
      gameId: game.id,
      steamId32,
      discordId: linked?.discordId ?? null,
      dotaMatchId: match.match_id,
      heroId: player.hero_id ?? null,
      side,
      won: side === 'radiant' ? match.radiant_win : !match.radiant_win,
      playedOn,
      createdAt: new Date().toISOString(),
    });
  }

  await store.writeAttendance(records);

  // ── Player counters ──
  for (const record of records) {
    if (!record.discordId) continue;
    const teammates = records
      .filter((r) => r.side === record.side && r.steamId32 !== record.steamId32)
      .map((r) => r.steamId32);
    await bumpPlayerTotals(store, record, teammates);
  }

  // ── Hidden balance rating ──
  await applyMatchResult(store, radiant, dire, match.radiant_win);

  // ── Silly awards ──
  const awards = parsed
    ? selectAwards(
        match.players
          .filter((p) => p.account_id)
          .map((p) => ({
            steamId32: String(p.account_id),
            name: p.personaname || String(p.account_id),
            data: p,
          }))
      )
    : [];

  await store.updateGame(game.id, {
    dotaMatchId: match.match_id,
    result: {
      radiantWin: match.radiant_win,
      durationSeconds: match.duration,
      parsed,
      awards,
      ingestedAt: new Date().toISOString(),
    },
  });
  await store.transitionState(game.id, 'finished');

  logger.info(
    `Ingested match ${match.match_id} for game ${game.id}: ` +
      `${records.length} attendance rows, ${awards.length} awards, parsed=${parsed}`
  );

  return {
    gameId: game.id,
    matchId: match.match_id,
    attendance: records,
    awards,
    radiantWin: match.radiant_win,
    durationSeconds: match.duration,
    parsed,
  };
}

/**
 * Update the cumulative, non-rivalrous counters on a player profile (§10).
 *
 * Every counter here is monotonic and never decays. A number that drops when
 * you stop playing punishes people for having a life, and punishment reads as
 * obligation.
 */
async function bumpPlayerTotals(
  store: InhouseStore,
  record: AttendanceRecord,
  teammateSteamIds: string[]
): Promise<void> {
  const discordId = record.discordId;
  if (!discordId) return;

  const player = await store.getPlayer(discordId);
  if (!player) return;

  // A "night" is a distinct calendar day with at least one game.
  const isNewNight = player.lastPlayedAt?.slice(0, 10) !== record.playedOn;

  await store.upsertPlayer(discordId, {
    gamesPlayed: player.gamesPlayed + 1,
    nightsPlayed: player.nightsPlayed + (isNewNight ? 1 : 0),
    lastPlayedAt: record.createdAt,
    // A no-show credit back: reliable games auto-recover the marker (§9).
    noShowCount: Math.max(0, player.noShowCount - 1),
  });

  await store.recordTeammates(discordId, teammateSteamIds);
}

/**
 * Retroactive credit (§3).
 *
 * Because every inhouse is a league match, the full roster is on record. When
 * someone finally links, backfill their entire history — nothing else converts
 * a stubborn holdout as reliably as showing them what they've already earned.
 */
export async function backfillOnLink(
  store: InhouseStore,
  discordId: string,
  steamId32: string
): Promise<{ gamesFound: number; nightsFound: number; heroesFound: number }> {
  const history = await store.listAttendanceForSteamId(steamId32);

  const nights = new Set(history.map((r) => r.playedOn));
  const heroes = new Set(history.filter((r) => r.heroId !== null).map((r) => r.heroId));

  const player = await store.getPlayer(discordId);
  await store.upsertPlayer(discordId, {
    gamesPlayed: Math.max(player?.gamesPlayed ?? 0, history.length),
    nightsPlayed: Math.max(player?.nightsPlayed ?? 0, nights.size),
    heroesPlayed: Math.max(player?.heroesPlayed ?? 0, heroes.size),
    lastPlayedAt:
      history.length > 0
        ? history.map((r) => r.createdAt).sort().slice(-1)[0]
        : (player?.lastPlayedAt ?? null),
  });

  // Attach the Discord ID to the historical rows so future queries resolve.
  await store.attachDiscordIdToAttendance(steamId32, discordId);

  logger.info(`Backfilled ${history.length} games for ${discordId} (steam ${steamId32})`);
  return { gamesFound: history.length, nightsFound: nights.size, heroesFound: heroes.size };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
