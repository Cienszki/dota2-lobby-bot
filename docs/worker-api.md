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

Starts OpenDota ingestion. Returns immediately — ingestion is an
eventually-consistent job with retries, not a synchronous call.

Normally unnecessary: the session starts ingestion itself when the match
launches. This exists for manual re-runs.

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
| `inhouse_ban_created` | `moderationId`, `subjectSteamId32`, `subjectDiscordId`, `identityGap`, `durationDays` | Remove the Discord role, notify |
| `inhouse_ban_enforced` | `steamId32`, `moderationId`, `reason` | Log |
| `inhouse_game_expired` | `idleMinutes` | DM the host, finalize surfaces |

`canPullStrangers` mirrors `published`. On an unpublished game the bot must not
pull strangers in — it offers the host a Publish button instead. A dropout is one
of the best moments to convert a quiet game into a public one, but that is
always the host's call.

---

## Lobby chat commands

Handled entirely inside the worker by `LobbyCommandRouter`. Messages that match a
command are consumed and **not** forwarded to `botEvents`.

Rate limits are per Steam ID: 6 commands/minute generally, 3/minute for the fun
commands.

| Tier | Commands |
|---|---|
| Everyone | `!status` `!start` `!cancel` `!shuffle` `!link` `!stats` `!report` `!help` `!roll` `!coin` `!captains` `!wisdom` `!record` `!lastgame` |
| Initiator | `!publish` `!settings` `!lock` `!unlock` `!host` `!mode` `!region` `!delay` `!immortal` `!firstpick` |
| Admin | `!kick` `!ban` `!start force` |

Admin commands are absent from `!help` output, and a non-admin who guesses one
gets silence rather than a permission error.

### The `!shuffle` limitation

The Dota GC provides **no way to seat another player**. `joinPracticeLobbyTeam`
only works on yourself; `practiceLobbyKickFromTeam` can move someone *out* of a
team into the unassigned pool, and that is all.

So `!shuffle` announces the split in chat and clears anyone sitting on the wrong
side, leaving them to take their assigned seat. Players already on the correct
side are left alone. The chat wording asks rather than tells, because the bot
genuinely cannot move anyone.

---

## Match lifecycle signals

All three come from the Game Coordinator, not from polling.

| Signal | GC source | Meaning |
|---|---|---|
| **Match started** | `CSODOTALobby.match_id` becomes non-zero on a lobby update | The match launched. `DotaClient` emits `matchIdAssigned`. |
| *(fallback)* | `sourceTVGamesData` carries a match ID | Covers a lobby that launched without reporting a match ID. Both routes are one-shot through the same handler, so whichever wins the race fires the downstream effects exactly once. |
| **Match ended** | `practiceLobbyCleared` **with** a match ID | The game server finished and the GC tore the lobby down. This is the signal the tournament flow has always used to close out a game and open the next in a series. |
| **Lobby destroyed, nothing played** | `practiceLobbyCleared` **without** a match ID | Bot kicked, host cancelled, or timed out before launch. Must not be mistaken for a finished game. |

`DotaClient` retains the match ID until the lobby clears, so `lobbyCleared`
reports *which* match ended rather than just that something did.

### Consequence for `game_ended` (tournament flow)

`game_ended` previously always sent `dotaMatchId: 0`, leaving the orchestrator to
resolve the match itself. It now carries the real ID from the GC. The field and
its meaning are unchanged — it is simply populated. `radiantWin` and `duration`
are still placeholders, resolved by the orchestrator.

## Result ingestion (inhouse)

Two sources, different jobs:

| Source | Provides | Latency | Required? |
|---|---|---|---|
| **Steam Web API** `GetMatchDetails` | winner, duration, roster, heroes, `leaver_status` | seconds to ~2 min after match end | **Yes.** Writes the attendance ledger, player counters and balance rating. |
| **OpenDota** | couriers lost, time spent dead, tangos bought | minutes to hours, sometimes never | No. Silly awards only. |

Ingestion starts when the lobby clears. The Steam API path completes and the
game is `finished`; the OpenDota award backfill is detached and folds `awards`
into the game document whenever it turns up.

`STEAM_API_KEY` is therefore **required** for inhouses. Without it a finished
match cannot be resolved and the ledger stays empty. A missing OpenDota key
costs you a few jokes on the recap.

Ingestion is idempotent: the ledger is keyed `(gameId, steamId32)` and a
pre-check short-circuits a completed run, so a retry can't double-count anyone.

## Slot accounting

```
in_lobby   = { unassigned ∪ radiant ∪ dire }, excluding the bot
committed  = |in_lobby| + |{ active reservations whose steam_id ∉ in_lobby }|
slots_open = 10 - committed
```

The `∉ in_lobby` clause is the double-count fix: a reservation stops counting the
instant its owner walks in.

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
