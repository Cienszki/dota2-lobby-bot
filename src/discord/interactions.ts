// src/discord/interactions.ts
// Routes every button press and slash command.
//
// The one rule that matters here: **never trust a hidden button.** The Join
// button is rendered for everyone who can see the card, so every handler
// re-checks authorization server-side rather than assuming the UI was only
// shown to people who were allowed to press it (§2, §12).

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Interaction,
} from 'discord.js';
import type { GameService } from './game-service.js';
import type { SurfaceManager } from './surfaces.js';
import type { DiscordConfig } from './config.js';
import { ACTIONS, customId, parseCustomId, renderLinkOffer } from './render.js';
import { LINK_CONFIRM, LINK_REJECT, type LinkingService } from './linking.js';
import { LOBBY_CAPACITY, logger } from '@dota2inhouse/core';

/**
 * The name to show for whoever triggered an interaction.
 *
 * `interaction.user.displayName` is the *global* Discord name; the per-server
 * nickname lives on the GuildMember. Members change it whenever they like and
 * expect to be called by it, so prefer it and fall back only outside a guild
 * (a DM has no member).
 */
export function displayNameOf(interaction: {
  member: unknown;
  user: { displayName?: string; username: string };
}): string {
  const member = interaction.member as { displayName?: string; nickname?: string } | null;
  return (
    member?.nickname ||
    member?.displayName ||
    interaction.user.displayName ||
    interaction.user.username
  );
}

/** Ephemeral reply helper — these are all "only you can see this". */
const priv = (content: string): { content: string; flags: MessageFlags.Ephemeral } => ({
  content,
  flags: MessageFlags.Ephemeral,
});

export class InteractionRouter {
  constructor(
    private games: GameService,
    private surfaces: SurfaceManager,
    private config: DiscordConfig,
    private linking: LinkingService
  ) {}

  async handle(interaction: Interaction): Promise<void> {
    try {
      if (interaction.isChatInputCommand()) {
        await this.handleCommand(interaction);
        return;
      }
      if (interaction.isButton()) {
        await this.handleButton(interaction);
      }
    } catch (error) {
      logger.error('Interaction handler failed', error);
      await this.failSafely(interaction);
    }
  }

  /** Make sure the user always gets *something* back, even on an unexpected error. */
  private async failSafely(interaction: Interaction): Promise<void> {
    if (!interaction.isRepliable()) return;
    const payload = priv('Something went wrong. Try again in a moment.');
    try {
      if (interaction.deferred || interaction.replied) {
        await interaction.followUp(payload);
      } else {
        await interaction.reply(payload);
      }
    } catch {
      // The interaction token has expired — nothing more we can do.
    }
  }

  // ─── Slash commands ────────────────────────────────────────────────────────

  private async handleCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (interaction.commandName !== 'inhouse') return;

    switch (interaction.options.getSubcommand()) {
      case 'start':
        return this.startGame(interaction);
      case 'ready':
        return this.setReady(interaction);
      case 'who':
        return this.whoIsAround(interaction);
      case 'games':
        return this.listGames(interaction);
      case 'link':
        return this.linkAccount(interaction);
      case 'unlink':
        return this.unlinkAccount(interaction);
      case 'stats':
        return this.showStats(interaction);
      case 'ping':
        return this.togglePing(interaction);
      default:
        await interaction.reply(priv('Unknown subcommand.'));
    }
  }

  /**
   * The create wizard (§5).
   *
   * One field. Settings come from admin defaults; anything unusual is a chat
   * command later. A first-time host opens a correctly configured lobby with
   * one press, and that property is most of the value of this project.
   */
  private async startGame(interaction: ChatInputCommandInteraction): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const when = interaction.options.getString('when') ?? 'now';
    const scheduledFor = when === 'now' ? null : new Date(Date.now() + parseDelay(when)).toISOString();

    const result = await this.games.createGame({
      discordId: interaction.user.id,
      displayName: displayNameOf(interaction),
      scheduledFor,
      newcomerFriendly: interaction.options.getBoolean('newcomer-friendly') ?? false,
    });

    if (!result.ok) {
      await interaction.editReply({ content: result.reason });
      return;
    }

    // The host panel is a DM, so it survives longer than this interaction token.
    await this.surfaces.update(result.game.id);
    await interaction.editReply({
      content:
        `Lobby opening — check your DMs for the host panel.\n` +
        `Nobody else can see this game yet. Press **Publish** when you want the server in.`,
    });
  }

  /**
   * `/inhouse ready` — the "who's around" panel (§9).
   *
   * It tells a would-be host that starting is worth the effort, which is the
   * fear that stops most of them. Entries expire on their own.
   */
  private async setReady(interaction: ChatInputCommandInteraction): Promise<void> {
    const duration = interaction.options.getString('for') ?? '2h';
    const player = await this.games.data.getPlayer(interaction.user.id);

    await this.games.data.setReady({
      discordId: interaction.user.id,
      discordName: displayNameOf(interaction),
      steamId32: player?.steamId32 ?? null,
      expiresAt: new Date(Date.now() + parseDelay(duration)).toISOString(),
      region: player?.region ?? null,
    });

    const ready = await this.games.data.listReady();
    await interaction.reply(
      priv(`You're marked as around for the next ${duration}. ${ready.length} people are up for a game.`)
    );
  }

  private async whoIsAround(interaction: ChatInputCommandInteraction): Promise<void> {
    const ready = await this.games.data.listReady();

    if (!ready.length) {
      await interaction.reply(
        priv("Nobody has marked themselves as around. `/inhouse ready` to be the first.")
      );
      return;
    }

    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle(`${ready.length} around right now`)
      .setDescription(ready.map((r) => r.discordName).join(' · '));

    // The Start button sits right next to the headcount on purpose — the panel
    // exists to convert "are there enough people?" into a press.
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId('inhouse:wizard:new')
        .setLabel('Start a game →')
        .setStyle(ButtonStyle.Success)
    );

    await interaction.reply({ embeds: [embed], components: [row] });
  }

  /**
   * Public listing of games currently filling.
   *
   * Uses the published-only query. Every read path checks this — one careless
   * endpoint that lists all open lobbies breaks §5 rule 1.
   */
  private async listGames(interaction: ChatInputCommandInteraction): Promise<void> {
    const games = await this.games.data.listPublishedOpenGames();

    if (!games.length) {
      await interaction.reply(priv('No games filling right now. `/inhouse start` to open one.'));
      return;
    }

    const lines = games.map((game) => {
      const open = this.games.slotsOpen(game);
      return `**${game.initiatorName}'s inhouse** — ${open} slot${open === 1 ? '' : 's'} open`;
    });

    await interaction.reply(priv(lines.join('\n')));
  }

  private async linkAccount(interaction: ChatInputCommandInteraction): Promise<void> {
    const player = await this.games.data.getPlayer(interaction.user.id);

    if (player?.steamId32) {
      await interaction.reply(
        priv(`Your Steam account is already linked (\`${player.steamId32}\`).`)
      );
      return;
    }

    await interaction.reply({
      ...priv(
        `Sign in at ${this.games.site}/link to connect your Steam account — ` +
          `or type \`!link\` in any inhouse lobby to get a one-time code.`
      ),
    });
  }

  /**
   * Correct a mistaken link from Discord.
   *
   * The lobby command `!unlink` does the same thing; this exists because people
   * often notice the mistake later, when they are nowhere near a lobby.
   */
  private async unlinkAccount(interaction: ChatInputCommandInteraction): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const player = await this.games.data.getPlayer(interaction.user.id);
    const linked = player?.steamIds ?? [];

    if (!linked.length) {
      await interaction.editReply({ content: "You don't have a Steam account linked." });
      return;
    }

    // With several accounts, `/inhouse unlink` can't tell which one they mean.
    // `!unlink` typed in a lobby can, so point them there rather than guessing
    // and detaching the wrong one.
    if (linked.length > 1) {
      await interaction.editReply({
        content:
          `You have ${linked.length} Steam accounts linked (\`${linked.join('`, `')}\`).\n` +
          `Type \`!unlink\` in a lobby while playing on the one you want to remove — ` +
          `that way there's no doubt which it is.`,
      });
      return;
    }

    const result = await this.games.data.unlinkSteamAccount(interaction.user.id);
    await interaction.editReply({
      content: result.ok
        ? `Unlinked \`${result.removed[0]}\`. Use \`/inhouse link\`, or type \`!link <your discord name>\` in a lobby, to connect the right one.`
        : "You don't have a Steam account linked.",
    });
  }

  private async showStats(interaction: ChatInputCommandInteraction): Promise<void> {
    const player = await this.games.data.getPlayer(interaction.user.id);

    if (!player) {
      await interaction.reply(priv("You haven't played an inhouse yet. `/inhouse games` to find one."));
      return;
    }

    // Attendance only, never performance. Anything you rank, people optimise.
    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle(displayNameOf(interaction))
      .addFields(
        { name: 'Games played', value: String(player.gamesPlayed), inline: true },
        { name: 'Nights played', value: String(player.nightsPlayed), inline: true },
        { name: 'Different teammates', value: String(player.distinctTeammates), inline: true },
        { name: 'Games opened to the server', value: String(player.gamesPublished), inline: true },
        { name: 'Heroes played', value: String(player.heroesPlayed), inline: true }
      );

    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  }

  private async togglePing(interaction: ChatInputCommandInteraction): Promise<void> {
    const label = interaction.options.getString('role');
    const available = Object.keys(this.config.pingRoles);

    if (!available.length) {
      await interaction.reply(priv('No ping roles are configured yet.'));
      return;
    }
    if (!label || !this.config.pingRoles[label]) {
      await interaction.reply(priv(`Available ping roles: ${available.join(', ')}`));
      return;
    }

    const player = await this.games.data.getPlayer(interaction.user.id);
    const current = new Set(player?.pingOptIn ?? []);
    const roleId = this.config.pingRoles[label];
    const optingIn = !current.has(label);

    if (optingIn) current.add(label);
    else current.delete(label);

    await this.games.data.upsertPlayer(interaction.user.id, { pingOptIn: [...current] });

    // Keep the Discord role in step, since that is what the ping actually uses.
    try {
      const member = await interaction.guild?.members.fetch(interaction.user.id);
      if (member) {
        if (optingIn) await member.roles.add(roleId, 'Inhouse ping opt-in');
        else await member.roles.remove(roleId, 'Inhouse ping opt-out');
      }
    } catch (error) {
      logger.warn(`Could not update ping role for ${interaction.user.id}: ${String(error)}`);
    }

    await interaction.reply(priv(optingIn ? `You'll be pinged for ${label} games.` : `Opted out of ${label} pings.`));
  }

  // ─── Buttons ───────────────────────────────────────────────────────────────

  private async handleButton(interaction: ButtonInteraction): Promise<void> {
    // The pinned hub button and the ready-panel button both open the wizard.
    if (interaction.customId === 'inhouse:wizard:new') {
      await this.startGameFromButton(interaction);
      return;
    }

    const parsed = parseCustomId(interaction.customId);
    if (!parsed) return;

    // The link buttons reuse the third segment for a Steam ID rather than a
    // game ID — they are answered in a DM, where there is no game context.
    if (parsed.action === LINK_CONFIRM) {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const message = await this.linking.confirmLink(
        interaction.user.id,
        displayNameOf(interaction),
        parsed.gameId
      );
      await interaction.editReply({ content: message });
      return;
    }
    if (parsed.action === LINK_REJECT) {
      await interaction.reply(priv('No problem — nothing was linked.'));
      return;
    }

    switch (parsed.action) {
      case ACTIONS.join:
        return this.join(interaction, parsed.gameId);
      case ACTIONS.leave:
        return this.leaveGame(interaction, parsed.gameId);
      case ACTIONS.publish:
      case ACTIONS.nudgeYes:
        return this.publish(interaction, parsed.gameId);
      case ACTIONS.nudgeNo:
        return this.declineNudge(interaction);
      case ACTIONS.password:
        return this.showLobbyDetails(interaction, parsed.gameId);
      case ACTIONS.cancel:
        return this.cancel(interaction, parsed.gameId);
      case ACTIONS.start:
        return this.start(interaction, parsed.gameId);
      case ACTIONS.share:
        return this.share(interaction, parsed.gameId);
      case ACTIONS.runItBack:
        return this.runItBack(interaction, parsed.gameId);
      default:
        return;
    }
  }

  private async startGameFromButton(interaction: ButtonInteraction): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const result = await this.games.createGame({
      discordId: interaction.user.id,
      displayName: displayNameOf(interaction),
    });

    if (!result.ok) {
      await interaction.editReply({ content: result.reason });
      return;
    }

    await this.surfaces.update(result.game.id);
    await interaction.editReply({
      content: 'Lobby opening — check your DMs for the host panel.',
    });
  }

  private async join(interaction: ButtonInteraction, gameId: string): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const outcome = await this.games.join({
      gameId,
      discordId: interaction.user.id,
      displayName: displayNameOf(interaction),
    });

    switch (outcome.kind) {
      case 'reserved': {
        const until = `<t:${Math.floor(Date.parse(outcome.expiresAt) / 1000)}:R>`;
        await interaction.editReply({
          content:
            `Slot held until ${until} — a Steam invite is on its way.\n` +
            `Lobby \`${outcome.game.lobbyName}\` · password \`${outcome.game.lobbyPassword}\``,
        });
        break;
      }

      case 'waitlisted':
        await interaction.editReply({
          content: `Lobby is full — you're #${outcome.position} on the waitlist. I'll hold a slot for you the moment one frees up.`,
        });
        break;

      case 'needs_link': {
        // Asked at the moment of maximum motivation: they want a slot right now
        // (§3). The reservation is the carrot, not "automatic invites".
        const rendered = renderLinkOffer(outcome.game, this.games.site);
        await interaction.editReply({
          embeds: rendered.embeds,
          components: rendered.components,
        });
        break;
      }

      case 'already_in':
        await interaction.editReply({ content: "You're already in this lobby." });
        break;

      case 'banned':
        // Terse and non-committal. The detail lives in the DM the ban sent.
        await interaction.editReply({ content: 'You cannot join inhouses right now.' });
        break;

      case 'unavailable':
        await interaction.editReply({ content: outcome.reason });
        break;
    }

    this.surfaces.scheduleUpdate(gameId);
  }

  private async leaveGame(interaction: ButtonInteraction, gameId: string): Promise<void> {
    const { released } = await this.games.leave(gameId, interaction.user.id);
    await interaction.reply(
      priv(released ? 'Slot released — thanks for freeing it up.' : "You didn't have a slot held.")
    );
    this.surfaces.scheduleUpdate(gameId);
  }

  private async publish(interaction: ButtonInteraction, gameId: string): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const result = await this.games.publish(gameId, interaction.user.id);
    await interaction.editReply({
      content: result.ok ? 'Published — the server can see it now.' : result.message,
    });

    if (result.ok) await this.surfaces.update(gameId);
  }

  private async declineNudge(interaction: ButtonInteraction): Promise<void> {
    // The `No` is what makes the `Yes` safe to offer — so it gets a real,
    // unbegrudging answer rather than a nag (§6).
    await interaction.reply(priv("Keeping it quiet. You can !publish any time."));
  }

  /**
   * Hand out the lobby name and password.
   *
   * Available to anyone who can see a published card — the password is a
   * convenience against drive-by joins, not a security boundary. Bans are
   * enforced in the lobby regardless (§2).
   */
  private async showLobbyDetails(interaction: ButtonInteraction, gameId: string): Promise<void> {
    const ban = await this.games.data.checkBan({ discordId: interaction.user.id });
    if (ban.banned) {
      await interaction.reply(priv('You cannot join inhouses right now.'));
      return;
    }

    const game = await this.games.data.getGame(gameId);
    if (!game || !game.published) {
      await interaction.reply(priv('That game is not available.'));
      return;
    }

    await interaction.reply(
      priv(
        `Lobby \`${game.lobbyName ?? 'starting…'}\` · password \`${game.lobbyPassword ?? '—'}\`\n` +
          `Search custom lobbies in Dota 2, or link your Steam for automatic invites.`
      )
    );
  }

  private async cancel(interaction: ButtonInteraction, gameId: string): Promise<void> {
    const result = await this.games.cancel(gameId, interaction.user.id);
    await interaction.reply(priv(result.message));
    if (result.ok) await this.surfaces.finalize(gameId);
  }

  private async start(interaction: ButtonInteraction, gameId: string): Promise<void> {
    const game = await this.games.data.getGame(gameId);
    if (!game) {
      await interaction.reply(priv('That game no longer exists.'));
      return;
    }

    const isAdmin = await this.games.data.isAdmin({ discordId: interaction.user.id });
    if (game.initiatorDiscordId !== interaction.user.id && !isAdmin) {
      await interaction.reply(priv('Only the host can start from here — anyone in the lobby can type `!start`.'));
      return;
    }

    const slots = await this.games.data.getSlots(gameId);
    if (slots.inLobby.length < LOBBY_CAPACITY) {
      await interaction.reply(
        priv(`Only ${slots.inLobby.length}/${LOBBY_CAPACITY} are actually in the lobby.`)
      );
      return;
    }

    if (!game.botAccountId) {
      await interaction.reply(priv('This game has no lobby attached.'));
      return;
    }

    await this.games.dispatch(game.botAccountId, { type: 'start_game', gameId });
    await interaction.reply(priv('Starting — there is a countdown in lobby chat, `!cancel` aborts it.'));
  }

  /**
   * `Share` DMs the lobby details to people the host picks.
   *
   * Distribution, not an allowlist: nothing stops anyone else joining once they
   * have the details, and nothing records who was skipped (§5).
   */
  private async share(interaction: ButtonInteraction, gameId: string): Promise<void> {
    const game = await this.games.data.getGame(gameId);
    if (!game) {
      await interaction.reply(priv('That game no longer exists.'));
      return;
    }

    await interaction.reply(
      priv(
        `Send this to anyone you want in:\n\n` +
          `**${game.initiatorName}'s inhouse** — lobby \`${game.lobbyName}\`, password \`${game.lobbyPassword}\`\n` +
          (game.published
            ? `Also visible in <#${this.config.lobbiesChannelId}>.`
            : `This game is not published, so nobody else can see it yet.`)
      )
    );
  }

  private async runItBack(interaction: ButtonInteraction, gameId: string): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const result = await this.games.runItBack(gameId, interaction.user.id, displayNameOf(interaction));

    if (!result.ok) {
      await interaction.editReply({ content: result.reason });
      return;
    }

    await this.surfaces.update(result.game.id);
    await interaction.editReply({
      content: `New lobby opening, ${result.invited} players from that game invited. Check your DMs.`,
    });
  }
}

/** `30m` / `1h` / `4h` → milliseconds. */
function parseDelay(value: string): number {
  const match = /^(\d+)([mh])$/.exec(value);
  if (!match) return 0;
  const amount = Number(match[1]);
  return match[2] === 'h' ? amount * 3_600_000 : amount * 60_000;
}

/** Exported for the hub-button bootstrap in gateway.ts. */
export const HUB_BUTTON_ID = 'inhouse:wizard:new';
export { customId };
