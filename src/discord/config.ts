// src/discord/config.ts
// Environment configuration for the Discord gateway process.
//
// Everything Discord-specific is read once, at startup, and validated loudly.
// A gateway that boots with a missing channel ID and only discovers it when the
// first host presses Publish is worse than one that refuses to start.

import { logger } from '@dota2inhouse/core';

export interface DiscordConfig {
  token: string;
  clientId: string;
  guildId: string;

  /** Where the permanent "Start an inhouse" button lives. */
  hubChannelId: string;
  /** Where published game cards are posted. */
  lobbiesChannelId: string;
  /** Where reports and moderation notices go. Admin-visible only. */
  adminChannelId: string;

  /** Role granting access to the inhouse channels. Removed on ban (§2). */
  inhouseRoleId: string | null;
  /**
   * Opt-in ping roles, keyed by a label the host picks from.
   *
   * Opt-in is non-negotiable: a mandatory ping is how you train 2,000 people to
   * mute a channel (§6).
   */
  pingRoles: Record<string, string>;

  siteUrl: string;

  /** Debounce for card edits — ten people shuffling slots otherwise hits the rate limit. */
  cardEditDebounceMs: number;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    logger.error(`[Discord] Missing required environment variable ${name}`);
    process.exit(1);
  }
  return value;
}

function optional(name: string): string | null {
  return process.env[name] || null;
}

/**
 * Parse `INHOUSE_PING_ROLES` as `label=roleId` pairs.
 * Example: `eu-evening=123456789,weekend=987654321`
 */
function parsePingRoles(raw: string | null): Record<string, string> {
  if (!raw) return {};

  const out: Record<string, string> = {};
  for (const pair of raw.split(',')) {
    const [label, roleId] = pair.split('=').map((s) => s.trim());
    if (label && roleId) out[label] = roleId;
  }
  return out;
}

export function loadConfig(): DiscordConfig {
  const config: DiscordConfig = {
    token: required('DISCORD_TOKEN'),
    clientId: required('DISCORD_CLIENT_ID'),
    guildId: required('DISCORD_GUILD_ID'),

    hubChannelId: required('INHOUSE_HUB_CHANNEL_ID'),
    lobbiesChannelId: required('INHOUSE_LOBBIES_CHANNEL_ID'),
    adminChannelId: required('INHOUSE_ADMIN_CHANNEL_ID'),

    inhouseRoleId: optional('INHOUSE_ROLE_ID'),
    pingRoles: parsePingRoles(optional('INHOUSE_PING_ROLES')),

    siteUrl: process.env.SITE_URL || 'https://dota2inhouse.pl',
    cardEditDebounceMs: Number(process.env.CARD_EDIT_DEBOUNCE_MS || 2000),
  };

  if (!config.inhouseRoleId) {
    logger.warn(
      '[Discord] INHOUSE_ROLE_ID is not set. Bans will still be enforced at the ' +
        'Join button, the website and the Dota lobby, but the banned player will ' +
        'keep seeing the inhouse channels.'
    );
  }
  if (!Object.keys(config.pingRoles).length) {
    logger.warn('[Discord] No INHOUSE_PING_ROLES configured — publishing will not ping anyone.');
  }

  return config;
}
