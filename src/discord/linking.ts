// src/discord/linking.ts
// The `!link <discord name>` flow (§3).
//
// Most people who play never touch Discord or the website — they hear about a
// game, open Dota, and find the lobby in the in-game browser. Asking them to
// visit a URL and type a code is a real drop-off, so the cheapest path has to
// be one they can take without leaving the lobby.
//
// The safety property that makes this work is that it is a **claim, not an
// assignment**. Typing someone's name only *asks* them; nothing is written
// until they press Confirm in their own DMs. Without that, `!link <victim>`
// would let anyone attach their Steam account to somebody else's profile and
// inherit their entire history.

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  type Client,
  type GuildMember,
} from 'discord.js';
import { InhouseStore, backfillOnLink, logger } from '@dota2inhouse/core';
import type { DiscordConfig } from './config.js';
import type { SurfaceManager } from './surfaces.js';

/** `inhouse:linkok:<steamId32>` — the gameId slot carries the Steam ID here. */
export const LINK_CONFIRM = 'linkok';
export const LINK_REJECT = 'linkno';

export class LinkingService {
  constructor(
    private client: Client,
    private store: InhouseStore,
    private config: DiscordConfig,
    private surfaces: SurfaceManager
  ) {}

  /**
   * Someone typed `!link <name>` in a lobby. Find that Discord member and ask
   * them to confirm.
   */
  async requestLink(input: {
    steamId32: string;
    playerName: string;
    discordQuery: string;
    gameId: string;
  }): Promise<void> {
    const member = await this.resolveMember(input.discordQuery);

    if (!member) {
      logger.info(`Link request: no Discord member matching "${input.discordQuery}"`);
      await this.tellLobby(
        input.gameId,
        `Could not find "${input.discordQuery}" on Discord — check the spelling, or use the website.`
      );
      return;
    }

    // Adding a second or third Steam account is normal and expected — plenty
    // of people play on more than one. What must never happen silently is
    // attaching an account somebody *else* already plays on.
    const owner = await this.store.findPlayerBySteamId(input.steamId32);
    if (owner && owner.discordId !== member.id) {
      await this.tellLobby(
        input.gameId,
        `That Steam account already belongs to someone else here. They can !unlink it first.`
      );
      return;
    }
    if (owner) {
      await this.tellLobby(input.gameId, `${member.displayName} already has this account linked.`);
      return;
    }

    const existing = await this.store.getPlayer(member.id);
    const additional = (existing?.steamIds?.length ?? 0) > 0;

    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle('Link your Steam account?')
      .setDescription(
        `**${input.playerName}** is in an inhouse lobby and asked to link that Steam account to your Discord.\n\n` +
          (additional
            ? `This would be an **additional** account alongside the one you already have. ` +
              `Games from all your accounts are counted together.`
            : `Confirm only if that is you. Once linked, your games are counted automatically ` +
              `and we'll hold a slot for you when you press Join.`)
      )
      .addFields({ name: 'Steam account', value: `\`${input.playerName}\` (${input.steamId32})` });

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`inhouse:${LINK_CONFIRM}:${input.steamId32}`)
        .setLabel("Yes, that's me")
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`inhouse:${LINK_REJECT}:${input.steamId32}`)
        .setLabel('No')
        .setStyle(ButtonStyle.Secondary)
    );

    const delivered = await this.surfaces.dm(member.id, { embeds: [embed], components: [row] });

    await this.tellLobby(
      input.gameId,
      delivered
        ? `${input.playerName}: sent a confirmation to ${member.displayName} on Discord.`
        : `${member.displayName} has DMs closed — link on the website instead.`
    );
  }

  /**
   * The named user pressed Confirm. This is the only place the link is written.
   */
  async confirmLink(discordId: string, discordName: string, steamId32: string): Promise<string> {
    // Re-checked on confirm, not just on request: minutes may have passed, and
    // whoever answers a stale prompt must not take an account someone else has
    // since claimed.
    const result = await this.store.linkSteamAccount(
      discordId,
      steamId32,
      'lobby_code',
      discordName
    );

    if (!result.ok) {
      return 'That Steam account has since been linked to someone else.';
    }
    if (result.alreadyLinked) {
      return 'That account was already linked to you.';
    }

    // Retroactive credit — because every inhouse is a league match, the roster
    // is on record even for games played long before linking. Nothing else
    // converts a holdout as reliably as showing them what they already earned.
    const backfill = await backfillOnLink(this.store, discordId, steamId32);

    logger.info(`Linked ${discordId} to steam ${steamId32} (${backfill.gamesFound} games backfilled)`);

    const prefix = result.total > 1 ? `Linked — that's ${result.total} accounts now.` : 'Linked.';

    return backfill.gamesFound > 0
      ? `${prefix} Welcome back — we found your ${backfill.gamesFound} previous game${
          backfill.gamesFound === 1 ? '' : 's'
        } across ${backfill.nightsFound} night${backfill.nightsFound === 1 ? '' : 's'}.`
      : `${prefix} Your games will be counted from now on.`;
  }

  /**
   * Resolve a typed name to exactly one guild member.
   *
   * Exact matches first, then a unique case-insensitive match, then a unique
   * prefix. **Ambiguity resolves to nothing** rather than guessing — sending a
   * link prompt to the wrong person is worse than asking someone to retype.
   */
  private async resolveMember(query: string): Promise<GuildMember | null> {
    const trimmed = query.trim().replace(/^@/, '');
    if (!trimmed) return null;

    try {
      const guild = await this.client.guilds.fetch(this.config.guildId);

      // A raw ID or a <@id> mention is unambiguous — take it directly.
      const idMatch = /^<?@?!?(\d{17,20})>?$/.exec(trimmed);
      if (idMatch) {
        return await guild.members.fetch(idMatch[1]).catch(() => null);
      }

      const results = await guild.members.fetch({ query: trimmed, limit: 25 });
      if (results.size === 0) return null;

      const lower = trimmed.toLowerCase();
      const candidates = [...results.values()];

      const exact = candidates.filter(
        (m) => m.user.username === trimmed || m.displayName === trimmed
      );
      if (exact.length === 1) return exact[0];

      const ci = candidates.filter(
        (m) => m.user.username.toLowerCase() === lower || m.displayName.toLowerCase() === lower
      );
      if (ci.length === 1) return ci[0];

      const prefix = candidates.filter(
        (m) =>
          m.user.username.toLowerCase().startsWith(lower) ||
          m.displayName.toLowerCase().startsWith(lower)
      );
      if (prefix.length === 1) return prefix[0];

      return null;
    } catch (error) {
      logger.warn(`Member lookup failed for "${trimmed}": ${String(error)}`);
      return null;
    }
  }

  /** Send a line back to the lobby the request came from. */
  private async tellLobby(gameId: string, message: string): Promise<void> {
    const game = await this.store.getGame(gameId);
    if (!game?.botAccountId) return;

    await this.store.enqueueBotCommand(game.botAccountId, {
      type: 'send_chat',
      gameId,
      message,
    });
  }
}
