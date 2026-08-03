// src/discord/commands.ts
// Slash command definitions and registration.
//
// Deliberately small. The pinned button in #inhouse-hub is the primary entry
// point because it never scrolls away; these exist so nobody has to remember
// where that button is. Redundancy is the point (§5).
//
// Note what is NOT here: no moderation commands. All of it is managed from the
// website or by DM'ing the bot, never with slash commands in a public channel,
// since a visible moderation trail is its own kind of drama (§2).

import { REST, Routes, SlashCommandBuilder } from 'discord.js';
import { logger } from '@dota2inhouse/core';

export const COMMANDS = [
  new SlashCommandBuilder()
    .setName('inhouse')
    .setDescription('Start or find an inhouse game')
    .addSubcommand((sub) =>
      sub
        .setName('start')
        .setDescription('Open a new inhouse lobby')
        .addStringOption((opt) =>
          opt
            .setName('when')
            .setDescription('When the game starts')
            .addChoices(
              { name: 'Now', value: 'now' },
              { name: 'In 30 minutes', value: '30m' },
              { name: 'In 1 hour', value: '1h' },
              { name: 'In 2 hours', value: '2h' }
            )
        )
        .addBooleanOption((opt) =>
          opt
            .setName('newcomer-friendly')
            .setDescription('Hold 2 slots for players with fewer than 3 games')
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('ready')
        .setDescription("Tell everyone you're around to play")
        .addStringOption((opt) =>
          opt
            .setName('for')
            .setDescription('How long you are around')
            .addChoices(
              { name: '1 hour', value: '1h' },
              { name: '2 hours', value: '2h' },
              { name: '4 hours', value: '4h' }
            )
        )
    )
    .addSubcommand((sub) =>
      sub.setName('who').setDescription("See who's around right now")
    )
    .addSubcommand((sub) =>
      sub.setName('games').setDescription('List inhouse games currently filling')
    )
    .addSubcommand((sub) =>
      sub.setName('link').setDescription('Connect your Steam account')
    )
    .addSubcommand((sub) =>
      sub
        .setName('unlink')
        .setDescription('Disconnect all your Steam accounts (or !unlink in a lobby for just that one)')
    )
    .addSubcommand((sub) =>
      sub.setName('stats').setDescription('Your attendance numbers')
    )
    .addSubcommand((sub) =>
      sub
        .setName('ping')
        .setDescription('Opt in or out of inhouse pings')
        // Free text rather than autocomplete: the role list comes from env and
        // is short, and an autocomplete option with no handler leaves the user
        // staring at a spinner. `/inhouse ping` with no argument lists them.
        .addStringOption((opt) =>
          opt.setName('role').setDescription('Which ping role to toggle (omit to list them)')
        )
    ),
].map((c) => c.toJSON());

/**
 * Register commands against a single guild.
 *
 * Guild-scoped rather than global on purpose: guild commands propagate
 * instantly, whereas global ones can take an hour, which makes iterating on the
 * command surface miserable.
 */
export async function registerCommands(
  token: string,
  clientId: string,
  guildId: string
): Promise<void> {
  const rest = new REST({ version: '10' }).setToken(token);

  try {
    await rest.put(Routes.applicationGuildCommands(clientId, guildId), { body: COMMANDS });
    logger.info(`[Discord] Registered ${COMMANDS.length} slash command(s) for guild ${guildId}`);
  } catch (error) {
    logger.error('[Discord] Failed to register slash commands', error);
  }
}
