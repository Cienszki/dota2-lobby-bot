// src/discord/watcher.ts
// Keeps Discord in step with state the worker owns.
//
// Two subscriptions:
//
//  1. `inhouseGames` — any change re-renders that game's surfaces. This is what
//     makes publishing converge: `!publish` in lobby chat, the host panel
//     button and the website all write the same field, and the card appears
//     from here regardless of which one did it.
//
//  2. `botEvents` — the worker's event stream, for the things that need a
//     message rather than a re-render: a DM when a held slot lapses, the
//     publish nudge, a report landing in the admin channel.
//
// Re-renders are debounced by SurfaceManager, so a burst of slot changes costs
// one edit, not ten.

import type { Firestore } from 'firebase-admin/firestore';
import type { GameService } from './game-service.js';
import type { SurfaceManager } from './surfaces.js';
import type { DiscordModeration } from './moderation.js';
import type { LinkingService } from './linking.js';
import { isTerminal, logger } from '@dota2inhouse/core';
import type { InhouseGame, ModerationRecord } from '@dota2inhouse/core';
import { renderPublishNudge } from './render.js';

export class InhouseWatcher {
  private unsubscribes: Array<() => void> = [];
  /** Games we've already torn down, so a duplicate snapshot doesn't repeat it. */
  private finalized = new Set<string>();
  /** Worker events already handled this process, keyed by document ID. */
  private handledEvents = new Set<string>();
  private pruneTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private db: Firestore,
    private games: GameService,
    private surfaces: SurfaceManager,
    private moderation: DiscordModeration,
    private linking: LinkingService
  ) {}

  start(): void {
    this.watchGames();
    this.watchEvents();
    logger.info('[Discord] Watching Firestore for inhouse changes');
  }

  stop(): void {
    for (const unsubscribe of this.unsubscribes) unsubscribe();
    this.unsubscribes = [];
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    this.pruneTimer = null;
  }

  // ─── Games ─────────────────────────────────────────────────────────────────

  private watchGames(): void {
    // Only games from the last 12 hours: without a bound this re-reads every
    // game ever played on every gateway restart.
    const since = new Date(Date.now() - 12 * 3_600_000).toISOString();

    const unsubscribe = this.db
      .collection('inhouseGames')
      .where('createdAt', '>=', since)
      .onSnapshot(
        (snapshot) => {
          for (const change of snapshot.docChanges()) {
            const game = change.doc.data() as InhouseGame;
            void this.onGameChanged(game).catch((error) => {
              logger.error(`Game change handler failed for ${game.id}`, error);
            });
          }
        },
        (error) => logger.error('[Discord] inhouseGames watch failed', error)
      );

    this.unsubscribes.push(unsubscribe);
  }

  private async onGameChanged(game: InhouseGame): Promise<void> {
    if (isTerminal(game.state)) {
      if (this.finalized.has(game.id)) return;
      this.finalized.add(game.id);

      await this.surfaces.finalize(game.id);
      // Return the Steam account to the pool. Sized for concurrent *open
      // lobbies*, so holding one past the end of a game is expensive (§12).
      await this.games.teardown(game);
      return;
    }

    this.surfaces.scheduleUpdate(game.id);
  }

  // ─── Worker events ─────────────────────────────────────────────────────────

  /**
   * Watch the worker's event stream.
   *
   * Filtered by `createdAt` rather than by `processed`, deliberately: the
   * existing Next.js orchestrator consumes the same collection and flips
   * `processed` on tournament events. Racing it would mean silently dropping
   * inhouse events whenever the orchestrator won.
   *
   * Idempotency comes from `discordHandledAt`, which only this process writes,
   * plus an in-memory seen-set for the common case.
   */
  private watchEvents(): void {
    const since = new Date(Date.now() - 5 * 60_000).toISOString();

    const unsubscribe = this.db
      .collection('botEvents')
      .where('createdAt', '>=', since)
      .onSnapshot(
        (snapshot) => {
          for (const change of snapshot.docChanges()) {
            if (change.type !== 'added') continue;

            const doc = change.doc;
            const data = doc.data();
            const event = (data.event ?? {}) as Record<string, unknown>;
            const type = String(event.type ?? '');

            if (!type.startsWith('inhouse_')) continue;
            if (data.discordHandledAt) continue;
            if (this.handledEvents.has(doc.id)) continue;
            this.handledEvents.add(doc.id);

            void this.onWorkerEvent(type, event)
              .then(() => doc.ref.update({ discordHandledAt: new Date().toISOString() }))
              .catch((error) => logger.error(`Worker event ${type} failed`, error));
          }
        },
        (error) => logger.error('[Discord] botEvents watch failed', error)
      );

    this.unsubscribes.push(unsubscribe);

    // The seen-set only needs to cover the snapshot window; without pruning it
    // grows for the life of the process.
    this.pruneTimer = setInterval(() => this.handledEvents.clear(), 30 * 60_000);
  }

  private async onWorkerEvent(type: string, event: Record<string, unknown>): Promise<void> {
    const gameId = String(event.gameId ?? '');

    switch (type) {
      case 'inhouse_reservation_expired':
        return this.onReservationExpired(gameId, String(event.discordId ?? ''));

      case 'inhouse_waitlist_promoted':
        return this.onWaitlistPromoted(gameId, String(event.discordId ?? ''), String(event.expiresAt ?? ''));

      case 'inhouse_publish_nudge':
        return this.onPublishNudge(gameId);

      case 'inhouse_report_filed':
        return this.moderation.fileReport({
          gameId,
          reporterName: String(event.reporterName ?? 'someone'),
          reporterSteamId32: String(event.reporterSteamId32 ?? ''),
          subjectName: String(event.subjectName ?? 'unknown'),
          subjectSteamId32: (event.subjectSteamId32 as string | null) ?? null,
          reason: String(event.reason ?? 'No reason given'),
        });

      case 'inhouse_link_requested':
        return this.linking.requestLink({
          steamId32: String(event.steamId32 ?? ''),
          playerName: String(event.playerName ?? 'A player'),
          discordQuery: String(event.discordQuery ?? ''),
          gameId,
        });

      case 'inhouse_ban_created':
        return this.onBanCreated(String(event.moderationId ?? ''));

      case 'inhouse_ban_lifted':
        return this.onBanLifted(String(event.moderationId ?? ''));

      case 'inhouse_match_finished':
        return this.onMatchFinished(gameId);

      case 'inhouse_host_transferred':
        // The panel belongs to the new host now, so the old message is stale.
        await this.games.data.updateGame(gameId, {
          'discord.hostPanelChannelId': null,
          'discord.hostPanelMessageId': null,
        });
        this.surfaces.scheduleUpdate(gameId);
        return;

      case 'inhouse_game_expired':
        return this.onGameExpired(gameId, Number(event.idleMinutes ?? 0));

      default:
        // Slot changes, joins, leaves and publishes are all covered by the game
        // document watch — no separate handling needed.
        this.surfaces.scheduleUpdate(gameId);
    }
  }

  /** A held slot lapsed. Tell them plainly; they may still want the game. */
  private async onReservationExpired(gameId: string, discordId: string): Promise<void> {
    if (!discordId) return;

    const game = await this.games.data.getGame(gameId);
    if (!game) return;

    await this.surfaces.dm(discordId, {
      content:
        `Your slot in **${game.initiatorName}'s inhouse** expired — you didn't make it into the lobby in time.\n` +
        (game.published ? `It may still have room: <#${game.discord.cardChannelId ?? ''}>` : ''),
    });
    this.surfaces.scheduleUpdate(gameId);
  }

  private async onWaitlistPromoted(
    gameId: string,
    discordId: string,
    expiresAt: string
  ): Promise<void> {
    if (!discordId) return;

    const game = await this.games.data.getGame(gameId);
    if (!game) return;

    const until = expiresAt ? `<t:${Math.floor(Date.parse(expiresAt) / 1000)}:R>` : 'shortly';
    await this.surfaces.dm(discordId, {
      content:
        `A slot opened up in **${game.initiatorName}'s inhouse** and it's yours until ${until}.\n` +
        `Lobby \`${game.lobbyName}\` · password \`${game.lobbyPassword}\``,
    });
    this.surfaces.scheduleUpdate(gameId);
  }

  /**
   * The auto-publish nudge, delivered to the host's DM.
   *
   * Fires once per game. A bot that keeps asking is nagging, and the design
   * only earns the `Yes` by making the `No` genuinely free (§6).
   */
  private async onPublishNudge(gameId: string): Promise<void> {
    const game = await this.games.data.getGame(gameId);
    if (!game || game.published) return;

    const rendered = renderPublishNudge(game);
    await this.surfaces.dm(game.initiatorDiscordId, {
      embeds: rendered.embeds,
      components: rendered.components,
    });
  }

  private async onBanCreated(moderationId: string): Promise<void> {
    if (!moderationId) return;

    const snap = await this.db.collection('inhouseModeration').doc(moderationId).get();
    if (!snap.exists) return;

    await this.moderation.applyBan(snap.data() as ModerationRecord);
  }

  /**
   * A ban was revoked — give the role back.
   *
   * The admin panel revokes the record and deletes both `inhouseBans` index
   * entries, which is what actually lets the person join again. The Discord role
   * is separate: without this the ban is lifted everywhere except the channels,
   * so an unbanned member still can't see the community they were let back into,
   * and nothing anywhere reports it as broken.
   */
  private async onBanLifted(moderationId: string): Promise<void> {
    if (!moderationId) return;

    const snap = await this.db.collection('inhouseModeration').doc(moderationId).get();
    if (!snap.exists) return;

    await this.moderation.liftBan(snap.data() as ModerationRecord);
  }

  /**
   * Post the recap. These pages are the artefacts members paste into other Dota
   * communities, which makes them the cheapest marketing available (§8).
   */
  /**
   * The match is over and the result is in.
   *
   * `finalize` re-renders the card into its finished state, showing the result
   * and the silly awards. For a game that was never published this *creates*
   * the card for the first time — a finished game is public regardless of
   * whether it was ever opened up, because that is how a visitor can tell the
   * community is playing.
   *
   * No separate recap message: the card carries it. Posting both left the
   * channel with a duplicate of every finished game.
   */
  private async onMatchFinished(gameId: string): Promise<void> {
    await this.surfaces.finalize(gameId);
  }

  private async onGameExpired(gameId: string, idleMinutes: number): Promise<void> {
    const game = await this.games.data.getGame(gameId);
    if (!game) return;

    await this.surfaces.dm(game.initiatorDiscordId, {
      content: `Your inhouse closed after ${idleMinutes} minutes with no activity. \`/inhouse start\` whenever you want another.`,
    });
    await this.surfaces.finalize(gameId);
  }
}
