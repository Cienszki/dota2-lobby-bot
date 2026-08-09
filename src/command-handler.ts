// bot-worker/src/command-handler.ts
// Processes commands from the Firestore queue and executes them on the Dota 2 client.
//
// Two command families share this queue:
//   - tournament commands (create_lobby, invite_players, set_teams, …) — the
//     original flow, with fixed teams and auto-kick of uninvited players
//   - inhouse commands (create_inhouse_lobby, publish_game, …) — the open 5v5
//     flow, where the lobby is the front door and anyone with the password may
//     walk in
//
// The distinction is carried by `settings.mode`. Everything tournament-related
// behaves exactly as it did before inhouses existed.

import type { Firestore } from 'firebase-admin/firestore';
import type { DotaClient } from './dota-client.js';
import type { EventBridge } from './event-emitter.js';
import {
  InhouseStore,
  LOBBY_VISIBILITY,
  lobbyVisibilityFor,
  logger,
  resolveSettings,
} from '@dota2inhouse/core';
import { InhouseSession } from './inhouse/session.js';
import { notifyMatchFinished } from './inhouse/match-webhook.js';

interface BotCommand {
  type: string;
  sessionId?: string;
  [key: string]: unknown;
}

interface CommandDocument {
  id: string;
  botAccountId: string;
  command: BotCommand;
  status: string;
  createdAt: string;
}

/**
 * Watches the Firestore command queue for a specific bot account
 * and executes commands on the Dota 2 client.
 */
export class CommandHandler {
  private isProcessing = false;
  private pollInterval: ReturnType<typeof setInterval> | null = null;
  private store: InhouseStore;
  /** The inhouse game this worker is currently hosting, if any. */
  private session: InhouseSession | null = null;

  /** Commands older than this (ms) are skipped and marked as expired */
  private static readonly MAX_COMMAND_AGE_MS = 5 * 60 * 1000; // 5 minutes
  /** Warn if queue has more than this many pending commands */
  private static readonly QUEUE_SIZE_WARNING = 20;

  constructor(
    private db: Firestore,
    private botAccountId: string,
    private dotaClient: DotaClient,
    private pollIntervalMs: number = 2000,
    private eventBridge?: EventBridge,
    private siteUrl: string = process.env.SITE_URL || 'https://dota2inhouse.pl',
    /**
     * Shared secret for the website's match-finished webhook. Null leaves the
     * website's cron sweep as the only ingestion trigger, which is slower but
     * still correct.
     */
    private webhookSecret: string | null = process.env.INHOUSE_BOT_WEBHOOK_SECRET || null
  ) {
    this.store = new InhouseStore(db);
  }

  /**
   * Start polling for commands
   */
  start(): void {
    logger.info(`CommandHandler: Starting command polling (${this.pollIntervalMs}ms interval)`);
    this.pollInterval = setInterval(() => this.pollAndProcess(), this.pollIntervalMs);
    // Process immediately on start
    this.pollAndProcess();
  }

  /**
   * Stop polling
   */
  stop(): void {
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
    this.session?.stop();
    this.session = null;
    logger.info('CommandHandler: Stopped');
  }

  /**
   * Poll for pending commands and process them sequentially
   */
  private async pollAndProcess(): Promise<void> {
    if (this.isProcessing) return;
    this.isProcessing = true;

    try {
      const snapshot = await this.db
        .collection('botCommands')
        .doc(this.botAccountId)
        .collection('queue')
        .where('status', '==', 'pending')
        .orderBy('createdAt', 'asc')
        .limit(CommandHandler.QUEUE_SIZE_WARNING + 1)
        .get();

      if (snapshot.size > CommandHandler.QUEUE_SIZE_WARNING) {
        logger.warn(
          `Command queue flood detected: ${snapshot.size}+ pending commands for bot ${this.botAccountId}. ` +
          `Possible abuse or stuck processing.`
        );
      }

      // Only process up to 5 commands per poll cycle
      const docsToProcess = snapshot.docs.slice(0, 5);

      for (const doc of docsToProcess) {
        const cmdDoc: CommandDocument = {
          id: doc.id,
          ...(doc.data() as Omit<CommandDocument, 'id'>),
        };

        // Skip commands that are too old (rate limiting / flood protection)
        const commandAge = Date.now() - new Date(cmdDoc.createdAt).getTime();
        if (commandAge > CommandHandler.MAX_COMMAND_AGE_MS) {
          await doc.ref.update({
            status: 'failed',
            processedAt: new Date().toISOString(),
            error: `Command expired (age: ${Math.round(commandAge / 1000)}s, max: ${CommandHandler.MAX_COMMAND_AGE_MS / 1000}s)`,
          });
          logger.warn(`Skipped expired command ${cmdDoc.command.type}`, {
            id: doc.id,
            ageSeconds: Math.round(commandAge / 1000),
          });
          continue;
        }

        // Mark as processing
        await doc.ref.update({ status: 'processing' });

        try {
          const result = await this.executeCommand(cmdDoc.command);
          await doc.ref.update({
            status: 'completed',
            processedAt: new Date().toISOString(),
            result: result || {},
          });
          logger.info(`Command ${cmdDoc.command.type} completed`, { id: doc.id });
        } catch (error) {
          const errorMsg = error instanceof Error ? error.message : String(error);
          await doc.ref.update({
            status: 'failed',
            processedAt: new Date().toISOString(),
            error: errorMsg,
          });
          logger.error(`Command ${cmdDoc.command.type} failed: ${errorMsg}`);
        }
      }
    } catch (error) {
      logger.error('Command polling error', error);
    } finally {
      this.isProcessing = false;
    }
  }

  /**
   * Execute a single command on the Dota 2 client
   */
  private async executeCommand(
    command: BotCommand
  ): Promise<Record<string, unknown> | null> {
    switch (command.type) {
      // ─── Inhouse (§5, §6) ────────────────────────────────────────────────

      case 'create_inhouse_lobby':
        return this.createInhouseLobby(command);

      case 'end_inhouse_session': {
        const gameId = command.gameId as string | undefined;
        if (this.session && (!gameId || this.session.gameId === gameId)) {
          this.session.stop();
          this.eventBridge?.setInhouseSession(null);
          this.session = null;
        }
        await this.dotaClient.leaveLobby();
        return { ended: true };
      }

      case 'ingest_match_result': {
        // Admin re-ingest of a match whose result never landed. The worker no
        // longer resolves results itself (§4) — ingestion belongs to the
        // website, so this records the match ID and re-pokes the webhook.
        //
        // Deliberately not awaited: the website may sit on a 202 while OpenDota
        // catches up, and the command queue must not block on that.
        const gameId = command.gameId as string;
        const matchId = Number(command.dotaMatchId);
        if (!gameId || !Number.isFinite(matchId) || matchId <= 0) {
          throw new Error('ingest_match_result requires gameId and a numeric dotaMatchId');
        }

        const game = await this.store.getGame(gameId);
        if (!game) throw new Error(`Unknown inhouse game ${gameId}`);

        await this.store.updateGame(gameId, { dotaMatchId: matchId });

        void notifyMatchFinished(
          { siteUrl: this.siteUrl, secret: this.webhookSecret },
          { gameId, dotaMatchId: matchId }
        ).catch((error) => {
          logger.error(`Match webhook failed for game ${gameId}`, error);
        });

        return { handedOffToWebsite: true, dotaMatchId: matchId };
      }

      // ─── Tournament (unchanged behaviour) ────────────────────────────────

      case 'create_lobby': {
        const settings = (command.settings as Record<string, unknown>) ?? {};
        const resolved = resolveSettings({ mode: 'tournament' }, settings);

        await this.dotaClient.createLobby({
          name: command.lobbyName as string,
          password: command.lobbyPassword as string,
          gameMode: resolved.gameMode,
          serverRegion: resolved.serverRegion,
          // Public, never unlisted — the community should be able to find and
          // spectate a tournament match in Dota's lobby browser. This doesn't
          // affect who can actually play: the roster is still locked down by
          // the auto-kick guard (setSessionTeams) below, which rejects anyone
          // not on the invited list regardless of lobby visibility.
          visibility: LOBBY_VISIBILITY.public,
          dotaTvDelay: resolved.dotaTvDelay,
          // Session-level seriesType (from match format) overrides global config
          seriesType: (command.seriesTypeOverride as number) ?? (settings.seriesType as number) ?? 0,
          radiantSeriesWins: command.radiantSeriesWins as number | undefined,
          direSeriesWins: command.direSeriesWins as number | undefined,
          leagueId: resolved.leagueId || undefined,
          cheatsEnabled: resolved.cheatsEnabled,
          fillWithBots: resolved.fillWithBots,
          allowSpectators: resolved.allowSpectators,
          pauseSetting: resolved.pauseSetting,
          selectionPriorityRules: settings.selectionPriorityRules as number | undefined,
        });

        await this.emitEvent({
          type: 'lobby_created',
          sessionId: command.sessionId as string,
          dotaLobbyId: this.dotaClient.lobbyId ?? 'pending',
          timestamp: new Date().toISOString(),
        });

        return { lobbyCreated: true };
      }

      case 'invite_players': {
        // Optional team assignments: if provided, configure auto-kick + slot validation
        // before sending any invites so the guard is active from the moment players join.
        const teamA = command.teamA as string[] | undefined;
        const teamB = command.teamB as string[] | undefined;
        const whitelist = command.whitelist as string[] | undefined;
        if (teamA && teamB) {
          this.dotaClient.setSessionTeams(teamA, teamB, whitelist ?? []);
        }
        // Support both flat steamIds array and derived from teamA+teamB
        const steamIds: string[] = teamA && teamB
          ? [...teamA, ...teamB]
          : (command.steamIds as string[]);
        await this.dotaClient.invitePlayers(steamIds);

        // Configure EventBridge for this session
        if (this.eventBridge) {
          // Wire custom bot commands
          const customCommands = command.customCommands as Array<{ trigger: string; response: string }> | undefined;
          this.eventBridge.setCustomCommands(customCommands ?? []);

          // Wire late arrival timer
          const latePolicy = command.latePolicy as Record<string, unknown> | undefined;
          const scheduledMatchTime = command.scheduledMatchTime as string | undefined;
          if (latePolicy?.enabled && scheduledMatchTime && teamA && teamB) {
            const radiantTeamName = (command.radiantTeamName as string | undefined) ?? 'Radiant';
            const direTeamName = (command.direTeamName as string | undefined) ?? 'Dire';
            this.eventBridge.startLateTimer({
              scheduledMatchTime: new Date(scheduledMatchTime),
              radiantSteamIds: teamA,
              direSteamIds: teamB,
              radiantTeamName,
              direTeamName,
              game1ForfeitMinutes: (latePolicy.game1ForfeitMinutes as number) ?? 15,
              seriesForfeitMinutes: (latePolicy.seriesForfeitMinutes as number) ?? 30,
              waitExtensionMinutes: (latePolicy.waitExtensionMinutes as number) ?? 10,
              waitCommands: (latePolicy.waitCommands as string[]) ?? ['!wait'],
              forfeitCommands: (latePolicy.forfeitCommands as string[]) ?? ['!forfeit'],
              votingWindowSeconds: (latePolicy.votingWindowSeconds as number) ?? 60,
              requiredVotesForForfeit: (latePolicy.requiredVotesForForfeit as number) ?? 3,
              lateGame1AnnouncementTemplate: (latePolicy.lateGame1AnnouncementTemplate as string) ?? (latePolicy.lateAnnouncementTemplate as string) ?? '{late_team} is late (game 1). {present_team}, vote: {wait_cmd} to wait or {forfeit_cmd} to forfeit. {window}s window.',
              lateSeriesAnnouncementTemplate: (latePolicy.lateSeriesAnnouncementTemplate as string) ?? (latePolicy.lateAnnouncementTemplate as string) ?? '{late_team} is late (series). {present_team}, vote: {wait_cmd} to wait or {forfeit_cmd} to forfeit. {window}s window.',
              waitResultTemplate: (latePolicy.waitResultTemplate as string) ?? 'Vote: wait. Extra {extra} minutes for {loser_team}.',
              forfeitGame1Template: (latePolicy.forfeitGame1Template as string) ?? 'Game 1 forfeit: {winner_team} wins!',
              forfeitSeriesTemplate: (latePolicy.forfeitSeriesTemplate as string) ?? 'Series forfeit: {winner_team} wins!',
              noVoteResultTemplate: (latePolicy.noVoteResultTemplate as string) ?? 'Not enough votes ({votes}/{required}). Waiting for admin.',
            });
          }
        }

        return { invited: steamIds.length };
      }

      case 'set_teams': {
        // Standalone command to configure team assignments without re-inviting.
        // Useful when teams are known before the lobby is created.
        const teamA = command.teamA as string[];
        const teamB = command.teamB as string[];
        const whitelist = command.whitelist as string[] | undefined;
        this.dotaClient.setSessionTeams(teamA, teamB, whitelist ?? []);
        return { teamsSet: true, teamACount: teamA.length, teamBCount: teamB.length };
      }

      // ─── Shared ──────────────────────────────────────────────────────────

      case 'send_chat': {
        await this.dotaClient.sendChatMessage(command.message as string);
        return { messageSent: true };
      }

      case 'invite_player': {
        // Used by the inhouse Join flow: a linked player pressed Join and gets
        // an automatic Steam invite alongside their reservation (§3).
        await this.dotaClient.invitePlayer(command.steamId32 as string);
        return { invited: command.steamId32 };
      }

      case 'kick_player': {
        await this.dotaClient.kickPlayer(command.steamId32 as string);
        return { kicked: command.steamId32 };
      }

      case 'start_game': {
        await this.dotaClient.startGame();
        return { gameStarting: true };
      }

      case 'leave_lobby': {
        await this.dotaClient.leaveLobby();
        return { left: true };
      }

      case 'shutdown': {
        logger.info('Shutdown command received');
        await this.dotaClient.disconnect();
        process.exit(0);
      }

      default:
        logger.warn(`Unknown command type: ${command.type}`);
        return null;
    }
  }

  /**
   * Open the Dota lobby for an inhouse game and attach a session to it.
   *
   * The lobby is created up front, at game creation, not when ten people are
   * ready (§5) — which is why the Steam account is leased from creation to match
   * end, and why the pool must be sized for concurrent *open lobbies* rather
   * than concurrent matches (§12).
   */
  private async createInhouseLobby(command: BotCommand): Promise<Record<string, unknown>> {
    const gameId = command.gameId as string;
    if (!gameId) throw new Error('create_inhouse_lobby requires gameId');

    const game = await this.store.getGame(gameId);
    if (!game) throw new Error(`Unknown inhouse game ${gameId}`);

    const settings = game.settings;

    // Every inhouse runs as a league game — that single decision is what makes
    // match pages, the attendance ledger and post-game stats possible without
    // any manual bookkeeping (§1). Without it the game still runs, but nothing
    // downstream of the match will work.
    if (!settings.leagueId) {
      logger.warn(
        `Inhouse game ${gameId} has no leagueId configured. The match will NOT be ` +
        `publicly retrievable, so attendance, match pages and awards will be empty.`
      );
    }

    // Immortal Draft and coin-flip selection priority are independent fields in
    // the protobuf, but the client only offers the checkbox for some modes and
    // the GC may reshape or reject a combination it dislikes. Nothing here can
    // detect that, so log the pairing: `is_player_draft` on the resulting match
    // is the ground truth for whether it actually took.
    if (settings.immortalDraft) {
      logger.info(
        `Inhouse game ${gameId} requests Immortal Draft (do_player_draft) with ` +
        `gameMode=${settings.gameMode}, selectionPriorityRules=${settings.selectionPriorityRules}. ` +
        `Confirm it applied by checking is_player_draft on match.`
      );
    }

    // The website assigns the lobby name and password before it enqueues this
    // command, and shows them on the live board and in the join dialog. Whatever
    // it chose wins.
    //
    // Getting this wrong is not a cosmetic bug: most players join by typing the
    // name into Dota's in-game lobby browser, so a worker that generates its own
    // name sends every one of them looking for a lobby that does not exist. Only
    // generate when both the payload and the document are empty — which is the
    // Discord path, and older queued commands that used the flat shape.
    const lobby = (command.lobby as Record<string, unknown> | undefined) ?? {};

    const lobbyName =
      (lobby.name as string | null | undefined) ||
      (command.lobbyName as string | null | undefined) || // legacy flat shape
      game.lobbyName ||
      `inhouse-${game.gameNumber}`;

    const lobbyPassword =
      (lobby.password as string | null | undefined) ||
      (command.lobbyPassword as string | null | undefined) || // legacy flat shape
      game.lobbyPassword ||
      String(Math.floor(1000 + Math.random() * 9000));

    await this.store.transitionState(gameId, 'lobby_creating', { botAccountId: this.botAccountId });

    await this.dotaClient.createLobby({
      name: lobbyName,
      password: lobbyPassword,
      gameMode: settings.gameMode,
      serverRegion: settings.serverRegion,
      // Unlisted until published, so only people the host tells can find it.
      visibility: lobbyVisibilityFor(game.published),
      dotaTvDelay: settings.dotaTvDelay,
      seriesType: 0,
      leagueId: settings.leagueId || undefined,
      cheatsEnabled: settings.cheatsEnabled,
      fillWithBots: settings.fillWithBots,
      allowSpectators: settings.allowSpectators,
      pauseSetting: settings.pauseSetting,
      selectionPriorityRules: settings.selectionPriorityRules,
      immortalDraft: settings.immortalDraft,
    });

    // No `setSessionTeams` call here, and that is the point: an inhouse lobby
    // has no allowlist, so the tournament auto-kick guard stays disabled and
    // anyone with the password can walk in. Bans are enforced separately, by
    // BanGuard, on a per-player basis.

    // Write back only what the website doesn't already have. Re-writing the
    // values it assigned is a no-op at best and a race at worst; writing a name
    // we generated ourselves is what lets the site display the real one.
    await this.store.updateGame(gameId, {
      dotaLobbyId: this.dotaClient.lobbyId,
      botAccountId: this.botAccountId,
      ...(game.lobbyName === lobbyName ? {} : { lobbyName }),
      ...(game.lobbyPassword === lobbyPassword ? {} : { lobbyPassword }),
    });
    await this.store.transitionState(gameId, 'open');

    const refreshed = await this.store.getGame(gameId);
    if (!refreshed) throw new Error(`Game ${gameId} vanished during creation`);

    this.session?.stop();
    this.session = new InhouseSession(refreshed, {
      store: this.store,
      dotaClient: this.dotaClient,
      emit: (event) => this.emitEvent(event),
      siteUrl: this.siteUrl,
      webhookSecret: this.webhookSecret,
      isAdmin: (steamId32) => this.store.isAdmin({ steamId32 }),
    });
    this.session.start();
    this.eventBridge?.setInhouseSession(this.session);

    await this.emitEvent({
      type: 'inhouse_lobby_created',
      gameId,
      dotaLobbyId: this.dotaClient.lobbyId,
      lobbyName,
      lobbyPassword,
      botAccountId: this.botAccountId,
      timestamp: new Date().toISOString(),
    });

    return { gameId, lobbyName, lobbyPassword, dotaLobbyId: this.dotaClient.lobbyId };
  }

  /**
   * Write an event document to Firestore for the orchestrator
   */
  private async emitEvent(event: Record<string, unknown>): Promise<void> {
    await this.db.collection('botEvents').add({
      botAccountId: this.botAccountId,
      event,
      processed: false,
      createdAt: new Date().toISOString(),
    });
  }
}
