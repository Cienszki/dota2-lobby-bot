// src/inhouse/ban-guard.ts
// Enforcement point #4: the Dota lobby itself (§2).
//
// A ban is enforced at four independent points, because any single one is
// bypassable. This module owns the last one — the bot sees a banned Steam ID
// join the lobby and kicks it immediately. It is the only enforcement point
// that works against someone who was handed the lobby password directly, and
// the only one that works at all for a player who never linked Discord.
//
// The other three live elsewhere:
//   1. Discord role removal        → src/discord/moderation.ts
//   2. Discord Join button handler → src/discord/interactions.ts
//   3. Website API                 → the Next.js app (out of this repo)

import type { InhouseStore } from './store.js';
import type { ModerationRecord } from './types.js';
import { logger } from '../logger.js';

export interface BanGuardHooks {
  /** Remove the player from the Dota lobby. */
  kick: (steamId32: string) => Promise<void>;
  /** Send a one-line notice in lobby chat. Optional — silence is also fine. */
  announce?: (message: string) => Promise<void>;
  /** Report the enforcement so the website can show it happened. */
  report?: (payload: {
    steamId32: string;
    moderationId: string | null;
    reason: string;
  }) => Promise<void>;
}

/**
 * Checks arriving players against the ban index and kicks the banned ones.
 *
 * Results are cached per lobby session: a banned player who keeps rejoining
 * would otherwise generate one Firestore read per attempt, and a determined
 * griefer can rejoin fast. The cache is per-instance and cleared between
 * sessions, so an admin's unban takes effect on the next lobby at the latest —
 * and immediately for anyone not already cached.
 */
export class BanGuard {
  private cache = new Map<string, { banned: boolean; record: ModerationRecord | null; at: number }>();
  private static readonly CACHE_TTL_MS = 60_000;

  constructor(
    private store: InhouseStore,
    private hooks: BanGuardHooks
  ) {}

  /** Drop cached decisions. Call when a session ends or an unban is broadcast. */
  reset(): void {
    this.cache.clear();
  }

  /** Forget one player, so an unban applies without waiting for the TTL. */
  forget(steamId32: string): void {
    this.cache.delete(steamId32);
  }

  /**
   * Returns true when the player was banned and has been kicked.
   *
   * Fails **open** on a Firestore error: a transient outage should not turn
   * every arriving player into a kick. The other three enforcement points still
   * apply, and the error is logged loudly.
   */
  async enforce(steamId32: string, playerName?: string | null): Promise<boolean> {
    let status: { banned: boolean; record: ModerationRecord | null };

    const cached = this.cache.get(steamId32);
    if (cached && Date.now() - cached.at < BanGuard.CACHE_TTL_MS) {
      status = cached;
    } else {
      try {
        const discordId = (await this.store.findPlayerBySteamId(steamId32))?.discordId ?? null;
        status = await this.store.checkBan({ steamId32, discordId });
      } catch (error) {
        logger.error(
          `Ban check failed for ${steamId32} — failing open, player NOT kicked`,
          error
        );
        return false;
      }
      this.cache.set(steamId32, { ...status, at: Date.now() });
    }

    if (!status.banned) return false;

    const label = playerName ?? steamId32;
    logger.warn(`Banned player ${label} (${steamId32}) joined — kicking`);

    try {
      await this.hooks.kick(steamId32);
    } catch (error) {
      logger.error(`Failed to kick banned player ${steamId32}`, error);
    }

    // Deliberately terse and non-specific. A moderation trail in a public lobby
    // is its own kind of drama (§2) — the record lives on the website.
    if (this.hooks.announce) {
      try {
        await this.hooks.announce(`${label} is not able to join inhouses right now.`);
      } catch {
        // Announcement is cosmetic; the kick already happened.
      }
    }

    if (this.hooks.report) {
      try {
        await this.hooks.report({
          steamId32,
          moderationId: status.record?.id ?? null,
          reason: status.record?.reason ?? 'banned',
        });
      } catch {
        // Reporting is best-effort.
      }
    }

    return true;
  }
}
