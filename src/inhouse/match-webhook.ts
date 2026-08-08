// src/inhouse/match-webhook.ts
// Tells the website a match finished, so it can ingest the result.
//
// Ingestion used to run in this process: on lobby teardown the worker polled the
// Steam Web API, wrote the attendance ledger, bumped every player counter and
// chased OpenDota for the awards. It doesn't any more. The website owns all of
// it now, from OpenDota, so there is exactly one writer for the ledger and one
// place that owns the numbers.
//
// That change is not cosmetic. The attendance write is keyed on
// `(gameId, steamId32)` and survives being done twice, but **the player counters
// are not idempotent** — while both halves ingested, every player's
// `gamesPlayed` counted each match twice.
//
// This webhook is only a fast path, never a dependency. The contract that
// actually matters is that `dotaMatchId` lands on the game document: a cron
// sweep on the website picks up anything in `in_progress`/`finished` that has a
// match ID but no match record, so a webhook that never arrives costs latency
// and nothing else. Write the match ID first, then call this.

import { logger } from '@dota2inhouse/core';

/** Attempts after the first, for 5xx and transport failures only. */
const MAX_RETRIES = 3;
const BASE_BACKOFF_MS = 2_000;
const REQUEST_TIMEOUT_MS = 10_000;

export interface MatchWebhookConfig {
  /** Public site URL, e.g. `https://pd2ih.pl`. Must match the website's `NEXT_PUBLIC_SITE_URL`. */
  siteUrl: string;
  /** Shared secret, sent as `Authorization: Bearer`. The website 401s without it. */
  secret: string | null;
}

export type MatchWebhookOutcome =
  | { ok: true; status: 'ingested' | 'already_done' }
  /** OpenDota hasn't seen the match yet. Expected in the first minute or two. */
  | { ok: true; status: 'not_ready' }
  | { ok: false; reason: 'not_configured' | 'unauthorized' | 'rejected' | 'unreachable' };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * POST the finished match to the website.
 *
 * Idempotent on the far side, so at-least-once delivery is fine and preferred.
 * A 202 (`not_ready`) is **not** a failure and must not be retried in a tight
 * loop — the website's sweep runs every 10-15 minutes and will finish the job.
 */
export async function notifyMatchFinished(
  config: MatchWebhookConfig,
  input: { gameId: string; dotaMatchId: number }
): Promise<MatchWebhookOutcome> {
  if (!config.secret) {
    // Fail loudly rather than silently: without this the result still lands via
    // the website's sweep, but within the hour instead of within seconds.
    logger.warn(
      `INHOUSE_BOT_WEBHOOK_SECRET is not set — cannot notify the website that game ` +
        `${input.gameId} finished. The match ID is on the game document, so the ` +
        `website's cron sweep will still ingest it, just not promptly.`
    );
    return { ok: false, reason: 'not_configured' };
  }

  const url = `${config.siteUrl.replace(/\/+$/, '')}/api/inhouse/matches/finished`;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) await sleep(BASE_BACKOFF_MS * 2 ** (attempt - 1));

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.secret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ gameId: input.gameId, dotaMatchId: input.dotaMatchId }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      logger.warn(
        `Match webhook attempt ${attempt + 1} for game ${input.gameId} could not reach ` +
          `${url}: ${String(error)}`
      );
      continue;
    }

    // 401 and 422 are configuration and payload faults. Retrying either just
    // repeats the same mistake more expensively.
    if (response.status === 401) {
      logger.error(
        `Match webhook rejected for game ${input.gameId}: the website did not accept ` +
          `INHOUSE_BOT_WEBHOOK_SECRET. Check both halves hold the same value.`
      );
      return { ok: false, reason: 'unauthorized' };
    }

    if (response.status === 422) {
      logger.error(
        `Match webhook rejected for game ${input.gameId}: the website could not resolve ` +
          `the game or match ID (422).`
      );
      return { ok: false, reason: 'rejected' };
    }

    if (response.status === 202) {
      logger.info(
        `Match ${input.dotaMatchId} for game ${input.gameId} is not on OpenDota yet ` +
          `(202) — the website's sweep will finish it.`
      );
      return { ok: true, status: 'not_ready' };
    }

    if (response.ok) {
      const status = await readStatus(response);
      logger.info(
        `Website ingested match ${input.dotaMatchId} for game ${input.gameId} (${status}).`
      );
      return { ok: true, status };
    }

    // Anything else (5xx, proxy errors) is worth a few retries.
    logger.warn(
      `Match webhook attempt ${attempt + 1} for game ${input.gameId} returned ` +
        `HTTP ${response.status}.`
    );
  }

  logger.error(
    `Match webhook for game ${input.gameId} failed after ${MAX_RETRIES + 1} attempts. ` +
      `dotaMatchId is on the game document, so the website's sweep remains the backstop.`
  );
  return { ok: false, reason: 'unreachable' };
}

/** The 200 body carries `status`, but a proxy may hand back something else. */
async function readStatus(response: Response): Promise<'ingested' | 'already_done'> {
  try {
    const body = (await response.json()) as { status?: string };
    return body.status === 'already_done' ? 'already_done' : 'ingested';
  } catch {
    return 'ingested';
  }
}
