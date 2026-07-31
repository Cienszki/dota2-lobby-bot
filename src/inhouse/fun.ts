// src/inhouse/fun.ts
// The "cheap to build, disproportionately liked" command set (§7.3).
//
// Every response is one line. A chatty bot in a ten-person lobby is worse than
// no bot, so nothing here ever sends two messages or a multi-line block.

/** Random element. Callers never need a seeded variant — these are all cosmetic. */
function pick<T>(items: readonly T[]): T {
  return items[Math.floor(Math.random() * items.length)];
}

// ─── !wisdom ─────────────────────────────────────────────────────────────────

/**
 * Dota voice lines. Kept self-deprecating or neutral on purpose — nothing here
 * should read as an insult aimed at whoever typed the command.
 */
export const WISDOM_LINES: readonly string[] = [
  'It has been foretold.',
  'Ha ha! Made you look.',
  'Denied!',
  'That was a bad idea.',
  'Somebody had to do it.',
  'The cycle of life continues.',
  'I did that on purpose.',
  'Everything dies. I am just very good at scheduling.',
  'Never underestimate the power of a good courier.',
  'Selemene has no power here.',
  'A little bird told me you were coming.',
  'You are not prepared. Nobody ever is.',
  'Victory is temporary. The replay is forever.',
  'I have seen this timeline. It goes poorly.',
  'Pain is temporary. Buyback is not.',
  'Ah, the sweet smell of a lost lane.',
  'Wards win games. Nobody buys wards.',
  'The ancients were also on a losing streak once.',
  'This is fine.',
  'Hold on, I am reading the guide.',
];

export function wisdom(): string {
  return pick(WISDOM_LINES);
}

// ─── !roll / !coin ───────────────────────────────────────────────────────────

/** `!roll` with no argument rolls 1-100; `!roll 6` rolls 1-6. */
export function roll(playerName: string, arg?: string): string {
  const max = arg && Number.isFinite(Number(arg)) ? Math.floor(Number(arg)) : 100;
  if (max < 2 || max > 1_000_000) {
    return `${playerName}: roll a number between 2 and 1000000.`;
  }
  return `${playerName} rolled ${Math.floor(Math.random() * max) + 1} (1-${max}).`;
}

export function coin(playerName: string): string {
  return `${playerName} flipped ${Math.random() < 0.5 ? 'HEADS' : 'TAILS'}.`;
}

// ─── !captains ───────────────────────────────────────────────────────────────

/**
 * Pick two random captains from whoever is in the lobby.
 * Purely ceremonial — it grants no powers, since no normal player may hold
 * power over another (§2).
 */
export function captains(names: string[]): string {
  const usable = names.filter(Boolean);
  if (usable.length < 2) return 'Need at least 2 players in the lobby for captains.';

  const shuffled = [...usable].sort(() => Math.random() - 0.5);
  return `Captains: ${shuffled[0]} and ${shuffled[1]}.`;
}

// ─── !record ─────────────────────────────────────────────────────────────────

export interface CommunityRecord {
  label: string;
  value: string;
  when: string | null;
}

/**
 * A silly community stat. The pool is intentionally about the community as a
 * whole, never an individual ranking — server-wide counters carry no
 * competitive charge and build real belonging (§10).
 */
export function formatRecord(record: CommunityRecord | null): string {
  if (!record) return 'No records yet — play some games and I will start keeping score.';
  return record.when
    ? `${record.label}: ${record.value} (${record.when}).`
    : `${record.label}: ${record.value}.`;
}

// ─── Silly awards (§10) ──────────────────────────────────────────────────────

/**
 * Award definitions, evaluated against OpenDota's parsed match data.
 *
 * Hard rule: **never awarded for good play.** Every entry here is either
 * self-deprecating or neutral. The pool is large and rotating so nobody can
 * farm one, and `selectAwards` never emits the same award twice in a match.
 *
 * `extract` returns the metric value for a player, or null when the data isn't
 * present (OpenDota only fills many of these once the replay is parsed).
 */
export interface AwardDefinition {
  id: string;
  emoji: string;
  /** Higher value wins the award, unless `lowest` is set. */
  lowest?: boolean;
  /** Ignore candidates below this value, so nobody "wins" with a 0. */
  minimum: number;
  extract: (player: Record<string, unknown>) => number | null;
  render: (name: string, value: number) => string;
}

const n = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

const mmss = (seconds: number): string => {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
};

export const AWARDS: readonly AwardDefinition[] = [
  {
    id: 'couriers_lost',
    emoji: '🐔',
    minimum: 1,
    extract: (p) => n(p.courier_kills_received) ?? n(p.courier_lost),
    render: (name, v) => `🐔  ${name} lost ${v} courier${v === 1 ? '' : 's'}`,
  },
  {
    id: 'time_dead',
    emoji: '⏰',
    minimum: 300,
    extract: (p) => n(p.life_state_dead),
    render: (name, v) => `⏰  ${name} spent ${mmss(v)} dead`,
  },
  {
    id: 'tangos_wasted',
    emoji: '🥭',
    minimum: 10,
    extract: (p) => {
      const bought = n((p.purchase as Record<string, unknown> | undefined)?.tango);
      return bought;
    },
    render: (name, v) => `🥭  ${name} bought ${v} tangos`,
  },
  {
    id: 'roshan_death',
    emoji: '🐗',
    minimum: 1,
    extract: (p) => n((p.killed_by as Record<string, unknown> | undefined)?.npc_dota_roshan),
    render: (name, v) => `🐗  ${name} died to Roshan${v > 1 ? ` ${v} times` : ''}`,
  },
  {
    id: 'creep_death',
    emoji: '🩸',
    minimum: 1,
    extract: (p) => {
      const killedBy = (p.killed_by as Record<string, number> | undefined) ?? {};
      return Object.entries(killedBy)
        .filter(([k]) => k.includes('creep') || k.includes('neutral'))
        .reduce((sum, [, v]) => sum + (n(v) ?? 0), 0) || null;
    },
    render: (name, v) => `🩸  ${name} was killed by creeps ${v} time${v === 1 ? '' : 's'}`,
  },
  {
    id: 'buybacks',
    emoji: '💸',
    minimum: 2,
    extract: (p) => n(p.buyback_count),
    render: (name, v) => `💸  ${name} bought back ${v} times`,
  },
  {
    id: 'smallest_net_worth',
    emoji: '🪙',
    lowest: true,
    minimum: 0,
    extract: (p) => n(p.total_gold) ?? n(p.net_worth),
    render: (name, v) => `🪙  ${name} finished on ${v.toLocaleString('en-US')} net worth`,
  },
  {
    id: 'fewest_tps',
    emoji: '🚶',
    lowest: true,
    minimum: 0,
    extract: (p) => n((p.item_uses as Record<string, unknown> | undefined)?.tpscroll),
    render: (name, v) => `🚶  ${name} used ${v} TP scroll${v === 1 ? '' : 's'} the whole game`,
  },
  {
    id: 'runes_missed',
    emoji: '💧',
    lowest: true,
    minimum: 0,
    extract: (p) => n(p.rune_pickups),
    render: (name, v) => `💧  ${name} picked up ${v} runes all game`,
  },
  {
    id: 'wards_zero',
    emoji: '👁️',
    lowest: true,
    minimum: 0,
    extract: (p) => n(p.obs_placed),
    render: (name, v) => `👁️  ${name} placed ${v} observer wards`,
  },
  {
    id: 'denies',
    emoji: '🪓',
    minimum: 20,
    extract: (p) => n(p.denies),
    render: (name, v) => `🪓  ${name} denied ${v} creeps and still lost lane`,
  },
  {
    id: 'stuns',
    emoji: '🌀',
    minimum: 60,
    extract: (p) => n(p.stuns),
    render: (name, v) => `🌀  ${name} stunned things for ${Math.round(v)} seconds total`,
  },
];

export interface Award {
  id: string;
  steamId32: string;
  text: string;
}

/**
 * Pick up to `limit` awards for a finished match.
 *
 * Each award goes to at most one player and each player wins at most one award,
 * so a single dominant performance can't sweep the recap. Award order is
 * randomised so the same ones don't always appear first.
 */
export function selectAwards(
  players: Array<{ steamId32: string; name: string; data: Record<string, unknown> }>,
  limit = 4
): Award[] {
  const shuffledAwards = [...AWARDS].sort(() => Math.random() - 0.5);
  const usedPlayers = new Set<string>();
  const out: Award[] = [];

  for (const award of shuffledAwards) {
    if (out.length >= limit) break;

    const candidates = players
      .filter((p) => !usedPlayers.has(p.steamId32))
      .map((p) => ({ player: p, value: award.extract(p.data) }))
      .filter((c): c is { player: (typeof players)[number]; value: number } => c.value !== null)
      .filter((c) => (award.lowest ? c.value >= award.minimum : c.value >= award.minimum));

    if (!candidates.length) continue;

    candidates.sort((a, b) => (award.lowest ? a.value - b.value : b.value - a.value));
    const winner = candidates[0];

    usedPlayers.add(winner.player.steamId32);
    out.push({
      id: award.id,
      steamId32: winner.player.steamId32,
      text: award.render(winner.player.name, winner.value),
    });
  }

  return out;
}
