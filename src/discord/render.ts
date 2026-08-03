// src/discord/render.ts
// Pure rendering for every Discord surface an inhouse game owns.
//
// Nothing here touches Firestore or the Discord API — each function takes a
// game and returns embeds plus components. That keeps the two surfaces which
// must never be confused with each other honest about their audience:
//
//   renderHostPanel  → a DM to the host. Exists from creation onward. On an
//                      unpublished game this is the ONLY thing that exists.
//   renderGameCard   → the public card in #inhouse-lobbies. Only ever built for
//                      a published game (§5 rule 1).
//
// Custom IDs follow `inhouse:<action>:<gameId>` so the interaction router can
// dispatch without a lookup table.

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  type APIEmbedField,
} from 'discord.js';
import { GAME_MODE_NAMES, LOBBY_CAPACITY, SERVER_REGION_NAMES } from '@dota2inhouse/core';
import type { InhouseGame, Membership } from '@dota2inhouse/core';

/** Discord green / blurple / grey, used consistently across both surfaces. */
const COLOR_OPEN = 0x57f287;
const COLOR_QUIET = 0x5865f2;
const COLOR_LIVE = 0xfee75c;
const COLOR_DONE = 0x99aab5;

export const ACTIONS = {
  join: 'join',
  leave: 'leave',
  publish: 'publish',
  share: 'share',
  cancel: 'cancel',
  start: 'start',
  password: 'password',
  link: 'link',
  runItBack: 'runitback',
  nudgeYes: 'nudgeyes',
  nudgeNo: 'nudgeno',
} as const;

export type ActionName = (typeof ACTIONS)[keyof typeof ACTIONS];

export function customId(action: ActionName, gameId: string): string {
  return `inhouse:${action}:${gameId}`;
}

export function parseCustomId(id: string): { action: string; gameId: string } | null {
  const parts = id.split(':');
  if (parts.length !== 3 || parts[0] !== 'inhouse') return null;
  return { action: parts[1], gameId: parts[2] };
}

// ─── Shared bits ─────────────────────────────────────────────────────────────

/** `All Pick · EU East (Stockholm) · DotaTV 2 min` */
export function settingsLine(game: InhouseGame): string {
  const s = game.settings;
  const delay = s.dotaTvDelay >= 60 ? `${s.dotaTvDelay / 60} min` : `${s.dotaTvDelay}s`;
  return [
    GAME_MODE_NAMES[s.gameMode] ?? `Mode ${s.gameMode}`,
    SERVER_REGION_NAMES[s.serverRegion] ?? `Region ${s.serverRegion}`,
    `DotaTV ${delay}`,
  ].join(' · ');
}

/**
 * How a player is named on every surface.
 *
 * Their nickname on this Discord server wins, because that is the name people
 * actually know each other by — and members keep it current, whereas a Steam
 * persona is often something they picked years ago and forgot. Falls back to
 * the Steam name for the majority who have never linked.
 */
function nameFor(steamId32: string, members: Membership[]): string {
  const member = members.find((m) => m.steamId32 === steamId32);
  return member?.displayName || member?.playerName || `Player ${steamId32}`;
}

/** Discord's relative timestamp — it counts down live, without us editing. */
function relativeTime(iso: string): string {
  return `<t:${Math.floor(Date.parse(iso) / 1000)}:R>`;
}

function slotsOpenOf(game: InhouseGame): number {
  return game.slotSnapshot?.slotsOpen ?? LOBBY_CAPACITY;
}

function inLobbyCount(game: InhouseGame): number {
  return game.slotSnapshot?.inLobby.length ?? 0;
}

/**
 * The in-lobby roster and, separately, anyone holding a reservation.
 *
 * Reserved players are shown with their own countdown and never merged into the
 * in-lobby list: `3 slots open` has to mean three people can act on it right
 * now (§7.1).
 */
function rosterFields(game: InhouseGame, members: Membership[]): APIEmbedField[] {
  const snapshot = game.slotSnapshot;
  const fields: APIEmbedField[] = [];

  const inLobby = snapshot?.inLobby ?? [];
  fields.push({
    name: `In lobby (${inLobby.length})`,
    value: inLobby.length ? inLobby.map((id) => nameFor(id, members)).join(' · ') : '_nobody yet_',
  });

  const reserved = snapshot?.reserved ?? [];
  if (reserved.length) {
    fields.push({
      name: `Reserved (${reserved.length})`,
      value: reserved
        .map((r) => `${r.playerName ?? `<@${r.discordId}>`} — ${relativeTime(r.expiresAt)}`)
        .join('\n'),
    });
  }

  return fields;
}

// ─── Host panel ──────────────────────────────────────────────────────────────

export interface RenderedMessage {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder>[];
}

/**
 * The host's private, live-updating panel (§5).
 *
 * Sent as a DM rather than an ephemeral reply on purpose: an interaction token
 * expires after 15 minutes, and this panel has to stay editable for the whole
 * life of a lobby, which can run 45 minutes or more.
 */
export function renderHostPanel(game: InhouseGame, members: Membership[]): RenderedMessage {
  const slotsOpen = slotsOpenOf(game);
  const terminal = ['finished', 'cancelled', 'expired', 'abandoned', 'failed'].includes(game.state);

  const embed = new EmbedBuilder()
    .setColor(terminal ? COLOR_DONE : game.published ? COLOR_OPEN : COLOR_QUIET)
    .setTitle(terminal ? `Game #${game.gameNumber} — ${game.state}` : `🎮  Your inhouse is open`)
    .setDescription(settingsLine(game))
    .setFooter({
      text: game.published
        ? 'Published — everyone can see this game.'
        : 'Nobody else can see this game yet.',
    });

  if (game.lobbyName && game.lobbyPassword && !terminal) {
    embed.addFields({
      name: 'Lobby',
      value: `\`${game.lobbyName}\`  ·  password \`${game.lobbyPassword}\``,
    });
  }

  embed.addFields(...rosterFields(game, members));

  if (game.state === 'in_progress') {
    embed.setColor(COLOR_LIVE).setTitle(`Game #${game.gameNumber} — live`);
  }

  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  if (!terminal && game.state !== 'in_progress') {
    const row = new ActionRowBuilder<ButtonBuilder>();

    if (!game.published) {
      // Framed as the generous act, and always the primary button. Every
      // unpublished game that gets published is a game that would otherwise
      // have died at 6/10 (§6).
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(customId(ACTIONS.publish, game.id))
          .setLabel(`📣 Publish — ${slotsOpen} slots open`)
          .setStyle(ButtonStyle.Success)
      );
    }

    row.addComponents(
      new ButtonBuilder()
        .setCustomId(customId(ACTIONS.share, game.id))
        .setLabel('Share')
        .setStyle(ButtonStyle.Secondary)
    );

    if (inLobbyCount(game) >= LOBBY_CAPACITY) {
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(customId(ACTIONS.start, game.id))
          .setLabel('Start')
          .setStyle(ButtonStyle.Primary)
      );
    }

    row.addComponents(
      new ButtonBuilder()
        .setCustomId(customId(ACTIONS.cancel, game.id))
        .setLabel('Cancel')
        .setStyle(ButtonStyle.Danger)
    );

    rows.push(row);
  }

  return { embeds: [embed], components: rows };
}

// ─── Public game card ────────────────────────────────────────────────────────

/**
 * The public card in `#inhouse-lobbies` (§6).
 *
 * Edited in place, never reposted — a channel full of stale duplicates is how a
 * live board stops feeling live.
 *
 * Callers must not build this for an unpublished game. That is enforced at the
 * call site rather than here so the check sits next to the send.
 */
export function renderGameCard(game: InhouseGame, members: Membership[]): RenderedMessage {
  const slotsOpen = slotsOpenOf(game);
  const present = inLobbyCount(game);

  if (game.state === 'in_progress') {
    return {
      embeds: [
        new EmbedBuilder()
          .setColor(COLOR_LIVE)
          .setTitle(`${game.initiatorName}'s inhouse — live`)
          .setDescription(settingsLine(game))
          .addFields(...rosterFields(game, members)),
      ],
      components: [],
    };
  }

  if (['finished', 'cancelled', 'expired', 'abandoned', 'failed'].includes(game.state)) {
    const result = game.result;
    const embed = new EmbedBuilder()
      .setColor(COLOR_DONE)
      .setTitle(
        game.state === 'finished'
          ? `${game.initiatorName}'s inhouse — ${result?.radiantWin ? 'Radiant' : 'Dire'} win`
          : `${game.initiatorName}'s inhouse — ${game.state}`
      );

    if (result) {
      embed.setDescription(`${Math.round(result.durationSeconds / 60)} min`);
      if (result.awards.length) {
        embed.addFields({ name: '​', value: result.awards.map((a) => a.text).join('\n') });
      }
    } else if (game.endReason) {
      embed.setDescription(game.endReason);
    }

    // `Run it back` — a group that just played together is the cheapest
    // possible next game (§9).
    const components =
      game.state === 'finished'
        ? [
            new ActionRowBuilder<ButtonBuilder>().addComponents(
              new ButtonBuilder()
                .setCustomId(customId(ACTIONS.runItBack, game.id))
                .setLabel('Run it back')
                .setStyle(ButtonStyle.Primary)
            ),
          ]
        : [];

    return { embeds: [embed], components };
  }

  // ── Recruiting ──
  const embed = new EmbedBuilder()
    .setColor(slotsOpen > 0 ? COLOR_OPEN : COLOR_QUIET)
    .setTitle(`🎮  ${game.initiatorName}'s inhouse — open now`)
    .setDescription(`${settingsLine(game)} · anyone can join`)
    .addFields(...rosterFields(game, members))
    .setFooter({
      text:
        slotsOpen > 0
          ? `${slotsOpen} slot${slotsOpen === 1 ? '' : 's'} open`
          : present >= LOBBY_CAPACITY
            ? 'Full — waitlist open'
            : 'All slots claimed',
    });

  if (game.newcomerFriendly) {
    embed.addFields({
      name: 'Newcomer friendly',
      value: `${game.settings.newcomerReservedSlots} slots held for players with fewer than 3 games.`,
    });
  }

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(customId(ACTIONS.join, game.id))
      .setLabel(slotsOpen > 0 ? 'Join' : 'Join waitlist')
      .setStyle(slotsOpen > 0 ? ButtonStyle.Success : ButtonStyle.Secondary)
      .setDisabled(game.locked),
    new ButtonBuilder()
      .setCustomId(customId(ACTIONS.leave, game.id))
      .setLabel('Leave')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(customId(ACTIONS.password, game.id))
      .setLabel('Lobby details')
      .setStyle(ButtonStyle.Secondary)
  );

  return { embeds: [embed], components: [row] };
}

// ─── One-off prompts ─────────────────────────────────────────────────────────

/**
 * Shown to an unlinked player who pressed Join.
 *
 * They want a slot right now — that's the only moment the link is worth
 * anything to them, and the moment to ask (§3). The reservation is the honest
 * carrot, because it solves a problem they can feel.
 */
export function renderLinkOffer(game: InhouseGame, siteUrl: string): RenderedMessage {
  const embed = new EmbedBuilder()
    .setColor(COLOR_QUIET)
    .setTitle('Link your Steam and we will hold this slot')
    .setDescription(
      `Link your account and we'll hold a slot for ${Math.round(
        game.settings.reservationTtlSeconds / 60
      )} minutes and invite you automatically.\n\n` +
        `Otherwise, here's the lobby — you'll have to race for the slot.`
    )
    .addFields({
      name: 'Lobby',
      value: `\`${game.lobbyName ?? 'starting…'}\`  ·  password \`${game.lobbyPassword ?? '—'}\``,
    });

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setLabel('Link Steam (20 seconds)')
      .setStyle(ButtonStyle.Link)
      .setURL(`${siteUrl}/link`)
  );

  return { embeds: [embed], components: [row] };
}

/**
 * The auto-publish nudge (§6).
 *
 * The `No` is what makes the `Yes` safe to offer — being asked resolves both
 * "I forgot I had a megaphone" and "I didn't want to seem pushy" — so keep it.
 */
export function renderPublishNudge(game: InhouseGame): RenderedMessage {
  const slotsOpen = slotsOpenOf(game);

  return {
    embeds: [
      new EmbedBuilder()
        .setColor(COLOR_QUIET)
        .setDescription(`Still need ${slotsOpen}. Publish it?`),
    ],
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(customId(ACTIONS.nudgeYes, game.id))
          .setLabel('Yes')
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(customId(ACTIONS.nudgeNo, game.id))
          .setLabel('No, keep it quiet')
          .setStyle(ButtonStyle.Secondary)
      ),
    ],
  };
}

/**
 * The text a host would otherwise have to compose.
 *
 * "I'd have to write something" sounds too trivial to stop anyone, right up
 * until you watch it stop someone (§6).
 */
export function publishAnnouncement(game: InhouseGame): string {
  const slotsOpen = slotsOpenOf(game);
  return (
    `**${slotsOpen} slot${slotsOpen === 1 ? '' : 's'} open** — ${settingsLine(game)}, starting now. ` +
    `Chill game, all skill levels.`
  );
}
