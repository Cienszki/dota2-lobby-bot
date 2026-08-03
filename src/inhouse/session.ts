// src/inhouse/session.ts
// Worker-side orchestrator for one inhouse game.
//
// Owns everything that must react to the Dota 2 GC in real time:
//   - syncing lobby members into the attendance-bearing membership records
//   - consuming reservations the instant their owner walks in (§7.1)
//   - enforcing bans at the lobby (§2, enforcement point 4)
//   - routing lobby chat commands (§7.3)
//   - the abortable pre-launch countdown (§7.2)
//   - reservation expiry, waitlist promotion, idle expiry, publish nudge (§6, §9)
//
// It deliberately does NOT render anything. Discord surfaces are driven by the
// gateway process watching Firestore, so publishing from lobby chat, a button,
// or the website all converge on the same state change.

import type { DotaClient, LobbyChatMessage, LobbyPlayerInfo } from '../dota-client.js';
import { InhouseStore, LOBBY_CAPACITY, LOBBY_VISIBILITY, lobbyVisibilityFor, ingestMatchResult, issueLinkCode, logger } from '@dota2inhouse/core';
import type { InhouseGame, ResolvedSettings, TeamSide } from '@dota2inhouse/core';
import { BanGuard } from './ban-guard.js';
import { LobbyCommandRouter, type CommandHooks } from './chat-commands.js';

export type EmitEvent = (event: Record<string, unknown>) => Promise<void>;

export interface SessionDeps {
  store: InhouseStore;
  dotaClient: DotaClient;
  emit: EmitEvent;
  /** Public site URL, used in `!link` instructions and match links. */
  siteUrl: string;
  /** Steam32 IDs with admin powers. Refreshed from Firestore by the caller. */
  isAdmin: (steamId32: string) => Promise<boolean>;
}

/** How often the housekeeping ticker runs. */
const TICK_INTERVAL_MS = 15_000;

export class InhouseSession {
  private game: InhouseGame;
  private readonly store: InhouseStore;
  private readonly dota: DotaClient;
  private readonly emit: EmitEvent;

  private banGuard: BanGuard;
  private router: LobbyCommandRouter;

  private ticker: ReturnType<typeof setInterval> | null = null;
  private countdownTimer: ReturnType<typeof setTimeout> | null = null;
  private countdownTicks: ReturnType<typeof setTimeout>[] = [];
  private launching = false;
  private stopped = false;

  /** Guards against two overlapping member syncs interleaving their writes. */
  private syncing = false;
  /** Serialized last-written slot snapshot, so unchanged states cost nothing. */
  private lastSlotFingerprint = '';
  /** Visibility currently applied to the Dota lobby, to avoid redundant writes. */
  private appliedVisibility: number | null = null;

  constructor(
    game: InhouseGame,
    private deps: SessionDeps
  ) {
    this.game = game;
    this.store = deps.store;
    this.dota = deps.dotaClient;
    this.emit = deps.emit;

    this.banGuard = new BanGuard(this.store, {
      kick: (steamId32) => this.dota.kickPlayer(steamId32),
      announce: (message) => this.dota.sendChatMessage(message),
      report: async (payload) => {
        await this.emit({
          type: 'inhouse_ban_enforced',
          gameId: this.game.id,
          ...payload,
          timestamp: new Date().toISOString(),
        });
      },
    });

    this.router = new LobbyCommandRouter(this.store, this.commandHooks());
  }

  get gameId(): string {
    return this.game.id;
  }

  /** Refresh the cached game document after an external change. */
  async refresh(): Promise<void> {
    const latest = await this.store.getGame(this.game.id);
    if (latest) this.game = latest;
  }

  start(): void {
    this.stopped = false;
    this.ticker = setInterval(() => void this.tick(), TICK_INTERVAL_MS);
    void this.dota.parkAsBroadcaster();
    logger.info(`InhouseSession started for game ${this.game.id} (#${this.game.gameNumber})`);
  }

  stop(): void {
    this.stopped = true;
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
    this.clearCountdown();
    this.banGuard.reset();
    this.router.reset();
    logger.info(`InhouseSession stopped for game ${this.game.id}`);
  }

  // ─── GC event intake ───────────────────────────────────────────────────────

  /**
   * Reconcile the GC's member list into Firestore.
   *
   * The GC re-sends the full list on every change, so this is a full
   * reconciliation rather than a diff: anyone present is upserted, anyone
   * previously present and now absent is marked as left. That makes it robust
   * to dropped updates, which do happen.
   */
  async onLobbyUpdate(players: LobbyPlayerInfo[]): Promise<void> {
    if (this.stopped || this.syncing) return;
    this.syncing = true;

    try {
      const botId = this.dota.botSteamId32;
      // Excluding the bot is what keeps every count below honest (§7).
      const humans = players.filter((p) => p.steamId32 !== botId && p.steamId32 !== '0');

      const previous = await this.store.listMemberships(this.game.id, true);
      const previousIds = new Set(previous.map((m) => m.steamId32));
      const currentIds = new Set(humans.map((p) => p.steamId32));

      for (const player of humans) {
        const isNew = !previousIds.has(player.steamId32);

        if (isNew) {
          // Ban check happens before the membership write, so a banned player
          // never lands in the ledger as a participant.
          if (await this.banGuard.enforce(player.steamId32)) continue;
        }

        // Resolve the person on first sight so the membership carries their
        // Discord identity: slot accounting needs it to spot someone who
        // reserved on one account and walked in on another, and rendering
        // needs their server nickname rather than a Steam persona from 2013.
        const owner = isNew ? await this.store.findPlayerBySteamId(player.steamId32) : null;

        await this.store.upsertMembership(this.game.id, {
          steamId32: player.steamId32,
          side: player.team as TeamSide,
          slot: player.slot,
          playerName: player.playerName ?? null,
          ...(owner
            ? { discordId: owner.discordId, displayName: owner.discordName ?? undefined }
            : {}),
        });

        if (isNew) {
          // A reservation stops counting the instant its owner appears.
          const consumed = await this.store.consumeReservationBySteamId(
            this.game.id,
            player.steamId32
          );
          await this.store.touchGame(this.game.id);
          await this.emit({
            type: 'inhouse_player_joined',
            gameId: this.game.id,
            steamId32: player.steamId32,
            reservationConsumed: consumed !== null,
            timestamp: new Date().toISOString(),
          });
        }
      }

      for (const gone of previous.filter((m) => !currentIds.has(m.steamId32))) {
        await this.store.markMembershipLeft(this.game.id, gone.steamId32);
        await this.store.touchGame(this.game.id);
        await this.emit({
          type: 'inhouse_player_left',
          gameId: this.game.id,
          steamId32: gone.steamId32,
          timestamp: new Date().toISOString(),
        });
        // A dropout is one of the best moments to convert a quiet game into a
        // public one, so backfill immediately rather than waiting for the tick.
        await this.backfillOpenSlots();
      }

      await this.publishSlotState();
    } catch (error) {
      logger.error(`Lobby sync failed for game ${this.game.id}`, error);
    } finally {
      this.syncing = false;
    }
  }

  /** Route a lobby chat message through the command router. */
  async onChatMessage(msg: LobbyChatMessage): Promise<boolean> {
    if (this.stopped) return false;
    await this.refresh();
    return this.router.handle(this.game, msg.steamId32, msg.playerName, msg.message);
  }

  /** Called when the GC reports the match has actually launched. */
  async onMatchStarted(matchId: number): Promise<void> {
    this.clearCountdown();
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;

    await this.store.transitionState(this.game.id, 'in_progress', { dotaMatchId: matchId });
    await this.refresh();

    // Anyone who reserved a slot and never arrived is a soft no-show (§9).
    await this.recordNoShows();

    await this.emit({
      type: 'inhouse_match_started',
      gameId: this.game.id,
      dotaMatchId: matchId,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Called when the GC tears the lobby down.
   *
   * This is the match-end signal — the same one the tournament flow has always
   * used to close out a game and open the next one in a series. `matchId` is
   * null when the lobby was destroyed for some other reason (the bot was
   * kicked, the host cancelled, the lobby timed out before launch), and that
   * case must not be mistaken for a finished game.
   */
  async onLobbyCleared(matchId: string | null): Promise<void> {
    if (this.stopped) return;

    if (!matchId) {
      // Nothing was ever played. Leave the state machine alone — cancel and
      // expire have their own paths, and guessing here would overwrite them.
      logger.info(`Lobby for game ${this.game.id} cleared with no match — no result to ingest`);
      this.stop();
      return;
    }

    await this.refresh();
    logger.info(`Match ${matchId} ended for game ${this.game.id} — resolving result`);

    await this.emit({
      type: 'inhouse_match_ended',
      gameId: this.game.id,
      dotaMatchId: Number(matchId),
      timestamp: new Date().toISOString(),
    });

    this.startIngestion(Number(matchId));
  }

  /**
   * Resolve the result and write the ledger.
   *
   * Deliberately fire-and-forget: nothing in the lobby flow may block on an
   * external API. The Steam Web API usually answers within a minute or two of
   * the match ending, and the silly awards are chased separately from OpenDota
   * afterwards.
   */
  private startIngestion(matchId: number): void {
    void ingestMatchResult(this.store, this.game, matchId)
      .then(async (result) => {
        if (!result) return;
        await this.emit({
          type: 'inhouse_match_finished',
          gameId: this.game.id,
          dotaMatchId: result.matchId,
          radiantWin: result.radiantWin,
          durationSeconds: result.durationSeconds,
          awards: result.awards,
          abandoners: result.abandoners,
          attendanceCount: result.attendance.length,
          parsed: result.parsed,
          timestamp: new Date().toISOString(),
        });
      })
      .catch((error) => {
        logger.error(`Ingestion failed for game ${this.game.id}`, error);
      })
      .finally(() => this.stop());
  }

  // ─── Slot state broadcasting ───────────────────────────────────────────────

  /**
   * Emit the current slot picture so Discord and the website can re-render.
   *
   * Reserved players are reported separately from in-lobby players, never
   * merged: `slotsOpen` has to mean "this many people can act on it right now"
   * (§7.1).
   */
  private async publishSlotState(): Promise<void> {
    const slots = await this.store.getSlots(this.game.id);

    const snapshot = {
      inLobby: slots.inLobby,
      radiant: slots.radiant,
      dire: slots.dire,
      unassigned: slots.unassigned,
      committed: slots.committed,
      slotsOpen: slots.slotsOpen,
      reserved: slots.pendingReservations.map((r) => ({
        discordId: r.discordId,
        steamId32: r.steamId32,
        playerName: r.playerName,
        expiresAt: r.expiresAt,
      })),
    };

    // The GC re-sends the lobby on every trivial change (someone toggling ready,
    // a hero preview, a spectator arriving). Writing unconditionally would mean
    // a Firestore write and a Discord re-render per event, so compare first and
    // write only when the slot picture a human would see has actually moved.
    const fingerprint = JSON.stringify(snapshot);
    if (fingerprint !== this.lastSlotFingerprint) {
      this.lastSlotFingerprint = fingerprint;
      await this.store.updateGame(this.game.id, {
        slotSnapshot: { ...snapshot, updatedAt: new Date().toISOString() },
      });
    }

    // `ready` means ten humans are physically present. Reservations never
    // satisfy it — a reservation is not a player.
    if (slots.ready && this.game.state === 'open') {
      await this.store.transitionState(this.game.id, 'ready');
      await this.refresh();
      await this.emit({
        type: 'inhouse_lobby_ready',
        gameId: this.game.id,
        radiant: slots.radiant,
        dire: slots.dire,
        timestamp: new Date().toISOString(),
      });
    } else if (!slots.ready && this.game.state === 'ready') {
      // Someone left after we hit ten — go back to open so Join re-enables.
      await this.store.transitionState(this.game.id, 'open');
      await this.refresh();
      this.clearCountdown();
    }
  }

  // ─── Countdown and launch (§7.2) ───────────────────────────────────────────

  private clearCountdown(): void {
    if (this.countdownTimer) clearTimeout(this.countdownTimer);
    this.countdownTimer = null;
    for (const t of this.countdownTicks) clearTimeout(t);
    this.countdownTicks = [];
  }

  private countdownRunning(): boolean {
    return this.countdownTimer !== null;
  }

  /**
   * Begin the abortable countdown. Cheap insurance against a fat-fingered
   * `!start` — and the `!cancel` is what makes `!start` safe to hand to all ten
   * players rather than just the host.
   */
  private async startCountdown(opts: { force: boolean; byName: string }): Promise<void> {
    if (this.countdownRunning() || this.launching) return;

    const seconds = Math.max(5, this.game.settings.startCountdownSeconds);
    await this.dota.sendChatMessage(
      `${opts.byName} started the game. Launching in ${seconds}s — !cancel to abort.`
    );

    // Announce at the round numbers people expect, not every second.
    for (const at of [20, 10, 5].filter((t) => t < seconds)) {
      this.countdownTicks.push(
        setTimeout(
          () => void this.dota.sendChatMessage(`${at}...`).catch(() => undefined),
          (seconds - at) * 1000
        )
      );
    }

    this.countdownTimer = setTimeout(() => void this.launch(opts.force), seconds * 1000);

    await this.emit({
      type: 'inhouse_countdown_started',
      gameId: this.game.id,
      seconds,
      startedBy: opts.byName,
      force: opts.force,
      timestamp: new Date().toISOString(),
    });
  }

  private async launch(force: boolean): Promise<void> {
    this.clearCountdown();
    if (this.launching) return;
    this.launching = true;

    try {
      const slots = await this.store.getSlots(this.game.id);
      if (!force && !slots.ready) {
        await this.dota.sendChatMessage('Someone left — start cancelled.');
        this.launching = false;
        return;
      }

      // Settings are frozen from here on; the lobby is locked so nobody can
      // wander in during hero selection.
      await this.store.updateGame(this.game.id, { locked: true });
      await this.dota.startGame();
      logger.info(`Game ${this.game.id} launch initiated (force=${force})`);
    } catch (error) {
      this.launching = false;
      logger.error(`Launch failed for game ${this.game.id}`, error);
      await this.dota.sendChatMessage('Could not start the game — try !start again.').catch(() => undefined);
      await this.emit({
        type: 'inhouse_launch_failed',
        gameId: this.game.id,
        message: error instanceof Error ? error.message : String(error),
        timestamp: new Date().toISOString(),
      });
    }
  }

  // ─── Housekeeping ticker ───────────────────────────────────────────────────

  private async tick(): Promise<void> {
    if (this.stopped) return;

    try {
      await this.refresh();
      if (this.game.state !== 'open' && this.game.state !== 'ready') return;

      await this.reconcileLobbyVisibility();
      await this.expireReservations();
      await this.backfillOpenSlots();
      await this.checkPublishNudge();
      await this.checkIdleExpiry();
    } catch (error) {
      logger.error(`Tick failed for game ${this.game.id}`, error);
    }
  }

  /** Drop lapsed reservations, tell the player, and free the slot. */
  private async expireReservations(): Promise<void> {
    const lapsed = await this.store.expireLapsedReservations(this.game.id);
    if (!lapsed.length) return;

    for (const reservation of lapsed) {
      await this.emit({
        type: 'inhouse_reservation_expired',
        gameId: this.game.id,
        discordId: reservation.discordId,
        steamId32: reservation.steamId32,
        timestamp: new Date().toISOString(),
      });
    }
    await this.publishSlotState();
  }

  /**
   * Fill freed slots: waitlist first, then let the gateway try the ready pool.
   *
   * On an *unpublished* game the bot never pulls strangers in — it emits a
   * publish suggestion instead (§9). Publishing is the host's call, always.
   */
  private async backfillOpenSlots(): Promise<void> {
    const slots = await this.store.getSlots(this.game.id);
    if (slots.slotsOpen <= 0 || this.game.locked) return;

    let remaining = slots.slotsOpen;

    while (remaining > 0) {
      const next = await this.store.popWaitlistHead(this.game.id);
      if (!next) break;
      if (!next.steamId32) continue; // unlinked: can't hold a slot for them

      const created = await this.store.createReservation(this.game.id, {
        discordId: next.discordId,
        steamId32: next.steamId32,
        playerName: next.playerName,
        ttlSeconds: this.game.settings.reservationTtlSeconds,
      });

      if (!created.ok) break;

      remaining--;
      await this.emit({
        type: 'inhouse_waitlist_promoted',
        gameId: this.game.id,
        discordId: next.discordId,
        steamId32: next.steamId32,
        expiresAt: created.reservation.expiresAt,
        timestamp: new Date().toISOString(),
      });
    }

    if (remaining > 0) {
      await this.emit({
        type: 'inhouse_slots_open',
        gameId: this.game.id,
        slotsOpen: remaining,
        published: this.game.published,
        // The gateway uses this to decide between pulling from the ready pool
        // (published) and offering the host a Publish button (unpublished).
        canPullStrangers: this.game.published,
        timestamp: new Date().toISOString(),
      });
    }

    await this.publishSlotState();
  }

  /**
   * If a lobby has sat at 5-9 for the configured window, ask the host whether
   * to publish (§6).
   *
   * Stalled lobbies mostly stall because the host forgot he had a megaphone or
   * didn't want to seem pushy using it. Being asked resolves both — and the
   * suggestion fires exactly once, because a bot that keeps asking is nagging.
   */
  private async checkPublishNudge(): Promise<void> {
    if (this.game.published || this.game.nudgedAt) return;

    const window = this.game.settings.autoPublishNudgeMinutes;
    if (window <= 0) return;

    const slots = await this.store.getSlots(this.game.id);
    if (slots.committed < 5 || slots.committed >= LOBBY_CAPACITY) return;

    const ageMinutes = (Date.now() - Date.parse(this.game.createdAt)) / 60_000;
    if (ageMinutes < window) return;

    await this.store.updateGame(this.game.id, { nudgedAt: new Date().toISOString() });
    await this.refresh();

    await this.dota.sendChatMessage(
      `Still need ${LOBBY_CAPACITY - slots.committed}. !publish to open this up to the server.`
    );
    await this.emit({
      type: 'inhouse_publish_nudge',
      gameId: this.game.id,
      slotsOpen: slots.slotsOpen,
      timestamp: new Date().toISOString(),
    });
  }

  /** Tear down a lobby nobody is using, so its Steam account goes back to the pool. */
  private async checkIdleExpiry(): Promise<void> {
    const limit = this.game.settings.idleLobbyExpiryMinutes;
    if (limit <= 0) return;

    const idleMinutes = (Date.now() - Date.parse(this.game.lastActivityAt)) / 60_000;
    if (idleMinutes < limit) return;

    logger.info(`Game ${this.game.id} idle for ${Math.round(idleMinutes)}m — expiring`);
    await this.dota.sendChatMessage('Lobby has been quiet for a while — closing it.').catch(() => undefined);
    await this.store.transitionState(this.game.id, 'expired', {
      endReason: `idle for ${Math.round(idleMinutes)} minutes`,
    });
    await this.emit({
      type: 'inhouse_game_expired',
      gameId: this.game.id,
      idleMinutes: Math.round(idleMinutes),
      timestamp: new Date().toISOString(),
    });
    this.stop();
  }

  /**
   * Mark soft no-shows: reserved a slot, never entered the lobby (§9).
   *
   * Tracked, never surfaced publicly, and auto-recovering — no strikes channel,
   * no punishment ladder. No-shows aren't misconduct.
   */
  private async recordNoShows(): Promise<void> {
    const reservations = await this.store.listAllReservations(this.game.id);
    const noShows = reservations.filter((r) => r.consumedAt === null && r.releaseReason === 'expired');

    for (const reservation of noShows) {
      const player = await this.store.getPlayer(reservation.discordId);
      if (!player) continue;
      await this.store.upsertPlayer(reservation.discordId, {
        noShowCount: player.noShowCount + 1,
        lastNoShowAt: new Date().toISOString(),
      });
    }

    if (noShows.length) {
      logger.info(`Recorded ${noShows.length} no-show(s) for game ${this.game.id}`);
    }
  }

  // ─── Command hooks ─────────────────────────────────────────────────────────

  private commandHooks(): CommandHooks {
    return {
      siteUrl: this.deps.siteUrl,

      reply: (message) => this.dota.sendChatMessage(message),
      kick: (steamId32) => this.dota.kickPlayer(steamId32),

      startCountdown: (opts) => this.startCountdown(opts),
      cancelCountdown: () => {
        if (!this.countdownRunning()) return false;
        this.clearCountdown();
        return true;
      },
      countdownRunning: () => this.countdownRunning(),

      applySettings: (patch) => this.applySettings(patch),
      publish: (bySteamId32) => this.publish(bySteamId32),

      setLocked: async (locked) => {
        await this.store.updateGame(this.game.id, { locked });
        await this.refresh();
        await this.emit({
          type: locked ? 'inhouse_lobby_locked' : 'inhouse_lobby_unlocked',
          gameId: this.game.id,
          timestamp: new Date().toISOString(),
        });
      },

      transferHost: async (toSteamId32, toName) => {
        const player = await this.store.findPlayerBySteamId(toSteamId32);
        await this.store.updateGame(this.game.id, {
          initiatorSteamId32: toSteamId32,
          initiatorName: toName,
          ...(player ? { initiatorDiscordId: player.discordId } : {}),
        });
        await this.refresh();
        await this.emit({
          type: 'inhouse_host_transferred',
          gameId: this.game.id,
          toSteamId32,
          toDiscordId: player?.discordId ?? null,
          timestamp: new Date().toISOString(),
        });
      },

      isAdmin: (steamId32) => this.deps.isAdmin(steamId32),

      issueLinkCode: (steamId32, playerName) => issueLinkCode(this.store, steamId32, playerName),

      unlinkSteam: async (steamId32, playerName) => {
        const player = await this.store.findPlayerBySteamId(steamId32);
        if (!player) {
          return { message: `${playerName}: this Steam account is not linked to anything.` };
        }

        // Only the account they are sitting here on — someone fixing a typo on
        // their smurf must not lose their main.
        const result = await this.store.unlinkSteamAccount(player.discordId, steamId32);
        if (!result.ok) {
          return { message: `${playerName}: this Steam account is not linked to anything.` };
        }

        await this.emit({
          type: 'inhouse_account_unlinked',
          gameId: this.game.id,
          steamId32,
          discordId: player.discordId,
          gamesDetached: result.gamesDetached,
          timestamp: new Date().toISOString(),
        });

        return {
          message: result.remaining.length
            ? `${playerName}: unlinked this account. You still have ${result.remaining.length} linked.`
            : `${playerName}: unlinked. Type !link <your discord name> to connect the right account.`,
        };
      },

      requestDiscordLink: async (steamId32, playerName, discordQuery) => {
        // Already linked? Say so rather than sending a pointless DM.
        const existing = await this.store.findPlayerBySteamId(steamId32);
        if (existing) {
          return { message: `${playerName}: this Steam account is already linked.` };
        }

        await this.emit({
          type: 'inhouse_link_requested',
          gameId: this.game.id,
          steamId32,
          playerName,
          discordQuery,
          timestamp: new Date().toISOString(),
        });
        return {
          message: `${playerName}: sent a confirmation to "${discordQuery}" on Discord — they need to accept it.`,
        };
      },

      fileReport: async (input) => {
        // Routes to admins and does nothing else, by design (§2).
        await this.emit({
          type: 'inhouse_report_filed',
          gameId: this.game.id,
          ...input,
          timestamp: new Date().toISOString(),
        });
      },

      banPlayer: async (input) => {
        const admin = await this.store.findPlayerBySteamId(input.adminSteamId32);
        const subject = await this.store.findPlayerBySteamId(input.subjectSteamId32);
        const priorBans = await this.store.countPriorBans({
          steamId32: input.subjectSteamId32,
          discordId: subject?.discordId,
        });

        // Walk the ladder: warn → 7d → 30d → permanent, with the rung chosen
        // from how many bans this person already has.
        const ladder = this.game.settings.banLadderDays;
        const durationDays = ladder[Math.min(priorBans, ladder.length - 1)] ?? 0;

        const record = await this.store.createModerationRecord({
          kind: 'ban',
          subjectSteamId32: input.subjectSteamId32,
          subjectDiscordId: subject?.discordId ?? null,
          subjectName: input.subjectName,
          reason: input.reason,
          adminId: admin?.discordId ?? input.adminSteamId32,
          sourceGameId: this.game.id,
          durationDays,
        });

        this.banGuard.forget(input.subjectSteamId32);

        await this.emit({
          type: 'inhouse_ban_created',
          gameId: this.game.id,
          moderationId: record.id,
          subjectSteamId32: input.subjectSteamId32,
          subjectDiscordId: record.subjectDiscordId,
          identityGap: record.identityGap,
          durationDays,
          timestamp: new Date().toISOString(),
        });

        const length = durationDays > 0 ? `${durationDays} days` : 'permanently';
        return { message: `${input.subjectName} removed and banned ${length}.` };
      },

      statsFor: async (steamId32) => {
        const player = await this.store.findPlayerBySteamId(steamId32);
        if (player) {
          return {
            gamesPlayed: player.gamesPlayed,
            nightsPlayed: player.nightsPlayed,
            distinctTeammates: player.distinctTeammates,
            gamesPublished: player.gamesPublished,
            linked: true,
          };
        }
        // Unlinked players still have a full match history — the league data
        // knows them even though they've never signed in (§3). This is the
        // common case, not the exception.
        const stats = await this.store.getStatsForSteamId(steamId32);
        return {
          gamesPlayed: stats.gamesPlayed,
          nightsPlayed: stats.nightsPlayed,
          distinctTeammates: 0,
          gamesPublished: 0,
          linked: false,
        };
      },

      communityRecord: () => this.store.getCommunityRecord(),
      lastGameUrl: async () => {
        const last = await this.store.getMostRecentFinishedGame();
        return last ? `${this.deps.siteUrl}/games/${last.id}` : null;
      },
    };
  }

  private async applySettings(patch: Partial<ResolvedSettings>): Promise<void> {
    const settings = { ...this.game.settings, ...patch };
    await this.store.updateGame(this.game.id, { settings });
    await this.refresh();

    // Push the change to the live lobby so players see it immediately.
    await this.dota.applyLobbySettings({
      gameMode: settings.gameMode,
      serverRegion: settings.serverRegion,
      dotaTvDelay: settings.dotaTvDelay,
      selectionPriorityRules: settings.selectionPriorityRules,
      leagueId: settings.leagueId || undefined,
      visibility: lobbyVisibilityFor(this.game.published),
    });

    await this.emit({
      type: 'inhouse_settings_changed',
      gameId: this.game.id,
      settings,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Keep the Dota lobby's visibility in step with whether the game is published.
   *
   * This is what makes the most common join path work at all: someone hears
   * about the game, opens Dota and finds it in the in-game lobby browser
   * without ever touching Discord. An unlisted lobby does not appear there, so
   * a published game that is still Unlisted is effectively invisible to
   * everyone the host didn't personally message.
   *
   * Reconciled on a tick rather than only on `!publish`, because a game can be
   * published from the Discord button or the website — neither of which runs in
   * this process.
   */
  private async reconcileLobbyVisibility(): Promise<void> {
    const desired = lobbyVisibilityFor(this.game.published);
    if (desired === this.appliedVisibility) return;

    try {
      await this.dota.applyLobbySettings({ visibility: desired });
      this.appliedVisibility = desired;
      logger.info(
        `Game ${this.game.id}: lobby is now ` +
          `${desired === LOBBY_VISIBILITY.public ? 'PUBLIC (listed in the lobby browser)' : 'UNLISTED'}`
      );
    } catch (error) {
      // Retried on the next tick — a failure here means people can't find the
      // lobby, so it must not be swallowed silently.
      logger.error(`Failed to set lobby visibility for game ${this.game.id}`, error);
    }
  }

  /**
   * Publish the game to the server — the single most important interaction in
   * the product (§6).
   *
   * The gate exists because publishing pings a large group, so it is the one
   * action worth gating. Everything else about the flow is built to make this
   * feel free to press.
   */
  private async publish(bySteamId32: string): Promise<{ ok: boolean; message: string }> {
    if (this.game.published) {
      return { ok: false, message: 'Already published.' };
    }

    const player = await this.store.findPlayerBySteamId(bySteamId32);
    const gate = this.game.settings.publishGateGames;

    if (gate > 0 && !(await this.deps.isAdmin(bySteamId32))) {
      const gamesPlayed = player
        ? player.gamesPlayed
        : (await this.store.listAttendanceForSteamId(bySteamId32)).length;

      if (gamesPlayed < gate) {
        return {
          ok: false,
          message: `You need ${gate} inhouse games before publishing (you have ${gamesPlayed}).`,
        };
      }
    }

    const slots = await this.store.getSlots(this.game.id);
    await this.store.updateGame(this.game.id, {
      published: true,
      publishedAt: new Date().toISOString(),
      publishedByDiscordId: player?.discordId ?? null,
    });
    await this.refresh();

    // Publishing is credited, not merely permitted — it's the one deliberate
    // incentive in the system, and what it competes over is generosity (§6).
    if (player) {
      await this.store.upsertPlayer(player.discordId, {
        gamesPublished: player.gamesPublished + 1,
      });
    }

    // Make it findable in the in-game lobby browser right away rather than
    // waiting for the next tick — the ping goes out now.
    await this.reconcileLobbyVisibility();

    await this.emit({
      type: 'inhouse_game_published',
      gameId: this.game.id,
      publishedBySteamId32: bySteamId32,
      publishedByDiscordId: player?.discordId ?? null,
      slotsOpen: slots.slotsOpen,
      timestamp: new Date().toISOString(),
    });

    return { ok: true, message: `Published — ${slots.slotsOpen} slots open to the server.` };
  }
}
