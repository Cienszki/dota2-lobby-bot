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

**Immortal Draft is the intended mechanism and is not wired up.**
`settings.immortalDraft` is stored, shown by `!settings` and settable with
`!immortal on`, but it never reaches the GC: the protobuf schema bundled with
`dota2@6.2.0` has no field for it. Verified — no `immortal` anywhere in the
shipped `.proto` files, and `CMsgPracticeLobbySetDetails` has no matching field.
Enabling it requires an updated schema and verification against a live GC.

### A related trap: silently dropped lobby options

node-dota2 filters lobby options through a hard-coded whitelist
(`Dota2._lobbyOptions`) and **silently discards anything absent from it** — no
error, no warning. Several fields that exist in `CMsgPracticeLobbySetDetails`
are missing from that whitelist and must be patched in at startup, which
`dota-client.ts` now does for `selection_priority_rules`, `visibility`,
`intro_mode` and `lan`.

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
