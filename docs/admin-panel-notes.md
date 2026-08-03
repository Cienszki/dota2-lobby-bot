# Admin panel — deferred work

The admin panel is being built in the website project, not here. This document is
the handover: everything the bot expects the panel to provide, and everything the
bot cannot do until it exists.

Nothing in this repo blocks on it. Every configuration document has a code-level
fallback, so the system runs correctly on defaults before the panel ships — it
just can't be *changed* without writing Firestore directly.

---

## 1. Documents the panel owns

### `inhouseConfig/global` — admin defaults (§4)

Every game inherits these. Getting them right centrally is what lets the create
wizard have exactly one field.

| Field | Default | Notes |
|---|---|---|
| `gameMode` | `22` (All Pick) | See `GAME_MODES` in `packages/core/src/settings.ts`. The modern client's "All Pick" is `ALL_DRAFT` (22), not legacy `AP` (1). |
| `serverRegion` | `8` (EU East / Stockholm) | |
| `dotaTvDelay` | `120` | Only 10 / 120 / 300 / 900 are valid. |
| `leagueId` | `0` | **Must be set.** See §3 below. |
| `selectionPriorityRules` | `1` | 1 = coin flip, 0 = manual. |
| `immortalDraft` | `false` | **Currently a no-op** — the bundled GC schema has no field for it, so it never reaches the lobby. Players seat themselves. |

Lobby visibility is **not** in this list: it is derived from `published`
(Unlisted while filling privately, Public once published) so a published game
appears in Dota's in-game lobby browser. See `lobbyVisibilityFor` in the shared
package.
| `cheatsEnabled` / `fillWithBots` | `false` | |
| `allowSpectators` | `true` | |
| `reservationTtlSeconds` | `300` | Instrument and let the data move it. |
| `idleLobbyExpiryMinutes` | `45` | |
| `autoPublishNudgeMinutes` | `20` | |
| `publishGateGames` | `3` | Games required before a player may publish. |
| `publishesPerDay` | `0` (unlimited) | |
| `startCountdownSeconds` | `30` | |
| `banLadderDays` | `[7, 30, 0]` | `0` = permanent. Walked by prior ban count. |
| `newcomerReservedSlots` | `2` | |

**Fallback if absent:** `DEFAULT_SETTINGS`, so the bot works on day one.

### `inhouseConfig/admins`

```jsonc
{ "discordIds": ["…"], "steamIds": ["…"] }
```

Both are needed. A Steam ID is required for an admin to use `!kick` / `!ban` from
lobby chat, where no Discord identity is available. Cached 60s in the worker.

**Fails closed:** an unreadable or missing document grants nobody admin, which is
the correct failure direction but means the panel must populate it before any
in-lobby moderation works.

### `inhouseConfig/schedule` — recurring slots (§9)

```jsonc
{ "slots": [{
    "id": "tue-2100",
    "label": "Tuesday inhouse",
    "daysOfWeek": [2, 4, 0],          // 0=Sun … 6=Sat
    "time": "21:00",
    "timeZoneOffsetMinutes": 120,     // CEST
    "openAheadMinutes": 240,
    "hostDiscordId": "…",
    "hostName": "Community",
    "autoPublish": true,
    "enabled": true }] }
```

The design doc calls this the highest-leverage item in the whole project. It is
implemented and running in `src/discord/scheduler.ts`; it just has no UI.

**Known gap:** `timeZoneOffsetMinutes` is a fixed UTC offset, not a named zone.
The panel must shift it across DST, or a slot silently moves by an hour in March
and October. Worth a visible warning in the UI.

### `inhouseConfig/records` — `!record` pool

```jsonc
{ "entries": [{ "label": "Longest inhouse ever", "value": "71 minutes", "when": "4 March" }] }
```

Community-level only. Never per-player.

---

## 2. Screens the panel needs

### Moderation (§2)

**Bans must start from a match, not from a name.** The bot logs the Steam ID of
every player in every lobby session, so when an admin bans someone for what they
did in game #412, the Steam ID is already on record whether or not that person
ever linked anything. The incident supplies the identity.

So the UI is: open a match → click a player in the roster → warn or ban.

The panel must **surface the identity gap** rather than hiding it. A ban record
carries `identityGap: 'none' | 'no_discord' | 'no_steam'`, and the effect differs:

```
Ban — Game #412
  Steam    76561198…4471   ✅ captured from lobby — kicked from every lobby
  Discord  not linked      ⚠️  cannot remove role; they still see the channels
```

Banning by Discord ID alone has the mirror gap: they lose the channel but could
still join a lobby manually with the password.

Also needed:
- Warning list with DM history. Warnings carry no functional effect and exist so
  a ban is never the first conversation.
- Ban revocation (`revokeModerationRecord` clears the enforcement index).
- **Re-link a Steam account to a different Discord user.** The in-lobby
  `!link <name>` flow deliberately refuses to overwrite an existing link, so
  correcting a mistake needs an admin action.
- Appeal handling and a decision on whether the ban list is member-visible.
  **Write this policy down before the first incident, not after.**
- Report queue fed by `inhouse_report_filed`.

Do **not** add moderation slash commands. All of it is managed from the website
or by DM'ing the bot — a visible moderation trail in a public channel is its own
kind of drama.

### Bot account pool

- Health, status, current lease (`leasedByGameId`, `leaseHeartbeatAt`).
- Force-release a stuck lease.
- **Instrument lobby-open duration.** That single number tells you how many Steam
  accounts you actually need, and it is the metric most likely to be missing when
  you need it.

### Game admin

- List, filter, force-cancel.
- Force-start below 10 (equivalent to `!start force`).
- Re-run result ingestion for a game whose match never parsed.

### Metrics (§14)

Two numbers matter; the rest are downstream.

- **Distinct initiators per week** — is initiation democratised? If games climb
  but it's the same five people starting them, the project failed at its stated
  goal while looking healthy.
- **Publish rate** (published ÷ created) — the entire growth engine in one
  number. If it's low, fix incentives before adding features.

Then: median create → 10-in-lobby, fill rate published vs unpublished, fill
failure rate, reservation conversion, link rate (especially at the join prompt),
newcomer → second game rate.

### Player profiles (§10)

Read-only. **Hard rules the panel must not break:**

- No MMR, no visible rating, no winrate leaderboard, no per-player performance
  table, no "top player".
- No KDA/GPM/damage rankings anywhere, on any page, ever. Not even "for fun" —
  the ordering *is* the message. This will feel wasteful, because OpenDota hands
  you every one of those numbers on a plate.
- There is no player rating of any kind, hidden or otherwise, and none may be
  added. Teams are decided in Dota, not by this system.
- Unpublished games count toward aggregate totals but never appear as itemised
  history, and there is no "recent teammates" panel.

---

## 3. Blocking prerequisite: the league ID

`leagueId` defaults to `0`, meaning unset. A game with no league ID **still
runs**, but the match is not publicly retrievable, so:

- the attendance ledger stays empty,
- match pages have no rosters,
- silly awards never generate,
- retroactive credit on linking finds nothing.

In other words, everything downstream of the match quietly does nothing. The
worker logs a warning on every lobby creation while this is unset.

**Verify before launch:** what is required today to run lobbies under a league ID
such that matches are public and OpenDota-indexed — whether a ticket is needed,
and how DotaTV delay interacts with it.

---

## 4. Open decisions the panel will have to encode

Carried over from the design doc, still unresolved:

1. **Do unpublished games share the league ID?** One league for everything gives
   complete stats but makes every unpublished game findable in the league's match
   list. Recommendation: one league, and describe the guarantee accurately — the
   promise is *"the bot never publicises it,"* not *"nobody can ever find out."*
2. **Who can publish?** Currently gated on `publishGateGames` (3) and optionally
   `publishesPerDay`. Too tight and new hosts can't fill games; too loose and the
   ping becomes noise.
3. **Ban ladder and appeals** — who decides, how long, appealable, member-visible?
4. **Reservation TTL** — 5 minutes is a guess. Instrument it.
5. **What if publish rate comes in low?** Levers in order of cost to the veterans:
   hosting credit (in), auto-nudge (in), community scheduled games (in, via the
   scheduler), and — last resort — auto-publishing any lobby short of ten for 30
   minutes. That last one is **not** implemented; pick the trigger now, while it's
   hypothetical rather than an argument.
6. **Multiple regions.** If the community spans EU/NA, ping roles and the live
   board need region partitioning early rather than retrofitted. `InhousePlayer`
   and `ReadyEntry` both carry a `region` field that nothing currently reads.

---

## 5. What the bot does *not* need from the panel

To be explicit, so nobody builds these twice:

- Lobby settings per game — initiator chat commands cover it (`!mode`, `!region`,
  `!delay`, `!immortal`, `!firstpick`).
- Publishing — available from the host panel button, `!publish`, and the website.
- Starting a match — `!start` from any of the ten players, or the host panel.
- Team selection — players seat themselves in the lobby.
- Kicking — `!kick` for admins in-lobby; ban enforcement is automatic.
