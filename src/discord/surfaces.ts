// src/discord/surfaces.ts
// Owns the two Discord messages a game has: the host's DM panel and the public
// card in #inhouse-lobbies.
//
// Three rules are enforced here rather than at every call site:
//
//  1. **The card is only ever created for a published game.** "Is this
//     published?" is an authorization boundary, not a UI state (§12), and this
//     is the one place that could accidentally leak an unpublished game onto a
//     public surface.
//  2. **Messages are edited in place, never reposted.** A channel full of stale
//     duplicates is how a live board stops feeling live.
//  3. **Edits are debounced.** Ten people shuffling slots would otherwise walk
//     straight into Discord's rate limits (§12).

import {
  ChannelType,
  DiscordAPIError,
  type Client,
  type Message,
  type TextChannel,
} from 'discord.js';
import { InhouseStore, logger } from '@dota2inhouse/core';
import type { InhouseGame, Membership } from '@dota2inhouse/core';
import type { DiscordConfig } from './config.js';
import { renderGameCard, renderHostPanel, publishAnnouncement } from './render.js';

/** Discord error codes we treat as "the message is gone, stop trying". */
const GONE_CODES = new Set([10008 /* Unknown Message */, 10003 /* Unknown Channel */]);
/** The user has DMs closed. Not an error we can fix — stop trying to DM them. */
const CANNOT_DM = 50007;

export class SurfaceManager {
  /** Pending debounced re-renders, keyed by game ID. */
  private pending = new Map<string, ReturnType<typeof setTimeout>>();
  /** Games whose host has DMs closed, so we stop retrying every update. */
  private dmBlocked = new Set<string>();

  constructor(
    private client: Client,
    private store: InhouseStore,
    private config: DiscordConfig
  ) {}

  /**
   * Schedule a re-render of every surface this game owns.
   *
   * Coalescing is per game, so a burst of slot changes on one lobby produces
   * exactly one edit while a different lobby's updates are unaffected.
   */
  scheduleUpdate(gameId: string): void {
    const existing = this.pending.get(gameId);
    if (existing) clearTimeout(existing);

    this.pending.set(
      gameId,
      setTimeout(() => {
        this.pending.delete(gameId);
        void this.update(gameId).catch((error) => {
          logger.error(`Surface update failed for game ${gameId}`, error);
        });
      }, this.config.cardEditDebounceMs)
    );
  }

  /** Re-render immediately, skipping the debounce. */
  async update(gameId: string): Promise<void> {
    const game = await this.store.getGame(gameId);
    if (!game) return;

    const members = await this.store.listMemberships(gameId, false);
    await Promise.all([this.updateHostPanel(game, members), this.updateCard(game, members)]);
  }

  // ─── Host panel ────────────────────────────────────────────────────────────

  /**
   * The host's private, live-updating panel.
   *
   * On an unpublished game this is the only thing that exists anywhere — no
   * card, no counter, no website entry, no ghost thread (§5 rule 1).
   */
  async updateHostPanel(game: InhouseGame, members: Membership[]): Promise<void> {
    if (this.dmBlocked.has(game.initiatorDiscordId)) return;

    const rendered = renderHostPanel(game, members);

    try {
      const existing = await this.fetchMessage(
        game.discord.hostPanelChannelId,
        game.discord.hostPanelMessageId
      );

      if (existing) {
        await existing.edit({ embeds: rendered.embeds, components: rendered.components });
        return;
      }

      const user = await this.client.users.fetch(game.initiatorDiscordId);
      const dm = await user.createDM();
      const sent = await dm.send({ embeds: rendered.embeds, components: rendered.components });

      await this.store.updateGame(game.id, {
        'discord.hostPanelChannelId': dm.id,
        'discord.hostPanelMessageId': sent.id,
      });
    } catch (error) {
      if (error instanceof DiscordAPIError && error.code === CANNOT_DM) {
        this.dmBlocked.add(game.initiatorDiscordId);
        logger.warn(
          `Host ${game.initiatorDiscordId} has DMs closed — no host panel for game ${game.id}`
        );
        return;
      }
      logger.error(`Host panel update failed for game ${game.id}`, error);
    }
  }

  // ─── Public card ───────────────────────────────────────────────────────────

  /**
   * The public card. Created when a game first becomes publicly visible, and
   * edited in place from then on.
   *
   * Two ways to become visible, and the distinction matters:
   *
   *   - **published** — the host opened it up while it was still filling. The
   *     card appears immediately, with the ping.
   *   - **finished** — the game was played. It appears afterwards even if it
   *     was never published, because keeping a lobby quiet is about choosing
   *     who to tell while there are still slots, not about hiding that the
   *     match happened. A visitor seeing recent games is how they can tell the
   *     community is alive.
   *
   * A game that is still filling and unpublished has no card at all. That is
   * the one case this early return protects.
   */
  async updateCard(game: InhouseGame, members: Membership[]): Promise<void> {
    if (!InhouseStore.isPubliclyVisible(game)) return;

    const rendered = renderGameCard(game, members);

    try {
      const existing = await this.fetchMessage(
        game.discord.cardChannelId,
        game.discord.cardMessageId
      );

      if (existing) {
        await existing.edit({ embeds: rendered.embeds, components: rendered.components });
        return;
      }

      const channel = await this.client.channels.fetch(this.config.lobbiesChannelId);
      if (!channel || channel.type !== ChannelType.GuildText) {
        logger.error(`INHOUSE_LOBBIES_CHANNEL_ID is not a text channel`);
        return;
      }

      const sent = await (channel as TextChannel).send({
        content: this.pingContent(game),
        embeds: rendered.embeds,
        components: rendered.components,
      });


      await this.store.updateGame(game.id, {
        'discord.cardChannelId': sent.channelId,
        'discord.cardMessageId': sent.id,
      });
      logger.info(`Published card for game ${game.id} in #${(channel as TextChannel).name}`);
    } catch (error) {
      logger.error(`Card update failed for game ${game.id}`, error);
    }
  }

  /**
   * The announcement text plus any opt-in role mentions.
   *
   * Only fired for a game that is still recruiting. A card that first appears
   * *after* the match — an unpublished game becoming visible now that it's
   * finished — must not ping anyone: notifying people about a game they can no
   * longer join is pure noise, and it is exactly how a channel gets muted.
   *
   * Every role here is opt-in regardless. A mandatory ping is how you train
   * 2,000 people to mute a channel (§6).
   */
  private pingContent(game: InhouseGame): string {
    const recruiting = game.state === 'open' || game.state === 'ready';
    if (!game.published || !recruiting) return '';

    const roles = Object.values(this.config.pingRoles);
    const mentions = roles.map((id) => `<@&${id}>`).join(' ');
    return [mentions, publishAnnouncement(game)].filter(Boolean).join('\n');
  }

  // ─── Teardown ──────────────────────────────────────────────────────────────

  /**
   * Strip the buttons off a finished game's surfaces.
   *
   * The messages stay — a finished card is a small ad a member wrote for you by
   * accident (§11) — but a Join button on a game that already started is just a
   * trap.
   */
  async finalize(gameId: string): Promise<void> {
    const timer = this.pending.get(gameId);
    if (timer) clearTimeout(timer);
    this.pending.delete(gameId);

    await this.update(gameId);
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────

  /** Fetch a message, treating "gone" as null rather than an error. */
  private async fetchMessage(
    channelId: string | null,
    messageId: string | null
  ): Promise<Message | null> {
    if (!channelId || !messageId) return null;

    try {
      const channel = await this.client.channels.fetch(channelId);
      if (!channel || !channel.isTextBased()) return null;
      return await channel.messages.fetch(messageId);
    } catch (error) {
      if (error instanceof DiscordAPIError && GONE_CODES.has(Number(error.code))) return null;
      throw error;
    }
  }

  /** Send a one-off DM. Silently gives up if the user has DMs closed. */
  async dm(discordId: string, payload: Parameters<TextChannel['send']>[0]): Promise<boolean> {
    if (this.dmBlocked.has(discordId)) return false;

    try {
      const user = await this.client.users.fetch(discordId);
      await user.send(payload);
      return true;
    } catch (error) {
      if (error instanceof DiscordAPIError && error.code === CANNOT_DM) {
        this.dmBlocked.add(discordId);
        return false;
      }
      logger.warn(`DM to ${discordId} failed: ${String(error)}`);
      return false;
    }
  }

  /** Post to the admin channel. Used for reports and moderation notices. */
  async notifyAdmins(payload: Parameters<TextChannel['send']>[0]): Promise<void> {
    await this.postTo(this.config.adminChannelId, payload, 'admin');
  }

  /**
   * Post to the public lobbies channel. Used for match recaps.
   *
   * Callers must have already established that the game is published — this is
   * a public channel, and §5 rule 1 has no exceptions.
   */
  async notifyLobbies(payload: Parameters<TextChannel['send']>[0]): Promise<void> {
    await this.postTo(this.config.lobbiesChannelId, payload, 'lobbies');
  }

  private async postTo(
    channelId: string,
    payload: Parameters<TextChannel['send']>[0],
    label: string
  ): Promise<void> {
    try {
      const channel = await this.client.channels.fetch(channelId);
      if (!channel || channel.type !== ChannelType.GuildText) {
        logger.error(`Configured ${label} channel is not a text channel`);
        return;
      }
      await (channel as TextChannel).send(payload);
    } catch (error) {
      logger.error(`Failed to post to the ${label} channel`, error);
    }
  }
}
