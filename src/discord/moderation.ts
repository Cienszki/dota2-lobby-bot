// src/discord/moderation.ts
// Enforcement point 1 of 4: the Discord role (§2).
//
// Removing the `inhouse` role makes the inhouse channels disappear from the
// banned player's server list entirely. It is the quietest of the four
// enforcement points — no message, no public trail — which is deliberate: a
// visible moderation trail is its own kind of drama.
//
// This module also surfaces the *identity gap*. A ban needs both IDs: the
// Discord ID to pull the role, the Steam ID to kick from the lobby. Linking is
// optional, so at ban time you may only have one. Rather than hiding that, the
// admin notice states exactly what the ban does and does not achieve.

import { EmbedBuilder, type Client } from 'discord.js';
import type { InhouseStore } from '../inhouse/store.js';
import type { ModerationRecord } from '../inhouse/types.js';
import type { DiscordConfig } from './config.js';
import type { SurfaceManager } from './surfaces.js';
import { logger } from '../logger.js';

export class DiscordModeration {
  constructor(
    private client: Client,
    private store: InhouseStore,
    private config: DiscordConfig,
    private surfaces: SurfaceManager
  ) {}

  /**
   * Apply a ban across the Discord surfaces and report what actually happened.
   *
   * The role removal is best-effort: a player who has left the server, or a
   * missing role config, must not stop the other three enforcement points from
   * working.
   */
  async applyBan(record: ModerationRecord): Promise<void> {
    const roleRemoved = record.subjectDiscordId
      ? await this.removeInhouseRole(record.subjectDiscordId)
      : false;

    await this.notifyAdmins(record, roleRemoved);

    // Warnings are DM'd so a ban is never the first conversation (§2). Bans are
    // DM'd too — being silently unable to join is worse than being told.
    if (record.subjectDiscordId) {
      await this.notifySubject(record);
    }
  }

  /** Restore access after an unban or an expired ban. */
  async liftBan(record: ModerationRecord): Promise<void> {
    if (!record.subjectDiscordId || !this.config.inhouseRoleId) return;

    try {
      const guild = await this.client.guilds.fetch(this.config.guildId);
      const member = await guild.members.fetch(record.subjectDiscordId);
      await member.roles.add(this.config.inhouseRoleId, 'Inhouse ban lifted');
      logger.info(`Restored inhouse role to ${record.subjectDiscordId}`);
    } catch (error) {
      logger.warn(`Could not restore inhouse role to ${record.subjectDiscordId}: ${String(error)}`);
    }
  }

  private async removeInhouseRole(discordId: string): Promise<boolean> {
    if (!this.config.inhouseRoleId) return false;

    try {
      const guild = await this.client.guilds.fetch(this.config.guildId);
      const member = await guild.members.fetch(discordId);
      await member.roles.remove(this.config.inhouseRoleId, 'Inhouse ban');
      return true;
    } catch (error) {
      logger.warn(`Could not remove inhouse role from ${discordId}: ${String(error)}`);
      return false;
    }
  }

  /**
   * Tell admins what the ban achieved, including what it did not.
   *
   * Surfacing the gap rather than hiding it is the whole point: an admin who
   * thinks they've removed someone, when in fact that person can still join any
   * lobby they have the password for, will find out at the worst moment.
   */
  private async notifyAdmins(record: ModerationRecord, roleRemoved: boolean): Promise<void> {
    const embed = new EmbedBuilder()
      .setColor(record.kind === 'ban' ? 0xed4245 : 0xfee75c)
      .setTitle(
        `${record.kind === 'ban' ? 'Ban' : 'Warning'}${
          record.sourceGameId ? ` — game ${record.sourceGameId}` : ''
        }`
      )
      .setDescription(record.reason || '_No reason given_')
      .addFields(
        {
          name: 'Steam',
          value: record.subjectSteamId32
            ? `\`${record.subjectSteamId32}\` — captured from lobby`
            : '_not captured_',
          inline: true,
        },
        {
          name: 'Discord',
          value: record.subjectDiscordId ? `<@${record.subjectDiscordId}>` : '_not linked_',
          inline: true,
        },
        {
          name: 'Expires',
          value: record.expiresAt ? `<t:${Math.floor(Date.parse(record.expiresAt) / 1000)}:R>` : 'never',
          inline: true,
        }
      );

    if (record.kind === 'ban') {
      embed.addFields({ name: 'Effect', value: this.effectSummary(record, roleRemoved) });
    }

    await this.surfaces.notifyAdmins({ embeds: [embed] });
  }

  /** Plain-language statement of which of the four enforcement points apply. */
  private effectSummary(record: ModerationRecord, roleRemoved: boolean): string {
    const lines: string[] = [];

    lines.push(
      roleRemoved
        ? '✅ Inhouse channels hidden (role removed)'
        : record.subjectDiscordId
          ? '⚠️ Role not removed — they will still see the inhouse channels'
          : '⚠️ No Discord ID — cannot remove role; they will still see the channels'
    );

    lines.push(
      record.subjectDiscordId
        ? '✅ Join button and website API will reject them'
        : '⚠️ No Discord ID — they could still press Join if they have an account we cannot match'
    );

    lines.push(
      record.subjectSteamId32
        ? '✅ Kicked from every lobby on sight'
        : '⚠️ No Steam ID — they could still join a lobby manually with the password'
    );

    return lines.join('\n');
  }

  private async notifySubject(record: ModerationRecord): Promise<void> {
    if (!record.subjectDiscordId) return;

    const embed = new EmbedBuilder()
      .setColor(record.kind === 'ban' ? 0xed4245 : 0xfee75c)
      .setTitle(record.kind === 'ban' ? 'You have been banned from inhouses' : 'Inhouse warning')
      .setDescription(record.reason || '_No reason given_');

    if (record.kind === 'ban') {
      embed.addFields({
        name: 'Until',
        value: record.expiresAt
          ? `<t:${Math.floor(Date.parse(record.expiresAt) / 1000)}:F>`
          : 'This ban does not expire.',
      });
    }

    await this.surfaces.dm(record.subjectDiscordId, { embeds: [embed] });
  }

  /**
   * Route a `!report` to admins and do nothing else (§7.3).
   *
   * The safety valve for "I don't want to play with that person", which has
   * exactly two answers: don't publish and gather your own ten, or tell an
   * admin. This is the second one.
   */
  async fileReport(input: {
    gameId: string;
    reporterName: string;
    reporterSteamId32: string;
    subjectName: string;
    subjectSteamId32: string | null;
    reason: string;
  }): Promise<void> {
    const embed = new EmbedBuilder()
      .setColor(0xfee75c)
      .setTitle('Player report')
      .setDescription(input.reason)
      .addFields(
        { name: 'Reported', value: `${input.subjectName}${input.subjectSteamId32 ? ` (\`${input.subjectSteamId32}\`)` : ''}`, inline: true },
        { name: 'By', value: `${input.reporterName} (\`${input.reporterSteamId32}\`)`, inline: true },
        { name: 'Game', value: input.gameId, inline: true }
      );

    await this.surfaces.notifyAdmins({ embeds: [embed] });
  }
}
