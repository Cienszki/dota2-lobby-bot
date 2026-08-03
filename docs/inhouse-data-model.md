# Inhouse data model

Firestore is the shared state store between the three processes that touch an
inhouse game:

| Process | Owns | Reads |
|---|---|---|
| **Lobby worker** (`src/index.ts`) | memberships, slot snapshot, game state after creation, attendance | game document, settings, bans, players |
| **Discord gateway** (`src/discord/gateway.ts`) | game creation, publishing, reservations, waitlist, Discord message IDs | everything |
| **Website / admin panel** (separate repo) | admin defaults, moderation, recurring schedule | everything |

There is no direct RPC between them. Every interaction is a document write plus
a watcher, which is what lets any of the three restart mid-game without dropping
a lobby.

---

## Collections

### `inhouseGames/{gameId}`

The spine. One document per game, matching `InhouseGame` in
[`packages/core/src/types.ts`](../packages/core/src/types.ts).

Notable fields:

- `gameNumber` — short human-readable number (`#412`), allocated from
  `inhouseCounters/games`. This is what admins and players refer to.
- `state` — `draft → lobby_creating → open → ready → in_progress → finished`,
  plus the terminal branches `cancelled`, `expired`, `abandoned`, `failed`.
- `published` / `publishedAt` / `publishedByDiscordId`.
- `slotSnapshot` — denormalized slot picture, written by the worker. Discord and
  the website read **this**, not the sub-collections, so "3 slots open" says the
  same thing everywhere at the same moment.
- `discord.*` — message and channel IDs, so both surfaces are edited in place.
- `settings` — the fully resolved settings for this game, frozen at creation and
  mutated only by initiator chat commands.

**Public visibility is `published === true || state === 'finished'`.** Publishing
decides who hears about a game *while it is filling*; once it has been played it
is public either way, so visitors can see the community is active. Use
`InhouseStore.isPubliclyVisible(game)` rather than retyping the condition, and
`listPublishedOpenGames()` / `listRecentFinishedGames()` for the two listings —
they are not interchangeable.

#### Sub-collections

| Path | Type | Notes |
|---|---|---|
| `…/memberships/{steamId32}` | `Membership` | Keyed on **Steam ID, not player ID** — unlinked players appear in lobbies and must be recorded anyway, both to capture ban identity and to backfill retroactive credit when they link later. Rows are never deleted; `present: false` marks a departure. |
| `…/reservations/{discordId}` | `Reservation` | `active: boolean` is denormalized so the hot-path query needs no composite index. |
| `…/waitlist/{discordId}` | `WaitlistEntry` | `position` is a creation timestamp; lowest is promoted first. |

### `inhousePlayers/{discordId}`

Profile and cumulative counters. **Every counter is monotonic and never decays** —
a number that drops when you stop playing punishes people for having a life.

Exists only for players who linked a Steam account, which is a minority: most
people play without ever touching Discord. Anything ranking or listing players
must use `getStatsForSteamId()`, which derives from the ledger and covers
everyone.

`steamIds` is an **array** — one person, many Steam accounts. Query it with
`array-contains`, never equality, or alts read as separate strangers and a ban
is evaded by switching account. `steamId32` is the denormalized primary
(`steamIds[0]`) for the call sites that need exactly one.

`discordName` is the member's nickname **on this server**, not their global
username, and is refreshed whenever the bot sees them. It is the name shown on
every surface.

The one case where counters do reset is `unlinkSteamAccount()`. That is not
decay — those numbers were attributed from a Steam account that is no longer
this person's, and re-linking correctly restores them from the ledger.

`…/teammates/{steamId32}` is a sub-collection rather than an array, so the write
is idempotent and the document can't grow without bound. `distinctTeammates` is
the denormalized count. Note it is a *count*: there is deliberately no public
"recent teammates" list anywhere, because that would be a reconstruction of who
plays with whom, assembled one row at a time.

### `inhouseModeration/{id}` and `inhouseBans/{key}`

`inhouseModeration` is the durable record and history. `inhouseBans` is a
denormalized **enforcement index**, keyed `d_{discordId}` and `s_{steamId32}`, so
every join path can check with a single document get rather than a query.

Both keys are written for a ban that has both identities. `identityGap` on the
moderation record records which one was missing, so the admin panel can surface
the enforcement gap rather than hiding it.

### `inhouseAttendance/{gameId}__{steamId32}`

The ledger. **Derived from the match, not from signups** — signing up isn't
playing, and the whole social layer rests on this being true. The composite key
makes ingestion idempotent, so a retried job can't double-count anyone.

### No player-rating collection

There is deliberately **no** skill or fairness rating anywhere in this schema.
Teams are decided in Dota — players seat themselves, or Immortal Draft picks
captains who draft. An earlier revision had an `inhouseBalance` collection and a
`!shuffle` command; both were removed. Don't reintroduce them.

### Configuration documents

| Document | Written by | Contents |
|---|---|---|
| `inhouseConfig/global` | admin panel | Admin defaults — every field of `InhouseSettings`. Missing document falls back to `DEFAULT_SETTINGS`. |
| `inhouseConfig/admins` | admin panel | `{ discordIds: string[], steamIds: string[] }`. Cached 60s in the worker. **Fails closed** — an unreadable list grants nobody admin. |
| `inhouseConfig/schedule` | admin panel | `{ slots: RecurringSlot[] }` — see [`scheduler.ts`](../src/discord/scheduler.ts). |
| `inhouseConfig/records` | admin panel | `{ entries: [{ label, value, when }] }` for `!record`. |

### Supporting collections

- `inhouseLinkCodes/{code}` — one-time `!link` codes, single-use via transaction.
- `inhouseReadyPool/{discordId}` — the "who's around" panel; expired rows are
  dropped lazily on read.
- `inhouseScheduleRuns/{slotId}__{iso}` — deduplication markers so a restart
  can't create tonight's scheduled game twice.
- `inhouseCounters/games` — the `gameNumber` sequence.

---

## Required composite indexes

Firestore will refuse these queries until the indexes exist. It logs a direct
creation link on first failure, but they're listed here so they can be created
up front:

| Collection | Fields |
|---|---|
| `inhouseGames` | `published` ASC, `state` ASC |
| `inhouseGames` | `state` ASC, `endedAt` DESC |
| `inhouseGames` | `state` ASC, `scheduledFor` ASC |
| `inhouseGames` | `state` ASC, `updatedAt` ASC |
| `inhouseGames` | `botAccountId` ASC, `state` ASC |
| `inhouseGames` | `publishedByDiscordId` ASC, `publishedAt` ASC |
| `inhouseAttendance` | `steamId32` ASC |
| `inhouseAttendance` | `gameId` ASC |
| `inhouseModeration` | `kind` ASC, `subjectDiscordId` ASC |
| `inhouseModeration` | `kind` ASC, `subjectSteamId32` ASC |

Single-field indexes cover the rest.

---

## Steam account leasing

Lobbies open at **creation**, not when ten people are ready. An account is
therefore leased from creation to match end, which means the pool must be sized
for **concurrent open lobbies**, not concurrent matches.

Leases live on `botAccounts/{id}` as `leasedByGameId`, `leasedAt` and
`leaseHeartbeatAt`. A lease with a heartbeat older than
`LEASE_TIMEOUT_MS` (3 min) is reclaimable — a crashed worker must not strand an
account forever.

Start the pool at 6–8 and instrument **lobby-open duration** early: that single
number tells you how many accounts you actually need.

A scheduled game does *not* hold an account until roughly 15 minutes before its
start time. A lobby opened four hours early is four hours of an account doing
nothing.
