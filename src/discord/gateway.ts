// src/discord/gateway.ts
// Entry point for the Discord gateway process.
//
// Run this as ONE process, separately from the lobby workers:
//
//   npm run discord          (dev)
//   node dist/discord/gateway.js   (production)
//
// It is deliberately not spawned by `manager.ts`. The manager runs one worker
// per Steam account, and running the Discord bot there would mean N gateway
// connections fighting over the same interactions.
//
// **The Discord bot never talks to Steam** (§12). It owns interactions and
// rendering; game state lives in Firestore; lobby workers are executors behind
// the command queue. That is what lets this process be restarted mid-game
// without dropping a lobby.

import dotenv from 'dotenv';

dotenv.config();

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  Partials,
  type Message,
  type TextChannel,
} from 'discord.js';

import { initFirebase } from '../firebase.js';
import { loadConfig } from './config.js';
import { GameService } from './game-service.js';
import { SurfaceManager } from './surfaces.js';
import { DiscordModeration } from './moderation.js';
import { LinkingService } from './linking.js';
import { InteractionRouter } from './interactions.js';
import { InhouseWatcher } from './watcher.js';
import { Scheduler } from './scheduler.js';
import { registerCommands } from './commands.js';
import { HUB_BUTTON_ID } from './interactions.js';
import { logger } from '@dota2inhouse/core';

async function main(): Promise<void> {
  const config = loadConfig();
  const db = initFirebase();

  const client = new Client({
    // GuildMembers is required to add/remove the inhouse and ping roles.
    // DirectMessages + the Channel partial are required for the host panel.
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.DirectMessages],
    partials: [Partials.Channel],
  });

  // One store instance shared by everything, so the admin cache and any future
  // caching are consistent across the process.
  const games = new GameService(db, config.siteUrl);
  const store = games.data;
  const surfaces = new SurfaceManager(client, store, config);
  const moderation = new DiscordModeration(client, store, config, surfaces);
  const linking = new LinkingService(client, store, config, surfaces);
  const router = new InteractionRouter(games, surfaces, config, linking);
  const watcher = new InhouseWatcher(db, games, surfaces, moderation, linking);
  const scheduler = new Scheduler(db, games, surfaces);

  client.on(Events.InteractionCreate, (interaction) => {
    void router.handle(interaction);
  });

  client.once(Events.ClientReady, async (ready) => {
    logger.info(`[Discord] Logged in as ${ready.user.tag}`);

    await registerCommands(config.token, config.clientId, config.guildId);
    await ensureHubButton(client, config.hubChannelId);
    watcher.start();
    scheduler.start();

    logger.info('[Discord] Gateway is running');
  });

  client.on(Events.Error, (error) => logger.error('[Discord] Client error', error));
  client.on(Events.Warn, (message) => logger.warn(`[Discord] ${message}`));

  const shutdown = async (signal: string): Promise<void> => {
    logger.info(`[Discord] Received ${signal}, shutting down...`);
    watcher.stop();
    scheduler.stop();
    await client.destroy();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    logger.error('[Discord] Unhandled rejection', reason);
  });

  await client.login(config.token);
}

/**
 * Make sure `#inhouse-hub` has a pinned "Start an inhouse" button.
 *
 * This is the primary entry point precisely because it never scrolls away, so
 * it is re-posted and re-pinned if it has gone missing. Existing bot messages
 * carrying the button are left alone — reposting on every boot would fill the
 * channel with duplicates.
 */
async function ensureHubButton(client: Client, channelId: string): Promise<void> {
  try {
    const channel = await client.channels.fetch(channelId);
    if (!channel || channel.type !== ChannelType.GuildText) {
      logger.error('[Discord] INHOUSE_HUB_CHANNEL_ID is not a text channel');
      return;
    }

    const textChannel = channel as TextChannel;
    const recent = await textChannel.messages.fetch({ limit: 50 });
    // discord.js v14.16+ types `components` as a union of top-level component
    // kinds, only some of which nest children, so both levels need narrowing.
    const carriesHubButton = (message: Message): boolean =>
      message.components.some(
        (row) =>
          'components' in row &&
          row.components.some(
            (component) => 'customId' in component && component.customId === HUB_BUTTON_ID
          )
      );

    const existing = recent.find(
      (message) => message.author.id === client.user?.id && carriesHubButton(message)
    );

    if (existing) {
      logger.info('[Discord] Hub button already present');
      return;
    }

    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle('Start an inhouse')
      .setDescription(
        'One press opens a correctly configured lobby. Nobody else sees it until you publish it.\n\n' +
          'All settings come from the admin defaults — change anything you like with chat commands ' +
          'once the lobby is open (`!help settings`).'
      );

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(HUB_BUTTON_ID)
        .setLabel('Start an inhouse')
        .setStyle(ButtonStyle.Success)
    );

    const sent = await textChannel.send({ embeds: [embed], components: [row] });
    await sent.pin().catch(() => logger.warn('[Discord] Could not pin the hub button'));
    logger.info('[Discord] Posted and pinned the hub button');
  } catch (error) {
    logger.error('[Discord] Failed to set up the hub button', error);
  }
}

main().catch((error) => {
  logger.error('[Discord] Fatal error', error);
  process.exit(1);
});
