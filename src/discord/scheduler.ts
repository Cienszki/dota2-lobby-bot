// src/discord/scheduler.ts
// Recurring scheduled slots and deferred lobby opening (§9).
//
// "Define `Tue/Thu/Sun 21:00 EU`; the bot opens and publishes a lobby
// automatically, four hours ahead of time, and pings the relevant role. People
// plan around a rhythm, not a possibility."
//
// The design doc calls this the highest-leverage item in the document and
// nearly free to build, which is exactly right — it is a clock and two queries.
//
// Two jobs run on the same tick:
//
//   1. **Materialise** recurring slots into concrete games, `openAheadMinutes`
//      before they start.
//   2. **Open** any scheduled game whose lobby isn't up yet.
//
// A Steam account is leased only at step 2, never at step 1. The pool is sized
// for concurrent open lobbies, so a lobby opened four hours early is four hours
// of an account doing nothing (§12).

import type { Firestore } from 'firebase-admin/firestore';
import type { GameService } from './game-service.js';
import type { SurfaceManager } from './surfaces.js';
import { logger } from '@dota2inhouse/core';
import type { InhouseGame } from '@dota2inhouse/core';

/**
 * A recurring slot, stored in `inhouseConfig/schedule` as `{ slots: [...] }`.
 * Maintained by the admin panel.
 */
export interface RecurringSlot {
  id: string;
  /** 0 = Sunday … 6 = Saturday, matching `Date.getUTCDay()`. */
  daysOfWeek: number[];
  /** Local wall-clock time in `HH:MM`, interpreted in `timeZoneOffsetMinutes`. */
  time: string;
  /**
   * Offset from UTC in minutes (CET = 60, CEST = 120).
   *
   * Stored rather than a zone name so this needs no timezone database. The
   * admin panel is responsible for shifting it across DST — worth knowing,
   * because a slot that silently moves by an hour in March is confusing.
   */
  timeZoneOffsetMinutes: number;
  /** How far ahead the lobby opens and the ping fires. Defaults to 4 hours. */
  openAheadMinutes?: number;
  /** Discord ID credited as the host. Usually a community account. */
  hostDiscordId: string;
  hostName: string;
  /** Scheduled games are published on creation — that is the whole point. */
  autoPublish?: boolean;
  enabled: boolean;
  label?: string;
}

const TICK_INTERVAL_MS = 60_000;
const DEFAULT_OPEN_AHEAD_MINUTES = 4 * 60;

/**
 * How long a game may sit in `lobby_creating` before we conclude the worker
 * isn't coming. Comfortably longer than a worker's 2s command poll plus a Steam
 * reconnect, so a slow-but-healthy worker is never cut off.
 */
const STUCK_CREATING_MS = 3 * 60_000;

export class Scheduler {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private db: Firestore,
    private games: GameService,
    private surfaces: SurfaceManager
  ) {}

  start(): void {
    this.timer = setInterval(() => void this.tick(), TICK_INTERVAL_MS);
    void this.tick();
    logger.info('[Discord] Scheduler running');
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    try {
      await this.materialiseRecurringSlots();
      await this.openDueGames();
      await this.sweepStuckGames();
    } catch (error) {
      logger.error('[Discord] Scheduler tick failed', error);
    }
  }

  /**
   * Fail games whose lobby never opened, and give their Steam account back.
   *
   * `create_inhouse_lobby` is queued for a worker that might be offline, mid
   * restart, or stuck on a Steam login. Without this, the game sits in
   * `lobby_creating` forever and its leased account is never returned — and the
   * pool is sized for concurrent open lobbies, so a few stranded accounts is the
   * difference between a working evening and a broken one.
   */
  private async sweepStuckGames(): Promise<void> {
    const cutoff = new Date(Date.now() - STUCK_CREATING_MS).toISOString();

    const snap = await this.db
      .collection('inhouseGames')
      .where('state', '==', 'lobby_creating')
      .where('updatedAt', '<=', cutoff)
      .get();

    for (const doc of snap.docs) {
      const game = doc.data() as InhouseGame;
      logger.warn(`[Discord] Game ${game.id} stuck in lobby_creating — failing it`);

      await this.games.data.transitionState(game.id, 'failed', {
        endReason: 'the lobby bot did not respond',
      });
      await this.games.teardown(game);
      await this.surfaces.dm(game.initiatorDiscordId, {
        content:
          'Your inhouse lobby could not be opened — the lobby bot did not respond. ' +
          'Try `/inhouse start` again.',
      });
    }
  }

  // ─── Recurring slots ───────────────────────────────────────────────────────

  private async loadSlots(): Promise<RecurringSlot[]> {
    const snap = await this.db.collection('inhouseConfig').doc('schedule').get();
    if (!snap.exists) return [];
    return ((snap.data()?.slots ?? []) as RecurringSlot[]).filter((s) => s.enabled);
  }

  private async materialiseRecurringSlots(): Promise<void> {
    const slots = await this.loadSlots();

    for (const slot of slots) {
      const startsAt = nextOccurrence(slot);
      if (!startsAt) continue;

      const openAhead = (slot.openAheadMinutes ?? DEFAULT_OPEN_AHEAD_MINUTES) * 60_000;
      if (startsAt.getTime() - Date.now() > openAhead) continue;

      // One game per slot per occurrence. The key is deterministic so a
      // restart, or a second gateway instance, cannot create a duplicate.
      const key = `${slot.id}__${startsAt.toISOString()}`;
      const marker = this.db.collection('inhouseScheduleRuns').doc(key);

      const claimed = await this.db.runTransaction(async (tx) => {
        const existing = await tx.get(marker);
        if (existing.exists) return false;
        tx.set(marker, { slotId: slot.id, startsAt: startsAt.toISOString(), createdAt: new Date().toISOString() });
        return true;
      });
      if (!claimed) continue;

      await this.createScheduledGame(slot, startsAt, marker.path);
    }
  }

  private async createScheduledGame(
    slot: RecurringSlot,
    startsAt: Date,
    markerPath: string
  ): Promise<void> {
    const created = await this.games.createGame({
      discordId: slot.hostDiscordId,
      displayName: slot.hostName,
      scheduledFor: startsAt.toISOString(),
    });

    if (!created.ok) {
      logger.error(`[Discord] Scheduled slot ${slot.id} failed: ${created.reason}`);
      // Release the marker so the next tick retries rather than silently
      // skipping tonight's game.
      await this.db.doc(markerPath).delete().catch(() => undefined);
      return;
    }

    // Scheduled games publish on creation. A community game nobody can see
    // defeats the entire purpose of having a rhythm.
    if (slot.autoPublish !== false) {
      await this.games.publish(created.game.id, slot.hostDiscordId);
    }

    await this.db.doc(markerPath).update({ gameId: created.game.id });
    await this.surfaces.update(created.game.id);

    logger.info(
      `[Discord] Created scheduled game ${created.game.id} for slot ${slot.label ?? slot.id} at ${startsAt.toISOString()}`
    );
  }

  // ─── Deferred opening ──────────────────────────────────────────────────────

  /**
   * Open lobbies for games whose start time is close enough.
   *
   * Covers both recurring slots and a host picking "in 1 hour" in the wizard —
   * both leave a game in `draft` with no leased account until now.
   */
  private async openDueGames(): Promise<void> {
    const horizon = new Date(Date.now() + 15 * 60_000).toISOString();

    const snap = await this.db
      .collection('inhouseGames')
      .where('state', '==', 'draft')
      .where('scheduledFor', '<=', horizon)
      .get();

    for (const doc of snap.docs) {
      const game = doc.data() as InhouseGame;
      const opened = await this.games.openLobby(game);

      if (!opened.ok) {
        logger.warn(`[Discord] Could not open scheduled game ${game.id}: ${opened.reason}`);
        await this.surfaces.dm(game.initiatorDiscordId, {
          content: `Your scheduled inhouse could not open a lobby: ${opened.reason}`,
        });
        continue;
      }

      await this.surfaces.update(game.id);
      logger.info(`[Discord] Opened scheduled game ${game.id}`);
    }
  }
}

/**
 * The next time this slot fires, at or after now.
 *
 * Works in fixed UTC offsets rather than named zones so it needs no timezone
 * database. `timeZoneOffsetMinutes` is the offset the admin configured; DST is
 * the admin panel's problem, and it is called out on `RecurringSlot`.
 */
export function nextOccurrence(slot: RecurringSlot, from: Date = new Date()): Date | null {
  const [hourStr, minuteStr] = slot.time.split(':');
  const hour = Number(hourStr);
  const minute = Number(minuteStr);

  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  if (!slot.daysOfWeek?.length) return null;

  // Search the next 8 days so a slot always resolves, whatever today is.
  for (let dayOffset = 0; dayOffset <= 8; dayOffset++) {
    const probe = new Date(from.getTime() + dayOffset * 86_400_000);

    // Convert the configured local time to UTC by subtracting the offset.
    const candidate = new Date(
      Date.UTC(
        probe.getUTCFullYear(),
        probe.getUTCMonth(),
        probe.getUTCDate(),
        hour,
        minute,
        0,
        0
      ) - slot.timeZoneOffsetMinutes * 60_000
    );

    if (candidate.getTime() < from.getTime()) continue;
    // The day-of-week test uses the local day, which is what an admin means by
    // "Tuesday 21:00" — not the UTC day, which can differ near midnight.
    const localDay = new Date(candidate.getTime() + slot.timeZoneOffsetMinutes * 60_000).getUTCDay();
    if (!slot.daysOfWeek.includes(localDay)) continue;

    return candidate;
  }

  return null;
}
