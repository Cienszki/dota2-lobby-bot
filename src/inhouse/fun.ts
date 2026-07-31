// src/inhouse/fun.ts
// The "cheap to build, disproportionately liked" lobby chat commands (§7.3).
//
// Worker-only: these exist to be typed into a Dota lobby and answered in one
// line. A chatty bot in a ten-person lobby is worse than no bot, so nothing
// here ever sends two messages or a multi-line block.
//
// The silly *awards* are a different thing and live in the shared package
// (`@dota2inhouse/core` -> awards.ts), because the website renders them too.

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

