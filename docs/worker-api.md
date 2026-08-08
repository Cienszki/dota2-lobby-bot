# Worker command & event contract

The lobby worker is an executor behind a queue. It never decides anything about
a game; it opens lobbies, moves players, sends chat, and reports what the Dota 2
Game Coordinator told it.

- **Commands** — `botCommands/{botAccountId}/queue/{commandId}`, polled every 2s.
  Documents are `{ botAccountId, command, status, createdAt }` with `status`
  moving `pending → processing → completed | failed`. Commands older than 5
  minutes are marked expired and skipped.
- **Events** — `botEvents/{eventId}`, `{ botAccountId, event, processed, createdAt }`.

Two consumers read `botEvents`, and they use different flags:

| Consumer | Filter | Marks |
|---|---|---|
| Next.js orchestrator (tournaments) | `processed == false` | `processed` |
| Discord gateway (inhouses) | `createdAt >= …`, `event.type` starts with `inhouse_` | `discordHandledAt` |

They use separate fields on purpose. Sharing `processed` would mean whichever
consumer got there first silently starved the other.

---

## Inhouse commands

### `create_inhouse_lobby`

```jsonc
{ "type": "create_inhouse_lobby",
  "gameId": "abc123",
  "lobbyName": "inhouse-412",     // optional, defaults to inhouse-{gameNumber}
  "lobbyPassword": "1234" }       // optional, defaults to a random 4-digit code
```

Reads settings from the game document, opens the Dota lobby, writes
`dotaLobbyId` / `lobbyName` / `lobbyPassword` back, moves the game to `open`,
and attaches an `InhouseSession`.

Crucially it does **not** call `setSessionTeams`, so the tournament auto-kick
guard stays off and anyone with the password can walk in. Bans are enforced
per-player by `BanGuard` instead.

Warns loudly if `leagueId` is 0: the game still runs, but the match won't be
publicly retrievable, so attendance, match pages and awards will all be empty.

### `end_inhouse_session`

```jsonc
{ "type": "end_inhouse_session", "gameId": "abc123" }
```

Stops the session, leaves the lobby. The caller releases the account lease.

### `ingest_match_result`

```jsonc
{ "type": "ingest_match_result", "gameId": "abc123", "dotaMatchId": 8123456789 }
```

Writes `dotaMatchId` to the game document and re-pokes the website's
match-finished webhook. Returns immediately.

**The worker no longer ingests results itself.** The website owns ingestion —
it resolves the match from OpenDota, writes the attendance ledger, bumps the
player counters and requests the replay parse for the awards. Two halves writing
the same ledger inflated every player's `gamesPlayed`, because the attendance
rows are idempotent and the counters are not.

Normally unnecessary: the session does this itself at match end. This exists for
an admin re-run of a match whose result never landed.

### `invite_player`

```jsonc
{ "type": "invite_player", "gameId": "abc123", "steamId32": "123456789" }
```

Sends a GC lobby invite plus a Steam friend message with a `steam://joinlobby`
deep link. Used by the Join flow for linked players.

---

## Tournament commands (unchanged)

`create_lobby`, `invite_players`, `set_teams`, `send_chat`, `kick_player`,
`start_game`, `leave_lobby`, `shutdown` all behave exactly as they did before
inhouses existed. `create_lobby` now resolves its settings through
`resolveSettings({ mode: 'tournament' }, settings)`, which preserves the previous
defaults (Captains Mode, no reservations, no publish flow).

---

## Inhouse events

All carry `gameId` and `timestamp`.

| Event | Payload | Consumer action |
|---|---|---|
| `inhouse_lobby_created` | `dotaLobbyId`, `lobbyName`, `lobbyPassword`, `botAccountId` | Render the host panel |
| `inhouse_player_joined` | `steamId32`, `reservationConsumed` | Re-render |
| `inhouse_player_left` | `steamId32` | Re-render, backfill |
| `inhouse_lobby_ready` | `radiant[]`, `dire[]` | Enable Start |
| `inhouse_countdown_started` | `seconds`, `startedBy`, `force` | Show countdown |
| `inhouse_launch_failed` | `message` | Tell the host |
| `inhouse_match_started` | `dotaMatchId` | Flip card to live |
| `inhouse_match_ended` | `dotaMatchId` | Match is over; result is being resolved |
| `inhouse_match_finished` | `dotaMatchId`, `radiantWin`, `durationSeconds`, `awards[]`, `abandoners[]`, `attendanceCount`, `parsed` | Post the recap |
| `inhouse_game_published` | `publishedBySteamId32`, `publishedByDiscordId`, `slotsOpen` | Create the public card |
| `inhouse_publish_nudge` | `slotsOpen` | DM the host the Yes/No prompt |
| `inhouse_slots_open` | `slotsOpen`, `published`, `canPullStrangers` | Pull from the ready pool **only if published** |
| `inhouse_reservation_expired` | `discordId`, `steamId32` | DM the player |
| `inhouse_waitlist_promoted` | `discordId`, `steamId32`, `expiresAt` | DM the player |
| `inhouse_lobby_locked` / `inhouse_lobby_unlocked` | — | Re-render |
| `inhouse_settings_changed` | `settings` | Re-render |
| `inhouse_host_transferred` | `toSteamId32`, `toDiscordId` | Move the host panel |
| `inhouse_report_filed` | reporter + subject + `reason` | Post to the admin channel |
| `inhouse_link_requested` | `steamId32`, `playerName`, `discordQuery` | Resolve the Discord user and DM them a confirmation |
| `inhouse_account_unlinked` | `steamId32`, `discordId`, `gamesDetached` | Log; refresh any cached profile |
| `inhouse_ban_created` | `moderationId`, `subjectSteamId32`, `subjectDiscordId`, `identityGap`, `durationDays` | Remove the Discord role, notify |
| `inhouse_ban_enforced` | `steamId32`, `moderationId`, `reason` | Log |
| `inhouse_game_expired` | `idleMinutes` | DM the host, finalize surfaces |

`canPullStrangers` mirrors `published`. On an unpublished game the bot must not
pull strangers in — it offers the host a Publish button instead. A dropout is one
of the best moments to convert a quiet game into a public one, but that is
always the host's call.

---

## Host handover

Opening a lobby from the website needs no account, so a game can arrive with
`initiatorDiscordId: ''` and `initiatorSteamId32: null` — nobody named at all.
Only the worker sees who is actually seated, in real time, so it owns keeping a
host assigned.

**Invariant:** while the lobby is open, the host is a player occupying a
playing slot (`PLAYING_SIDES` — radiant, dire, unassigned, excluding the bot),
or there is no host. Reconciled on every GC lobby update, gated to
`open`/`ready` so a mid-match disconnect never strips a host from a launched
game.

| Trigger | Action |
|---|---|
| `initiatorSteamId32` is null — no confirmed Steam identity on file, whether that's an anonymous website open or a Discord-created game whose host never linked Steam — and a player takes a playing slot | That player becomes host, replacing whatever placeholder was there |
| The host leaves the playing set — leaves the lobby, or moves to spectator | Reassign to the longest-seated eligible player (earliest `joinedAt`) |
| Host leaves and nobody else is eligible | Host goes vacant (`initiatorSteamId32: null`, `initiatorDiscordId: ''`, `initiatorName: 'Gość'`) |

**`initiatorSteamId32 === null` is the one signal that matters — not whether
`initiatorDiscordId` happens to be set.** A Discord user who creates a lobby
without linking Steam gets exactly the same treatment as an anonymous website
open: nothing to check presence against, so the first person who actually sits
down claims the host role outright, Discord name and all. Until someone does,
nothing is written — the creator's placeholder name sticks around rather than
being prematurely blanked to `Gość`, since there's no eligible replacement yet.

A side swap (radiant ↔ dire) is never a vacancy — the host keeps the role. A
manual `!host` wins outright and is subject to the same rule once *that*
player leaves. A reconnecting former host does not get the role back —
whoever holds it keeps it.

**One remaining exception:** a host with a real `initiatorSteamId32` on file
(they created it, or a previous handover assigned them) who simply hasn't
walked into the Dota lobby yet — the first GC snapshot can show only the
bot — is not treated as a departure. Only someone who has actually been seen
on a playing slot and then stopped counts as having left. This is what stops
an ordinary Discord-created game from losing its host before they've even
joined.

On every reassignment: `inhouseGames/{id}` gets `initiatorSteamId32`,
`initiatorDiscordId`, `initiatorName`, `updatedAt`; `inhouse_host_transferred`
fires as usual. A chat announcement (`"{name} jest teraz hostem tego lobby.
Wpisz !help, aby zobaczyć komendy."`) fires 5 seconds later, so it lands after
the join chatter rather than inside it — cancelled and rescheduled on every
new assignment, so a rapid join/leave/join can't spam the lobby, and it
re-checks it's still accurate before sending.

Implementation: `reconcileHost` / `assignHost` / `vacateHost` in
[`src/inhouse/session.ts`](../src/inhouse/session.ts).

---

## Lobby chat commands

Handled entirely inside the worker by `LobbyCommandRouter`. Messages that match a
command are consumed and **not** forwarded to `botEvents`.

Rate limits are per Steam ID: 6 commands/minute generally, 3/minute for the fun
commands.

| Tier | Commands |
|---|---|
| Everyone | `!status` `!start` `!cancel` `!link [discord name]` `!unlink` `!stats` `!report` `!help` `!roll` `!coin` `!captains` `!wisdom` `!record` `!lastgame` |
| Initiator | `!publish` `!settings` `!lock` `!unlock` `!host` `!mode` `!region` `!delay` `!immortal` `!firstpick` |
| Admin | `!kick` `!ban` `!start force` |

Admin commands are absent from `!help` output, and a non-admin who guesses one
gets silence rather than a permission error.

### Team selection

The bot does **not** assign teams. It has no skill rating, no fairness score and
no shuffle — teams are decided in Dota.

Two reasons, and either alone would be sufficient:

1. **By design.** Any number describing how good a player is eventually becomes
   a ladder, which is what this community is built to avoid.
2. **By protocol.** The Game Coordinator provides no way to seat another player.
   `joinPracticeLobbyTeam` only works on yourself, and
   `practiceLobbyKickFromTeam` can only move someone *out* of a team.

So players pick their own sides in the lobby, and `!start` requires a 5/5 split
before it will launch (`!start force` bypasses it, admins only).

**Immortal Draft is now wired up, and needs confirming against a live GC.**

It looked unimplementable for a long time because searching the protobufs for
"immortal" finds nothing: Valve's internal name for the feature is **player
draft**. The field is `optional bool do_player_draft = 53` on
`CMsgPracticeLobbySetDetails`, and the schema bundled with `dota2@6.2.0` stops at
field 49 — so it was being dropped twice over, once by the missing schema field
and once by the option whitelist below.

Both are fixed: `scripts/patch-dota2-protos.mjs` adds the field from
`postinstall` (idempotent, and wire-compatible since protobuf ignores unknown
fields), and `dota-client.ts` whitelists `do_player_draft`.

**Still unverified:** whether Immortal Draft and coin-flip selection priority
(`selection_priority_rules = 1`) can be set together. The protobufs encode no
such rule — they are independent fields — so if the constraint is real it lives
in the GC or the client UI. Worth one experiment, reading `is_player_draft` back
off the resulting match each time:

1. `do_player_draft = true`, `selection_priority_rules = 0` (manual)
2. `do_player_draft = true`, `selection_priority_rules = 1` (coin flip)

The worker logs the pairing at lobby creation so the combination under test is
always in the logs. `game_mode` is worth varying too — the client only offers
the checkbox for some modes.

Until it is confirmed, players seating themselves remains the fallback, and
`!start` still requires a 5/5 split (`!start force` bypasses it, admins only).

### A related trap: silently dropped lobby options

node-dota2 filters lobby options through a hard-coded whitelist
(`Dota2._lobbyOptions`) and **silently discards anything absent from it** — no
error, no warning. Several fields that exist in `CMsgPracticeLobbySetDetails`
are missing from that whitelist and must be patched in at startup, which
`dota-client.ts` now does for `selection_priority_rules`, `visibility`,
`intro_mode`, `lan` and `do_player_draft`.

`visibility` was being dropped before this was found, meaning every lobby was
created public rather than unlisted. If you add a lobby option and it appears to
do nothing, check the whitelist first.

## Slot accounting

```
in_lobby   = { unassigned ∪ radiant ∪ dire }, excluding the bot
committed  = |in_lobby| + |{ active reservations whose owner is not already here }|
slots_open = 10 - committed
```

"Not already here" is checked two ways: by Steam ID, and by Discord ID via the
membership records. The second matters because people have several Steam
accounts — someone can reserve from Discord on their main and walk in on a
smurf, and without the Discord-ID check their reservation keeps counting and the
lobby looks full one player early.

`ready` means **ten humans physically present**. Reservations never satisfy it —
a reservation is not a player.

The bot is excluded two ways: it is parked in the broadcaster slot, and its
Steam32 is filtered out of every count. The filter is the real guarantee; the
broadcaster slot just keeps the lobby UI honest for the ten humans looking at it.

### Race safety

`createReservation` runs inside a Firestore transaction that re-reads the game
document and both sub-collections, then re-checks `committed < 10` before
writing. Three people clicking Join at 9/10 is a daily occurrence, and
overbooking produces exactly the experience — showing up to a full lobby — that
reservations exist to prevent.
