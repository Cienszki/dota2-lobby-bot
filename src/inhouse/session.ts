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
//   - host handover: assigning and reassigning the initiator as players come
//     and go, for lobbies that can now arrive with nobody named at all (§8a)
//
// It deliberately does NOT render anything. Discord surfaces are driven by the
// gateway process watching Firestore, so publishing from lobby chat, a button,
// or the website all converge on the same state change.

import type { DotaClient, LobbyChatMessage, LobbyPlayerInfo } from '../dota-client.js';
import { InhouseStore, LOBBY_CAPACITY, LOBBY_VISIBILITY, PLAYING_SIDES, lobbyVisibilityFor, issueLinkCode, logger } from '@dota2inhouse/core';
import type { InhouseGame, Membership, ResolvedSettings, TeamSide } from '@dota2inhouse/core';
import { BanGuard } from './ban-guard.js';
import { LobbyCommandRouter, type CommandHooks } from './chat-commands.js';
import { notifyMatchFinished } from './match-webhook.js';

export type EmitEvent = (event: Record<string, unknown>) => Promise<void>;

export interface SessionDeps {
  store: InhouseStore;
  dotaClient: DotaClient;
  emit: EmitEvent;
  /** Public site URL, used in `!link` instructions and match links. */
  siteUrl: string;
  /**
   * Shared secret for the website's match-finished webhook. Null disables the
   * fast path; the website's cron sweep still ingests from `dotaMatchId`.
   */
  webhookSecret: string | null;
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

  /** Pending "you are now host" chat message — one per game, see §8a below. */
  private hostAnnounceTimer: ReturnType<typeof setTimeout> | null = null;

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
    this.clearHostAnnounce();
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

      await this.reconcileHost();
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
    logger.info(`Match ${matchId} ended for game ${this.game.id} — handing off to the website`);

    await this.emit({
      type: 'inhouse_match_ended',
      gameId: this.game.id,
      dotaMatchId: Number(matchId),
      timestamp: new Date().toISOString(),
    });

    await this.handOffResult(Number(matchId));
  }

  /**
   * Record the match ID and ask the website to ingest it.
   *
   * The worker no longer resolves results itself. Two halves writing the same
   * ledger inflated every player's `gamesPlayed`, because the attendance rows
   * are idempotent but the counters are not — so ingestion now happens in
   * exactly one place, on the website, from OpenDota.
   *
   * Order matters. `dotaMatchId` is written and awaited first because it is the
   * durable contract: the website sweeps for games carrying a match ID with no
   * match record, so once that field lands the result cannot be lost. The
   * webhook only decides whether it happens in seconds or within the hour, so
   * it is fire-and-forget and its failure is never fatal.
   *
   * `state` is deliberately left at `in_progress` — the website sets `finished`
   * once the result is actually in hand, and a game marked finished with no
   * result is worse than one that is briefly still in progress.
   */
  private async handOffResult(matchId: number): Promise<void> {
    try {
      await this.store.updateGame(this.game.id, { dotaMatchId: matchId });
    } catch (error) {
      logger.error(
        `Could not write dotaMatchId ${matchId} for game ${this.game.id} — the website ` +
          `has no way to find this match now`,
        error
      );
    }

    void notifyMatchFinished(
      { siteUrl: this.deps.siteUrl, secret: this.deps.webhookSecret },
      { gameId: this.game.id, dotaMatchId: matchId }
    )
      .catch((error) => logger.error(`Match webhook failed for game ${this.game.id}`, error))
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
    // Read both sub-collections here rather than calling `getSlots`, because the
    // membership rows themselves are needed for the render fingerprint below.
    const [members, reservations] = await Promise.all([
      this.store.listMemberships(this.game.id, true),
      this.store.listActiveReservations(this.game.id),
    ]);
    const slots = InhouseStore.computeSlots(members, reservations);

    // `computeSlots` guarantees the two lists are disjoint — a reservation stops
    // counting the moment its owner walks in, matched on Steam ID *and* on the
    // person behind it — and that `committed` is exactly their sum. Both halves
    // paint a ten-segment ring from this (red per player present, amber per held
    // slot), so any change that lets them overlap makes the ring disagree with
    // the number in its own middle.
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
    // write only when the picture a human would see has actually moved.
    //
    // The fingerprint deliberately covers more than the snapshot. The website
    // re-reads `memberships` only when the *game document* changes, and it
    // renders each card's player list from those rows — so a name that resolved
    // late, or a persona the GC corrected, has to touch this document or the
    // visible roster silently goes stale. Fingerprinting the snapshot alone
    // misses exactly those, because the snapshot only carries Steam IDs.
    const fingerprint = JSON.stringify({
      ...snapshot,
      roster: members
        .map((m) => [m.steamId32, m.side, m.displayName ?? '', m.playerName ?? ''].join(''))
        .sort(),
    });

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

  // ─── Host handover (§8a) ────────────────────────────────────────────────────
  //
  // Opening a lobby from the website needs no account, so a game can now arrive
  // with `initiatorDiscordId: ''` and `initiatorSteamId32: null` — nobody at
  // all. Only the worker can fix that: it is the one process that sees who is
  // actually seated, in real time, from the GC.
  //
  // Invariant: while the lobby is open, the host is a player occupying a
  // playing slot — or there is no host, because nobody does. Driven entirely by
  // presence on a PLAYING_SIDES slot: a side swap keeps the host, leaving the
  // slot (or the lobby) doesn't.
  //
  // The same rule applies whenever `initiatorSteamId32` is null, regardless of
  // *why* — an anonymous website open and a Discord-created game whose host
  // never linked Steam are the same case here: there is no Steam identity on
  // file to call a host, so the first person to actually sit down claims it,
  // and their identity (Steam ID, Discord ID if linked, name) simply replaces
  // whatever placeholder was there. Nothing is reassigned FROM a Discord-only
  // placeholder before someone is seated, though — with nobody eligible yet
  // there's no write to make, so the creator's name sticks around until then.

  /**
   * Reassign or vacate the host after any change in who's seated.
   *
   * Only runs while still recruiting — matches the tick's own gate — so a
   * disconnect mid-match doesn't strip a host from a game that already
   * launched.
   */
  private async reconcileHost(): Promise<void> {
    if (this.game.state !== 'open' && this.game.state !== 'ready') return;

    const hostSteamId = this.game.initiatorSteamId32;

    // All memberships, not just present ones: telling "left" apart from "hasn't
    // joined yet" needs both. `leftAt === null` is the presence check — it's
    // always toggled with the `present` flag the store writes, but only
    // `leftAt` is on the public type.
    const allMembers = await this.store.listMemberships(this.game.id, false);
    const playing = allMembers.filter((m) => m.leftAt === null && PLAYING_SIDES.includes(m.side));

    if (hostSteamId !== null) {
      // Still seated — includes a side swap, which is never a vacancy.
      if (playing.some((m) => m.steamId32 === hostSteamId)) return;

      // A Discord-created game names its host before they've necessarily
      // walked into the Dota lobby — the very first GC snapshot can show
      // nobody but the bot. That is "hasn't arrived yet", not "left", and must
      // not trigger a reassignment: only someone who has actually been seen on
      // a playing slot and then stopped counts as a departure.
      const everSeen = allMembers.some((m) => m.steamId32 === hostSteamId);
      if (!everSeen) return;
    }

    // Longest-seated wins: deterministic (a retry lands on the same person),
    // stable (doesn't reshuffle every time someone else leaves), and it's the
    // player most invested in the lobby — the owner's own framing for why this
    // beats a random pick.
    const next = [...playing].sort((a, b) => Date.parse(a.joinedAt) - Date.parse(b.joinedAt))[0];

    if (next) {
      await this.assignHost(next);
    } else if (hostSteamId !== null) {
      // Reassignment was needed and nobody is eligible. Vacate rather than
      // leave a stale host who has already left — their Discord session would
      // otherwise keep Publish/Cancel controls for a lobby they're not even in.
      await this.vacateHost();
    }
  }

  private async assignHost(member: Membership): Promise<void> {
    const name = member.displayName || member.playerName || `Player ${member.steamId32}`;
    const nowIso = new Date().toISOString();

    await this.store.updateGame(this.game.id, {
      initiatorSteamId32: member.steamId32,
      initiatorDiscordId: member.discordId ?? '',
      initiatorName: name,
      updatedAt: nowIso,
    });
    await this.refresh();

    await this.emit({
      type: 'inhouse_host_transferred',
      gameId: this.game.id,
      toSteamId32: member.steamId32,
      toDiscordId: member.discordId,
      timestamp: nowIso,
    });

    this.scheduleHostAnnounce(member.steamId32, name);
  }

  /** No eligible replacement. Clear the initiator rather than leave a stale one. */
  private async vacateHost(): Promise<void> {
    this.clearHostAnnounce();
    await this.store.updateGame(this.game.id, {
      initiatorSteamId32: null,
      initiatorDiscordId: '',
      initiatorName: 'Gość',
      updatedAt: new Date().toISOString(),
    });
    await this.refresh();
  }

  /**
   * Delay the "you are now host" line 5s past the assignment, so it lands after
   * the burst of chatter a join produces, where it'll actually be read.
   *
   * One pending timer per game: a new assignment clears whatever was pending
   * before scheduling its own, so a rapid join/leave/join can't spam the lobby.
   * Firing re-checks against the live `initiatorSteamId32` and drops the
   * message if this person isn't host anymore — cheap in-memory check, kept
   * fresh by every write path in this class calling `refresh()`.
   */
  private scheduleHostAnnounce(steamId32: string, name: string): void {
    this.clearHostAnnounce();
    this.hostAnnounceTimer = setTimeout(() => {
      this.hostAnnounceTimer = null;
      if (this.game.initiatorSteamId32 !== steamId32) return; // superseded — drop it
      void this.dota
        .sendChatMessage(`${name} jest teraz hostem tego lobby. Wpisz !help, aby zobaczyć komendy.`)
        .catch(() => undefined);
    }, 5_000);
  }

  private clearHostAnnounce(): void {
    if (this.hostAnnounceTimer) clearTimeout(this.hostAnnounceTimer);
    this.hostAnnounceTimer = null;
  }

  // ─── Housekeeping ticker ───────────────────────────────────────────────────

  private async tick(): Promise<void> {
    if (this.stopped) return;

    try {
      await this.refresh();
      if (this.game.state !== 'open' && this.game.state !== 'ready') return;

      await this.reconcileLobbyVisibility();
      await this.refreshUnresolvedIdentities();
      await this.expireReservations();
      await this.backfillOpenSlots();
      await this.checkPublishNudge();
      await this.checkIdleExpiry();
    } catch (error) {
      logger.error(`Tick failed for game ${this.game.id}`, error);
    }
  }

  /**
   * Attach a Discord identity to members who didn't have one when they walked in.
   *
   * Identity is resolved on first sight, but plenty of people link *during* the
   * game they are already sitting in — `!link` in lobby chat is the most common
   * path there is. Without this their card entry keeps the Steam persona they
   * picked in 2013 for the rest of the night, which is the opposite of the point
   * of preferring the server nickname.
   *
   * Only unresolved members are looked up, so this costs nothing once everyone
   * present is known, and it runs on the 15s tick rather than on GC updates —
   * the GC re-sends the lobby constantly and this must not become a query per
   * player per event.
   */
  private async refreshUnresolvedIdentities(): Promise<void> {
    const members = await this.store.listMemberships(this.game.id, true);
    const unresolved = members.filter((m) => !m.discordId);
    if (!unresolved.length) return;

    let changed = false;

    for (const member of unresolved) {
      const owner = await this.store.findPlayerBySteamId(member.steamId32);
      if (!owner) continue;

      await this.store.upsertMembership(this.game.id, {
        steamId32: member.steamId32,
        side: member.side,
        slot: member.slot,
        playerName: member.playerName,
        discordId: owner.discordId,
        ...(owner.discordName ? { displayName: owner.discordName } : {}),
      });
      changed = true;
    }

    // Push the newly-resolved names out: the fingerprint covers membership
    // identity, so this is what makes the roster re-render.
    if (changed) await this.publishSlotState();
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
        // A manual !host wins outright, and cancels whatever the automatic
        // handover above had pending — it would otherwise announce a host who
        // was just overridden.
        this.clearHostAnnounce();

        const player = await this.store.findPlayerBySteamId(toSteamId32);
        await this.store.updateGame(this.game.id, {
          initiatorSteamId32: toSteamId32,
          initiatorName: toName,
          // Always written, never spread-conditionally: handing off to an
          // unlinked player must clear the OLD host's discordId too, or they
          // keep Discord-side Publish/Cancel controls for a lobby they no
          // longer run.
          initiatorDiscordId: player?.discordId ?? '',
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
      immortalDraft: settings.immortalDraft,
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

    // The gate exists to stop a stranger who wandered into someone else's lobby
    // from pinging the whole server. It was never meant to apply to the person
    // whose lobby it is — a first-time host who cannot publish their own game
    // has created a lobby that silently refuses to go public, which is the exact
    // outcome the quiet-by-default flow depends on not happening.
    //
    // The website already publishes on the host's behalf at creation, for
    // anyone, so this keeps the two paths honest: whoever opened the lobby can
    // always open it up.
    const isHost =
      (this.game.initiatorSteamId32 !== null && this.game.initiatorSteamId32 === bySteamId32) ||
      (player !== null && player.discordId === this.game.initiatorDiscordId);

    if (gate > 0 && !isHost && !(await this.deps.isAdmin(bySteamId32))) {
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
