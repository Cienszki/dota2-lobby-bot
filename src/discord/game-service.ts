// src/discord/game-service.ts
// Game operations, independent of how they were triggered.
//
// The wizard, the buttons, `!publish` in lobby chat and the website all end up
// here or at the equivalent worker-side method, so a game behaves identically
// no matter which surface touched it. Every method returns a plain result the
// caller renders — nothing here talks to Discord.

import type { Firestore } from 'firebase-admin/firestore';
import { InhouseStore, LOBBY_CAPACITY, leaseAccount, logger, releaseAccount, resolveSettings } from '@dota2inhouse/core';
import type { InhouseGame } from '@dota2inhouse/core';

export type JoinOutcome =
  | { kind: 'reserved'; game: InhouseGame; expiresAt: string; slotsOpen: number }
  | { kind: 'waitlisted'; game: InhouseGame; position: number }
  | { kind: 'needs_link'; game: InhouseGame }
  | { kind: 'already_in'; game: InhouseGame }
  | { kind: 'banned' }
  | { kind: 'unavailable'; reason: string };

export class GameService {
  private store: InhouseStore;

  constructor(
    private db: Firestore,
    private siteUrl: string
  ) {
    this.store = new InhouseStore(db);
  }

  get data(): InhouseStore {
    return this.store;
  }

  // ─── Creation (§5) ─────────────────────────────────────────────────────────

  /**
   * Create a game and open its Dota lobby.
   *
   * A first-time host gets a correctly configured lobby with one press, and
   * that property is most of the value of this project — so everything except
   * "when" comes from admin defaults, and anything unusual is a chat command
   * later, not a form.
   */
  async createGame(input: {
    discordId: string;
    displayName: string;
    scheduledFor?: string | null;
    newcomerFriendly?: boolean;
  }): Promise<{ ok: true; game: InhouseGame } | { ok: false; reason: string }> {
    const ban = await this.store.checkBan({ discordId: input.discordId });
    if (ban.banned) return { ok: false, reason: 'You cannot start inhouses right now.' };

    const player = await this.store.getPlayer(input.discordId);
    const defaults = await this.store.getAdminDefaults();
    const lobbyConfig = await this.store.getLobbyConfig();

    // The same cap the website applies. Enforcing it in only one place would
    // make it bypassable by starting the game from Discord instead of the site,
    // which is not a cap at all.
    //
    // Only *published* lobbies count. A host quietly filling a private game
    // isn't competing for the same players, so it must never block anyone.
    // Scheduled games don't count either — they hold no account and are not
    // recruiting yet.
    const recruiting = await this.store.listPublishedOpenGames();
    if (recruiting.length >= lobbyConfig.maxOpenLobbies) {
      return {
        ok: false,
        reason:
          `There are already ${recruiting.length} inhouses filling up. ` +
          `Join one of those instead — a third lobby splits the same players three ways ` +
          `and none of them reach ten.`,
      };
    }

    const game = await this.store.createGame({
      initiatorDiscordId: input.discordId,
      initiatorName: input.displayName,
      initiatorSteamId32: player?.steamId32 ?? null,
      settings: resolveSettings(defaults, { mode: 'inhouse' }),
      scheduledFor: input.scheduledFor ?? null,
      newcomerFriendly: input.newcomerFriendly ?? false,
    });

    // One shared password for every lobby, whichever surface opened it, so a
    // regular can type the same thing every night. The worker only generates one
    // when this is still null.
    if (lobbyConfig.password) {
      await this.store.updateGame(game.id, { lobbyPassword: lobbyConfig.password });
      game.lobbyPassword = lobbyConfig.password;
    }

    // A scheduled game doesn't hold a Steam account until it's nearly time —
    // the pool is sized for concurrent open lobbies, and a lobby opened four
    // hours early is four hours of a leased account doing nothing.
    if (game.scheduledFor && Date.parse(game.scheduledFor) - Date.now() > 15 * 60_000) {
      return { ok: true, game };
    }

    const opened = await this.openLobby(game);
    return opened.ok ? { ok: true, game: opened.game } : { ok: false, reason: opened.reason };
  }

  /** Lease a Steam account and queue the lobby-creation command for it. */
  async openLobby(
    game: InhouseGame
  ): Promise<{ ok: true; game: InhouseGame } | { ok: false; reason: string }> {
    const lease = await leaseAccount(this.db, game.id);
    if (!lease.ok || !lease.botAccountId) {
      await this.store.transitionState(game.id, 'failed', { endReason: 'no bot account available' });
      return { ok: false, reason: 'All lobby bots are busy right now. Try again in a few minutes.' };
    }

    await this.store.updateGame(game.id, { botAccountId: lease.botAccountId });
    await this.dispatch(lease.botAccountId, { type: 'create_inhouse_lobby', gameId: game.id });

    const updated = await this.store.getGame(game.id);
    return updated
      ? { ok: true, game: updated }
      : { ok: false, reason: 'Game vanished while opening the lobby.' };
  }

  // ─── Joining (§7.1) ────────────────────────────────────────────────────────

  /**
   * Handle a Join press.
   *
   * Linked players get a held slot and an automatic Steam invite. Unlinked
   * players get the credentials and the link offer — they can still play, they
   * just have to race for the slot, which is the honest difference between the
   * two states (§3).
   */
  async join(input: {
    gameId: string;
    discordId: string;
    displayName: string;
  }): Promise<JoinOutcome> {
    // Enforcement point 2 of 4: never trust a hidden button. The Join button is
    // rendered for everyone, so it must reject server-side on click (§2).
    const ban = await this.store.checkBan({ discordId: input.discordId });
    if (ban.banned) return { kind: 'banned' };

    const game = await this.store.getGame(input.gameId);
    if (!game) return { kind: 'unavailable', reason: 'That game no longer exists.' };
    if (game.locked) return { kind: 'unavailable', reason: 'The host has locked this lobby.' };
    if (game.state !== 'open' && game.state !== 'ready') {
      return { kind: 'unavailable', reason: 'That game is no longer taking players.' };
    }

    const player = await this.store.getPlayer(input.discordId);
    if (!player?.steamId32) return { kind: 'needs_link', game };

    // A banned Steam account on an unbanned Discord account, or vice versa.
    const steamBan = await this.store.checkBan({ steamId32: player.steamId32 });
    if (steamBan.banned) return { kind: 'banned' };

    const slots = await this.store.getSlots(game.id);
    if (player.steamIds.some((id) => slots.inLobby.includes(id))) {
      return { kind: 'already_in', game };
    }

    const reservation = await this.store.createReservation(game.id, {
      discordId: input.discordId,
      steamId32: player.steamId32,
      playerName: input.displayName,
      ttlSeconds: game.settings.reservationTtlSeconds,
    });

    if (reservation.ok) {
      // Invite every account they play on, not just the primary. We have no way
      // to know which one they are logged into right now, and this saves them
      // signing out and back in just to take a slot they already hold.
      if (game.botAccountId) {
        for (const steamId32 of player.steamIds.length ? player.steamIds : [player.steamId32]) {
          await this.dispatch(game.botAccountId, {
            type: 'invite_player',
            gameId: game.id,
            steamId32,
          });
        }
      }
      return {
        kind: 'reserved',
        game,
        expiresAt: reservation.reservation.expiresAt,
        slotsOpen: reservation.slotsOpen,
      };
    }

    if (reservation.reason === 'already_reserved') {
      return { kind: 'unavailable', reason: 'You already have a slot held for this game.' };
    }
    if (reservation.reason === 'already_in_lobby') return { kind: 'already_in', game };
    if (reservation.reason === 'full') {
      const entry = await this.store.addToWaitlist(game.id, {
        discordId: input.discordId,
        steamId32: player.steamId32,
        playerName: input.displayName,
      });
      const waitlist = await this.store.listWaitlist(game.id);
      return {
        kind: 'waitlisted',
        game,
        position: waitlist.findIndex((w) => w.discordId === entry.discordId) + 1,
      };
    }

    return { kind: 'unavailable', reason: 'That game is no longer taking players.' };
  }

  /** Release a held slot and promote whoever is next. */
  async leave(gameId: string, discordId: string): Promise<{ released: boolean }> {
    const released = await this.store.releaseReservation(gameId, discordId, 'cancelled');
    await this.store.removeFromWaitlist(gameId, discordId);
    return { released: released !== null };
  }

  // ─── Publishing (§6) ───────────────────────────────────────────────────────

  /**
   * Publish a game to the server.
   *
   * The gate exists because publishing pings a large group — it is the one
   * action worth gating. Admins bypass it, and so does anyone who has already
   * played the required number of games.
   */
  async publish(
    gameId: string,
    byDiscordId: string
  ): Promise<{ ok: boolean; message: string; game?: InhouseGame }> {
    const game = await this.store.getGame(gameId);
    if (!game) return { ok: false, message: 'That game no longer exists.' };
    if (game.published) return { ok: false, message: 'This game is already published.' };
    if (['finished', 'cancelled', 'expired', 'abandoned', 'failed'].includes(game.state)) {
      return { ok: false, message: 'That game is over.' };
    }

    const isAdmin = await this.store.isAdmin({ discordId: byDiscordId });
    const player = await this.store.getPlayer(byDiscordId);
    const gate = game.settings.publishGateGames;

    // The host of a lobby is never gated out of publishing their own lobby —
    // the gate is there to stop a stranger pinging the server, and a first-time
    // host who cannot open their own game up has a lobby that silently refuses
    // to go public. Matches the lobby-chat `!publish` path and the website,
    // which publishes on the host's behalf at creation for anyone.
    const isHost = game.initiatorDiscordId === byDiscordId;

    if (!isAdmin && !isHost && gate > 0 && (player?.gamesPlayed ?? 0) < gate) {
      return {
        ok: false,
        message: `You need ${gate} inhouse games before you can publish (you have ${player?.gamesPlayed ?? 0}).`,
      };
    }

    if (!isAdmin && game.settings.publishesPerDay > 0) {
      const today = await this.countPublishesToday(byDiscordId);
      if (today >= game.settings.publishesPerDay) {
        return {
          ok: false,
          message: `You've already published ${today} game(s) today.`,
        };
      }
    }

    await this.store.updateGame(gameId, {
      published: true,
      publishedAt: new Date().toISOString(),
      publishedByDiscordId: byDiscordId,
    });

    // Publishing is credited, not merely permitted — the one deliberate
    // incentive in the system, and what it competes over is generosity (§6).
    if (player) {
      await this.store.upsertPlayer(byDiscordId, { gamesPublished: player.gamesPublished + 1 });
    }

    const updated = await this.store.getGame(gameId);
    logger.info(`Game ${gameId} published by ${byDiscordId}`);
    return { ok: true, message: 'Published.', game: updated ?? undefined };
  }

  private async countPublishesToday(discordId: string): Promise<number> {
    const since = new Date();
    since.setHours(0, 0, 0, 0);

    const snap = await this.db
      .collection('inhouseGames')
      .where('publishedByDiscordId', '==', discordId)
      .where('publishedAt', '>=', since.toISOString())
      .get();
    return snap.size;
  }

  // ─── Ending ────────────────────────────────────────────────────────────────

  async cancel(gameId: string, byDiscordId: string): Promise<{ ok: boolean; message: string }> {
    const game = await this.store.getGame(gameId);
    if (!game) return { ok: false, message: 'That game no longer exists.' };

    const isAdmin = await this.store.isAdmin({ discordId: byDiscordId });
    if (game.initiatorDiscordId !== byDiscordId && !isAdmin) {
      return { ok: false, message: 'Only the host can cancel this game.' };
    }
    if (game.state === 'in_progress') {
      return { ok: false, message: 'The match has already started.' };
    }

    await this.store.transitionState(gameId, 'cancelled', { endReason: 'cancelled by host' });
    await this.teardown(game);
    return { ok: true, message: 'Game cancelled.' };
  }

  /** Tell the worker to drop the lobby and return its Steam account to the pool. */
  async teardown(game: InhouseGame): Promise<void> {
    if (!game.botAccountId) return;
    await this.dispatch(game.botAccountId, { type: 'end_inhouse_session', gameId: game.id });
    await releaseAccount(this.db, game.botAccountId);
  }

  /**
   * `Run it back` (§9) — a fresh lobby with the same roster pre-invited.
   * A group that just played together is the cheapest possible next game.
   */
  async runItBack(
    previousGameId: string,
    byDiscordId: string,
    displayName: string
  ): Promise<{ ok: true; game: InhouseGame; invited: number } | { ok: false; reason: string }> {
    const previous = await this.store.getGame(previousGameId);
    if (!previous) return { ok: false, reason: 'That game no longer exists.' };

    const created = await this.createGame({ discordId: byDiscordId, displayName });
    if (!created.ok) return created;

    const roster = await this.store.listMemberships(previousGameId, false);
    const steamIds = roster.map((m) => m.steamId32);

    if (created.game.botAccountId && steamIds.length) {
      for (const steamId32 of steamIds) {
        await this.dispatch(created.game.botAccountId, {
          type: 'invite_player',
          gameId: created.game.id,
          steamId32,
        });
      }
    }

    return { ok: true, game: created.game, invited: steamIds.length };
  }

  // ─── Worker dispatch ───────────────────────────────────────────────────────

  /** Queue a command for the worker that owns a lobby. */
  async dispatch(botAccountId: string, command: Record<string, unknown>): Promise<void> {
    await this.store.enqueueBotCommand(botAccountId, command);
  }

  /** Slots a member of the public could still take, for card footers. */
  slotsOpen(game: InhouseGame): number {
    return game.slotSnapshot?.slotsOpen ?? LOBBY_CAPACITY;
  }

  get site(): string {
    return this.siteUrl;
  }
}
