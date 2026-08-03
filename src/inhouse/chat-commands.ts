// src/inhouse/chat-commands.ts
// Lobby chat command router (§7.3).
//
// The bot is the lobby host, so lobby chat is real UI, not a debug console.
// Two rules shape everything here:
//
//   1. **No command gives a normal player power over another player.** No kick,
//      no vote-kick, no slot-locking, no avoid list. `!report` is the only
//      outlet and all it does is notify admins.
//   2. **One line of output per command.** A chatty bot in a ten-person lobby is
//      worse than no bot.
//
// Commands are matched case-insensitively on the first whitespace-delimited
// token. Anything that isn't a known command is ignored silently — players talk
// to each other in here.

import { CHANGEABLE_SETTINGS, InhouseStore, LOBBY_CAPACITY, formatSettings, logger, parseSettingCommand } from '@dota2inhouse/core';
import type { CommandTier, InhouseGame, ResolvedSettings, SlotCounts } from '@dota2inhouse/core';
import { captains, coin, formatRecord, roll, wisdom, type CommunityRecord } from './fun.js';
// ─── Context and hooks ───────────────────────────────────────────────────────

export interface CommandContext {
  game: InhouseGame;
  /** Steam32 of whoever typed the command. */
  steamId32: string;
  playerName: string;
  /** Arguments after the command word, already split on whitespace. */
  args: string[];
  /** Everything after the command word, unsplit — for reasons and names. */
  rest: string;
}

/**
 * Everything the router needs from the outside world. Keeping these as hooks
 * rather than concrete dependencies is what lets the whole command surface be
 * unit-tested without a Steam connection.
 */
export interface CommandHooks {
  /** Send one line to lobby chat. */
  reply: (message: string) => Promise<void>;

  /** Remove a player from the Dota lobby. Admin paths only. */
  kick: (steamId32: string) => Promise<void>;

  /** Begin the abortable pre-launch countdown. */
  startCountdown: (opts: { force: boolean; byName: string }) => Promise<void>;
  /** Abort a running countdown. Returns false when nothing was running. */
  cancelCountdown: () => boolean;
  /** True while a countdown is in flight. */
  countdownRunning: () => boolean;

  /** Persist a settings patch and re-apply it to the live lobby. */
  applySettings: (patch: Partial<ResolvedSettings>) => Promise<void>;

  /** Publish the game to the server. Returns a player-facing outcome message. */
  publish: (bySteamId32: string) => Promise<{ ok: boolean; message: string }>;

  setLocked: (locked: boolean) => Promise<void>;

  /** Hand initiator rights to another player in the lobby. */
  transferHost: (toSteamId32: string, toName: string) => Promise<void>;

  /** Is this Steam ID an inhouse admin? */
  isAdmin: (steamId32: string) => Promise<boolean>;

  /** Generate (or re-use) a one-time link code for this Steam ID. */
  issueLinkCode: (steamId32: string, playerName: string) => Promise<string>;

  /**
   * Ask a Discord user to confirm linking this Steam account to theirs.
   *
   * Resolution and the confirmation DM happen in the Discord gateway — the
   * worker has no Discord connection — so this only queues the request and
   * returns the line to print in lobby chat.
   */
  requestDiscordLink: (
    steamId32: string,
    playerName: string,
    discordQuery: string
  ) => Promise<{ message: string }>;

  /**
   * Disconnect this Steam account from whatever Discord profile holds it.
   *
   * Takes no target: you can only unlink the account you are sitting in the
   * lobby with, which is what makes it safe to hand to everyone.
   */
  unlinkSteam: (steamId32: string, playerName: string) => Promise<{ message: string }>;

  /** Route a player report to admins. Does nothing else, by design. */
  fileReport: (input: {
    reporterSteamId32: string;
    reporterName: string;
    subjectSteamId32: string | null;
    subjectName: string;
    reason: string;
  }) => Promise<void>;

  /** Open a moderation record. Admin paths only. */
  banPlayer: (input: {
    subjectSteamId32: string;
    subjectName: string;
    adminSteamId32: string;
    reason: string;
  }) => Promise<{ message: string }>;

  /** Attendance summary for `!stats`. Never performance. */
  statsFor: (steamId32: string) => Promise<{
    gamesPlayed: number;
    nightsPlayed: number;
    distinctTeammates: number;
    gamesPublished: number;
    linked: boolean;
  }>;

  /** The community record `!record` prints. */
  communityRecord: () => Promise<CommunityRecord | null>;

  /** URL of the previous finished match page, for `!lastgame`. */
  lastGameUrl: () => Promise<string | null>;

  /** Base URL of the website, used in link instructions. */
  siteUrl: string;
}

// ─── Rate limiting ───────────────────────────────────────────────────────────

/**
 * Per-Steam-ID token bucket. Prevents one player spamming `!roll` from burying
 * the conversation, and prevents a scripted client from flooding the GC.
 */
class RateLimiter {
  private buckets = new Map<string, number[]>();

  constructor(
    private maxPerWindow: number,
    private windowMs: number
  ) {}

  /** Returns true when the caller is allowed to proceed. */
  allow(key: string): boolean {
    const nowMs = Date.now();
    const recent = (this.buckets.get(key) ?? []).filter((t) => nowMs - t < this.windowMs);

    if (recent.length >= this.maxPerWindow) {
      this.buckets.set(key, recent);
      return false;
    }
    recent.push(nowMs);
    this.buckets.set(key, recent);
    return true;
  }

  reset(): void {
    this.buckets.clear();
  }
}

// ─── Router ──────────────────────────────────────────────────────────────────

type Handler = (ctx: CommandContext) => Promise<void>;

interface CommandSpec {
  tier: CommandTier;
  handler: Handler;
  /** Shown by `!help`. Omit to hide the command from the list. */
  help?: string;
}

export class LobbyCommandRouter {
  private limiter = new RateLimiter(6, 60_000);
  /** Rate limiter for the noisier fun commands, which get a tighter budget. */
  private funLimiter = new RateLimiter(3, 60_000);
  private commands = new Map<string, CommandSpec>();

  constructor(
    private store: InhouseStore,
    private hooks: CommandHooks
  ) {
    this.register();
  }

  /** Clear per-game state. Call when a session ends. */
  reset(): void {
    this.limiter.reset();
    this.funLimiter.reset();
  }

  /**
   * Handle one chat message.
   * Returns true when the message was a command the router consumed.
   */
  async handle(game: InhouseGame, steamId32: string, playerName: string, message: string): Promise<boolean> {
    const trimmed = message.trim();
    if (!trimmed.startsWith('!')) return false;

    const [word, ...args] = trimmed.slice(1).split(/\s+/);
    const key = word.toLowerCase();
    const spec = this.commands.get(key);
    if (!spec) return false;

    const rest = trimmed.slice(1 + word.length).trim();
    const ctx: CommandContext = { game, steamId32, playerName, args, rest };

    // Permission check before rate limiting, so a non-initiator spamming
    // `!publish` burns their own budget rather than getting a free retry.
    if (!(await this.permitted(spec.tier, ctx))) {
      // Silent for admin commands: revealing that `!ban` exists to everyone who
      // guesses it invites experimentation. Initiator commands do explain
      // themselves, because a normal player typing `!publish` in a game they
      // don't host has made an honest mistake.
      if (spec.tier === 'initiator') {
        await this.hooks.reply(`Only the host can use !${key}.`);
      }
      return true;
    }

    const limiter = FUN_COMMANDS.has(key) ? this.funLimiter : this.limiter;
    if (!limiter.allow(steamId32)) {
      logger.debug(`Rate-limited !${key} from ${steamId32}`);
      return true;
    }

    try {
      await spec.handler(ctx);
    } catch (error) {
      logger.error(`Command !${key} from ${steamId32} failed`, error);
      await this.hooks.reply(`!${key} failed — try again in a moment.`).catch(() => undefined);
    }
    return true;
  }

  private async permitted(tier: CommandTier, ctx: CommandContext): Promise<boolean> {
    if (tier === 'everyone') return true;
    // Admins can always use initiator commands — they're salvaging a night, not
    // taking someone's game away.
    if (await this.hooks.isAdmin(ctx.steamId32)) return true;
    if (tier === 'admin') return false;
    return ctx.game.initiatorSteamId32 === ctx.steamId32;
  }

  // ─── Registration ────────────────────────────────────────────────────────

  private add(name: string, spec: CommandSpec, ...aliases: string[]): void {
    this.commands.set(name, spec);
    for (const alias of aliases) this.commands.set(alias, spec);
  }

  private register(): void {
    // ── Everyone ──
    this.add('status', { tier: 'everyone', help: '!status', handler: (c) => this.status(c) });
    this.add('start', { tier: 'everyone', help: '!start', handler: (c) => this.start(c) });
    this.add('cancel', { tier: 'everyone', help: '!cancel', handler: (c) => this.cancel(c) });
    this.add('link', { tier: 'everyone', help: '!link [discord name]', handler: (c) => this.link(c) });
    this.add('unlink', { tier: 'everyone', help: '!unlink', handler: (c) => this.unlink(c) });
    this.add('stats', { tier: 'everyone', help: '!stats', handler: (c) => this.stats(c) });
    this.add('report', { tier: 'everyone', help: '!report <name>', handler: (c) => this.report(c) });
    this.add('help', { tier: 'everyone', help: '!help', handler: (c) => this.help(c) });

    // ── Initiator ──
    this.add('publish', { tier: 'initiator', help: '!publish', handler: (c) => this.publish(c) });
    this.add('settings', { tier: 'initiator', help: '!settings', handler: (c) => this.settings(c) });
    this.add('lock', { tier: 'initiator', help: '!lock', handler: (c) => this.setLock(c, true) });
    this.add('unlock', { tier: 'initiator', help: '!unlock', handler: (c) => this.setLock(c, false) });
    this.add('host', { tier: 'initiator', help: '!host <name>', handler: (c) => this.host(c) });
    for (const key of CHANGEABLE_SETTINGS) {
      this.add(key, { tier: 'initiator', handler: (c) => this.setting(key, c) });
    }

    // ── Admin ── (deliberately absent from !help)
    this.add('kick', { tier: 'admin', handler: (c) => this.kick(c) });
    this.add('ban', { tier: 'admin', handler: (c) => this.ban(c) });

    // ── Fun ──
    this.add('roll', { tier: 'everyone', handler: (c) => this.hooks.reply(roll(c.playerName, c.args[0])) });
    this.add('coin', { tier: 'everyone', handler: (c) => this.hooks.reply(coin(c.playerName)) });
    this.add('captains', { tier: 'everyone', handler: (c) => this.captains(c) });
    this.add('wisdom', { tier: 'everyone', handler: () => this.hooks.reply(wisdom()) });
    this.add('record', { tier: 'everyone', handler: () => this.record() });
    this.add('lastgame', { tier: 'everyone', handler: () => this.lastGame() });
  }

  // ─── Handlers: everyone ──────────────────────────────────────────────────

  private async status(ctx: CommandContext): Promise<void> {
    const slots = await this.store.getSlots(ctx.game.id);
    await this.hooks.reply(formatStatus(slots, ctx.game));
  }

  private async start(ctx: CommandContext): Promise<void> {
    // `!start force` is admin-only, for 5v4 tests and salvaging a night that's
    // one player short.
    const wantsForce = ctx.args[0]?.toLowerCase() === 'force';
    if (wantsForce && !(await this.hooks.isAdmin(ctx.steamId32))) {
      await this.hooks.reply('Only admins can force a start.');
      return;
    }

    if (this.hooks.countdownRunning()) {
      await this.hooks.reply('Already starting — !cancel to abort.');
      return;
    }

    const slots = await this.store.getSlots(ctx.game.id);

    if (!wantsForce) {
      // The initiator has no privilege here: whoever's present and ready can
      // call it (§7.2). But the ten must actually be present — reservations
      // don't count, because a reservation isn't a player.
      if (!slots.ready) {
        const missing = LOBBY_CAPACITY - slots.inLobby.length;
        await this.hooks.reply(`Need ${missing} more in the lobby before !start.`);
        return;
      }
      // Anyone in the lobby may start, but only someone in the lobby.
      if (!slots.inLobby.includes(ctx.steamId32)) {
        await this.hooks.reply('Join the lobby first, then !start.');
        return;
      }
    }

    // Players seat themselves. The bot deliberately does not assign teams: it
    // has no fairness rating and no opinion about who should play with whom,
    // and the Game Coordinator gives no way to seat another player anyway.
    const balanced = slots.radiant.length === 5 && slots.dire.length === 5;
    if (!wantsForce && !balanced) {
      await this.hooks.reply(
        `Teams are ${slots.radiant.length}-${slots.dire.length} ` +
          `(${slots.unassigned.length} unassigned). Pick your sides, then !start.`
      );
      return;
    }

    await this.hooks.startCountdown({ force: wantsForce, byName: ctx.playerName });
  }

  private async cancel(ctx: CommandContext): Promise<void> {
    const stopped = this.hooks.cancelCountdown();
    if (stopped) await this.hooks.reply(`Start aborted by ${ctx.playerName}.`);
  }

  /**
   * Connect a Steam account to a Discord one, from inside the lobby.
   *
   * Catches people at the moment they're already sitting in a lobby thinking
   * about inhouses, which beats asking during onboarding (§3). Two forms,
   * because most players never touch Discord or the website at all:
   *
   *   !link                  → one-time code to type on the website
   *   !link <discord name>   → a confirmation DM to that Discord user
   *
   * The named form is the easy one and the one people will actually use. It is
   * safe because it is **claim, not assignment**: typing someone's name only
   * asks them, and nothing happens until they press Confirm in their own DMs.
   * Without that, `!link <victim>` would let anyone attach their Steam account
   * to somebody else's profile and inherit their history.
   */
  private async link(ctx: CommandContext): Promise<void> {
    if (ctx.rest) {
      const outcome = await this.hooks.requestDiscordLink(ctx.steamId32, ctx.playerName, ctx.rest);
      await this.hooks.reply(outcome.message);
      return;
    }

    const code = await this.hooks.issueLinkCode(ctx.steamId32, ctx.playerName);
    await this.hooks.reply(
      `${ctx.playerName}: type !link <your discord name>, or go to ${this.hooks.siteUrl}/link and enter ${code}`
    );
  }

  /**
   * Correct a mistaken link.
   *
   * Deliberately takes no argument: the bot already knows which Steam account
   * typed this, so you can only ever unlink your own. That makes it safe for
   * everyone to use, needs no admin, and needs no confirmation — it is
   * immediately reversible with `!link` again.
   */
  private async unlink(ctx: CommandContext): Promise<void> {
    const result = await this.hooks.unlinkSteam(ctx.steamId32, ctx.playerName);
    await this.hooks.reply(result.message);
  }

  private async stats(ctx: CommandContext): Promise<void> {
    const s = await this.hooks.statsFor(ctx.steamId32);
    if (!s.linked && s.gamesPlayed === 0) {
      await this.hooks.reply(`${ctx.playerName}: no games recorded yet. !link to connect your account.`);
      return;
    }
    // Attendance only. Never performance — anything you rank, people optimise.
    await this.hooks.reply(
      `${ctx.playerName}: ${s.gamesPlayed} games · ${s.nightsPlayed} nights · ` +
        `${s.distinctTeammates} teammates · ${s.gamesPublished} opened to the server`
    );
  }

  private async report(ctx: CommandContext): Promise<void> {
    if (!ctx.rest) {
      await this.hooks.reply('Usage: !report <name> [reason]');
      return;
    }

    const members = await this.store.listMemberships(ctx.game.id, true);
    const match = resolveByName(members, ctx.rest);

    await this.hooks.fileReport({
      reporterSteamId32: ctx.steamId32,
      reporterName: ctx.playerName,
      subjectSteamId32: match?.steamId32 ?? null,
      subjectName: match?.playerName ?? ctx.rest,
      reason: ctx.rest,
    });

    // Confirms receipt and nothing else. No immediate effect, and deliberately
    // no public indication of who was reported.
    await this.hooks.reply(`Thanks ${ctx.playerName} — admins have been notified.`);
  }

  private async help(ctx: CommandContext): Promise<void> {
    if (ctx.args[0]?.toLowerCase() === 'settings') {
      await this.hooks.reply(`Host can change: ${CHANGEABLE_SETTINGS.map((s) => `!${s}`).join(' ')} · !settings to view`);
      return;
    }

    // Genuinely short. The full list lives on the website.
    const isHost = ctx.game.initiatorSteamId32 === ctx.steamId32;
    const base = '!status !start !stats !link !unlink !report';
    await this.hooks.reply(isHost ? `${base} · host: !publish !settings !lock !host` : base);
  }

  // ─── Handlers: initiator ─────────────────────────────────────────────────

  private async publish(ctx: CommandContext): Promise<void> {
    // The most important command in the list — the host is sitting in Dota,
    // not staring at Discord (§6).
    const result = await this.hooks.publish(ctx.steamId32);
    await this.hooks.reply(result.message);
  }

  private async settings(ctx: CommandContext): Promise<void> {
    await this.hooks.reply(formatSettings(ctx.game.settings));
  }

  private async setting(key: string, ctx: CommandContext): Promise<void> {
    if (ctx.game.state !== 'open' && ctx.game.state !== 'draft') {
      await this.hooks.reply('Settings are locked once the game is starting.');
      return;
    }

    const change = parseSettingCommand(key, ctx.rest);
    if (!change.ok || !change.patch) {
      await this.hooks.reply(change.message);
      return;
    }

    await this.hooks.applySettings(change.patch);
    await this.hooks.reply(change.message);
  }

  private async setLock(ctx: CommandContext, locked: boolean): Promise<void> {
    await this.hooks.setLocked(locked);
    await this.hooks.reply(locked ? 'Lobby locked — no new arrivals.' : 'Lobby unlocked.');
  }

  private async host(ctx: CommandContext): Promise<void> {
    if (!ctx.rest) {
      await this.hooks.reply('Usage: !host <name>');
      return;
    }

    const members = await this.store.listMemberships(ctx.game.id, true);
    const match = resolveByName(members, ctx.rest);
    if (!match) {
      await this.hooks.reply(`No player matching "${ctx.rest}" in the lobby.`);
      return;
    }
    if (match.steamId32 === ctx.steamId32) {
      await this.hooks.reply('You already host this game.');
      return;
    }

    await this.hooks.transferHost(match.steamId32, match.playerName ?? match.steamId32);
    await this.hooks.reply(`${match.playerName ?? 'Player'} is now the host.`);
  }

  // ─── Handlers: admin ─────────────────────────────────────────────────────

  private async kick(ctx: CommandContext): Promise<void> {
    if (!ctx.rest) {
      await this.hooks.reply('Usage: !kick <name>');
      return;
    }

    const members = await this.store.listMemberships(ctx.game.id, true);
    const match = resolveByName(members, ctx.rest);
    if (!match) {
      await this.hooks.reply(`No player matching "${ctx.rest}" in the lobby.`);
      return;
    }

    await this.hooks.kick(match.steamId32);
    await this.hooks.reply(`${match.playerName ?? 'Player'} removed.`);
  }

  private async ban(ctx: CommandContext): Promise<void> {
    if (!ctx.rest) {
      await this.hooks.reply('Usage: !ban <name> [reason]');
      return;
    }

    const members = await this.store.listMemberships(ctx.game.id, false);
    const match = resolveByName(members, ctx.rest);
    if (!match) {
      await this.hooks.reply(`No player matching "${ctx.rest}" in this game.`);
      return;
    }

    // Kick first: the ban record can be edited on the website afterward, but a
    // griefer still in the lobby is an ongoing problem.
    await this.hooks.kick(match.steamId32);

    const result = await this.hooks.banPlayer({
      subjectSteamId32: match.steamId32,
      subjectName: match.playerName ?? match.steamId32,
      adminSteamId32: ctx.steamId32,
      reason: stripLeadingName(ctx.rest, match.playerName) || 'No reason given',
    });
    await this.hooks.reply(result.message);
  }

  // ─── Handlers: fun ───────────────────────────────────────────────────────

  private async captains(ctx: CommandContext): Promise<void> {
    const members = await this.store.listMemberships(ctx.game.id, true);
    await this.hooks.reply(captains(members.map((m) => m.playerName ?? m.steamId32)));
  }

  private async record(): Promise<void> {
    await this.hooks.reply(formatRecord(await this.hooks.communityRecord()));
  }

  private async lastGame(): Promise<void> {
    const url = await this.hooks.lastGameUrl();
    await this.hooks.reply(url ? `Previous game: ${url}` : 'No previous game on record yet.');
  }
}

/** Commands on the tighter rate-limit budget. */
const FUN_COMMANDS = new Set(['roll', 'coin', 'captains', 'wisdom', 'record', 'lastgame']);

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** `!status` output: `8/10 — need 2. 1 slot reserved (2:14 left).` */
export function formatStatus(slots: SlotCounts, game: InhouseGame): string {
  const present = slots.inLobby.length;

  if (present >= LOBBY_CAPACITY) {
    const seating =
      slots.radiant.length === 5 && slots.dire.length === 5
        ? 'teams are set — !start'
        : `teams ${slots.radiant.length}-${slots.dire.length} — pick your sides`;
    return `${present}/${LOBBY_CAPACITY} — ${seating}`;
  }

  const parts = [`${present}/${LOBBY_CAPACITY} — need ${LOBBY_CAPACITY - present}.`];

  if (slots.pendingReservations.length) {
    const soonest = slots.pendingReservations
      .map((r) => Date.parse(r.expiresAt) - Date.now())
      .sort((a, b) => a - b)[0];
    parts.push(
      `${slots.pendingReservations.length} reserved (${formatCountdown(soonest)} left).`
    );
  }
  if (game.locked) parts.push('Lobby is locked.');
  if (!game.published) parts.push('Not published — !publish to open it up.');

  return parts.join(' ');
}

export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * Resolve a typed name to a lobby member.
 *
 * Exact match wins, then case-insensitive exact, then unique prefix, then
 * unique substring. Ambiguous input resolves to nothing rather than guessing —
 * kicking or banning the wrong person because two names share a prefix is a
 * much worse failure than making an admin type more characters.
 */
export function resolveByName<T extends { steamId32: string; playerName: string | null }>(
  members: T[],
  input: string
): T | null {
  const query = input.trim();
  if (!query) return null;

  // Allow targeting by raw Steam32, which always works even for odd names.
  const byId = members.find((m) => m.steamId32 === query);
  if (byId) return byId;

  const named = members.filter((m) => m.playerName);
  const lower = query.toLowerCase();
  // Take the first word only, so `!ban Someone being a griefer` still resolves.
  const firstWord = lower.split(/\s+/)[0];

  const exact = named.filter((m) => m.playerName === query);
  if (exact.length === 1) return exact[0];

  for (const candidate of [lower, firstWord]) {
    const ci = named.filter((m) => m.playerName!.toLowerCase() === candidate);
    if (ci.length === 1) return ci[0];

    const prefix = named.filter((m) => m.playerName!.toLowerCase().startsWith(candidate));
    if (prefix.length === 1) return prefix[0];

    const substring = named.filter((m) => m.playerName!.toLowerCase().includes(candidate));
    if (substring.length === 1) return substring[0];
  }

  return null;
}

/** Strip a resolved player name off the front of a `!ban`/`!report` argument. */
function stripLeadingName(rest: string, playerName: string | null): string {
  if (!playerName) return rest.split(/\s+/).slice(1).join(' ').trim();
  const lower = rest.toLowerCase();
  if (lower.startsWith(playerName.toLowerCase())) {
    return rest.slice(playerName.length).trim();
  }
  return rest.split(/\s+/).slice(1).join(' ').trim();
}
