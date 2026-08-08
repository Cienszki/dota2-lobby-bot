# Handover to the website — bot side is done

Paste everything below the line into Claude, from the website repo.

---

You are working in the **dota2-community-site** repo (the Next.js website). The
bot half of the inhouse system has just been changed to close every item on the
"what you must change" tables in **both** `docs/lobby-bot-integration.md` and
`docs/discord-bot-integration.md`. This message tells you what shipped, what it
means for your side, and what remains.

Note the lobby worker and the Discord gateway are one repo and one Docker image,
run as two Railway services switched by `PROCESS_ROLE` — so "the lobby bot" and
"the Discord bot" are the same codebase and shipped together.

Read `docs/inhouse-status.md` and `docs/inhouse-setup.md` in this repo first —
they are your own handover notes and still accurate except where contradicted
below.

## Part 1 — What changed on the bot side

All five items from your original table are done, plus the host-handover
requirement from your follow-up instructions, plus a bug the bot developers
found that was not on either list.

**1. Result ingestion has stopped on the bot.** The worker no longer calls
`ingestMatchResult` or `writeMatchResult`. At match end it now writes
`dotaMatchId` to the game document (awaited first, because that is the durable
contract your sweep keys off), leaves `state` at `in_progress` for you to set
`finished`, and then POSTs `/api/inhouse/matches/finished` with
`Authorization: Bearer <INHOUSE_BOT_WEBHOOK_SECRET>`.

Its retry behaviour, so you can rely on it:

- `202 not_ready` is treated as success and **not** retried — your sweep finishes it
- `5xx` and transport failures retry 3 times with exponential backoff
- `401` and `422` fail immediately with a log line naming the likely cause
- delivery is at-least-once, so your endpoint must stay idempotent

The double-counting of `gamesPlayed` you warned about is therefore resolved. You
are now the only writer of the ledger and the counters.

**2. `lobbyName` / `lobbyPassword` are now honoured — and this was worse than you
thought.** The worker was reading `command.lobbyName` (flat), but you send
`command.lobby.name` (nested under `lobby`). So it never saw your value at all
and always generated its own `inhouse-{n}` name with a random 4-digit password.
**Every lobby name your site has ever displayed was wrong in Dota.** Precedence
is now `lobby.name` → legacy flat field → `game.lobbyName` → generate, and it
writes back only when it actually generated something. Worth re-testing the
in-game lobby browser path end to end once you are connected.

**3. `slotSnapshot.inLobby` and `reserved` were already correct — no change was
needed.** `computeSlots` filters reservations by both Steam ID *and* the person
behind them, and `committed` is their exact sum by construction. The ring cannot
disagree with the number in its middle. **Remove this item from your tracking.**

**4. `publishGateGames` never blocked the website path** — you publish by writing
the field directly, which does not go through the worker's gate at all. The real
defect was `!publish` in lobby chat refusing the lobby's own host. Hosts and
admins are now exempt; strangers are still gated. Setting `publishGateGames: 0`
in `inhouseConfig/global` is still worth doing while the community is new.

**5. Immortal Draft is wired.** It was being dropped twice: the field is
`do_player_draft` (Valve's internal name is "player draft", which is why
searching for "immortal" found nothing), it is field 53, and the schema bundled
with `dota2@6.2.0` stops at 49 — and it was also absent from node-dota2's option
whitelist. Both fixed. **Still unverified against a live GC:** whether it can be
combined with `selection_priority_rules = 1` (coin flip). Until someone runs that
test, do not build UI promising automatic team assignment.

**6. Host handover is implemented (§8a / row 6 of your latest instructions).**
Anonymous website opens can now arrive with no host at all
(`initiatorDiscordId: ''`, `initiatorSteamId32: null`), and the worker fills that
in from the GC in real time:

- The rule keys off `initiatorSteamId32 === null` alone, not whether
  `initiatorDiscordId` happens to be set. **A Discord-created lobby whose host
  never linked Steam gets exactly the same treatment as an anonymous website
  open** — nothing to check presence against, so the first person who actually
  sits down claims the host role outright, replacing whatever placeholder was
  there (their own Discord name included, if that's what it was). Until
  someone does, nothing is touched — no premature downgrade to `Gość` while
  the lobby is still empty.
- Host leaving the playing set (leaving, or moving to spectator) reassigns to
  the longest-seated remaining player (earliest `joinedAt`). A side swap is
  never a vacancy.
- No eligible replacement → host goes vacant
  (`initiatorSteamId32: null`, `initiatorDiscordId: ''`, `initiatorName: 'Gość'`)
  rather than left pointing at someone who already left — that stale pointer
  would otherwise keep their Discord session's Publish/Cancel controls live for
  a lobby they're not even in anymore.
- A manual `!host` wins outright and is subject to the same rule afterward. A
  reconnecting former host does not get the role back.
- The lobby-chat announcement fires 5 seconds after assignment, debounced per
  game (a new assignment cancels whatever was pending), and re-checks it's
  still accurate before sending.

**One remaining scope boundary, worth knowing about:** a host *with* a real
`initiatorSteamId32` on file (they created it with Steam already linked, or a
previous handover assigned them) who simply hasn't walked into the Dota lobby
yet isn't treated as a departure — the first GC snapshot can show only the bot.
Only someone actually *seen* on a playing slot and then gone triggers
reassignment. That's what stops an ordinary, already-linked Discord host from
being displaced before they've even joined; it doesn't apply to the unlinked
case above, which has no Steam identity to protect in the first place.

Full spec in `docs/worker-api.md`'s new "Host handover" section in this repo.

**7. Found and fixed, not on your list: the Steam account lease was never
renewed.** `renewLease` existed but nothing called it. You set `leaseHeartbeatAt`
once at lease time; a lease older than 3 minutes is reclaimable — so *every*
lobby, since they all outlive three minutes, was eligible to have its Steam
account handed to the next game mid-lobby. The worker now renews on its existing
30-second heartbeat. No change needed on your side; be aware the bug existed if
you see odd historical data.

**Also relevant to your known gaps:**

- The bot now touches the game document whenever **membership identity** changes
  (display name, Steam persona, side), not only when the head count moves. Your
  known gap *"the roster depends on the game document changing"* is addressed
  from the bot side, so the second listener you were considering is now optional
  rather than a correctness fix.
- A player who links *during* a game they are already sitting in now gets their
  Discord nickname onto the membership row within ~15 seconds.
- `inhouse_ban_lifted` is handled — your revoke button now restores the Discord
  role.

## Part 1b — The Discord gateway side

Your `discord-bot-integration.md` table is also fully closed. Taking its four
items in order:

1. **`inhouse_ban_lifted` is handled.** Your revoke now restores the Discord role.
2. **Website-created games already get a host panel — verified, no change was
   needed.** The gateway's card/panel creation triggers off the game document
   appearing, not off a Discord-initiated flow: the watcher fires on any
   `inhouseGames` change and `updateHostPanel` creates the DM when none exists.
   So `/inhouse/new` hosts get their panel. **Remove this item from your
   tracking.** One cosmetic note: the panel appears while the game is still in
   `draft`/`lobby_creating`, so it briefly shows a lobby with no name or password
   before the worker fills them in and it re-renders.
3. **The gateway never incremented `gamesPlayed`** — checked every write path.
   Nothing to undo.
4. **The open-lobby cap is now enforced on the Discord create path too**, reading
   `maxOpenLobbies` from `inhouseConfig/lobby` with a default of 2. Only
   published, recruiting lobbies count; unpublished and scheduled ones don't, per
   your §5.1. Starting a game from Discord can no longer bypass the cap.

**Also now implemented from your §5:** the gateway reads
`inhouseConfig/lobby.password` and stamps it onto Discord-created games, so both
origins share one lobby password instead of the worker generating a random
4-digit one for Discord games. Null leaves the old generate-a-password behaviour.

And the publish-gate host exemption from item 4 above applies to the Discord
publish button as well, not just lobby chat — all three publish paths now behave
the same way.

**Vendored core:** `packages/core` changed in the bot repo. Most of the diff is
documentation comments, but there is **one additive change**: a new
`InhouseStore.getLobbyConfig()` method and a `DEFAULT_MAX_OPEN_LOBBIES` constant,
for reading `inhouseConfig/lobby`. Nothing existing changed behaviour, so your
vendored copy is not wrong — it just lacks the new method. Re-sync when
convenient using the command in `src/lib/inhouse/core/VENDORED.md`. If your side
already reads `inhouseConfig/lobby` its own way, check the two agree on the
default (2) and on unpublished lobbies not counting.

## Part 2 — Your outstanding work

Your own `docs/inhouse-status.md` lists these. Nothing below is blocked by the bot
any more.

1. **Build the match page.** `inhouseMatches/{dotaMatchId}` stores kill score, the
   full roster with heroes and sides, and per-player stats. `/inhouse/[id]` still
   renders only the thin `game.result` (winner and duration). The data is
   collected and none of it is visible. Respect the §8 rules in
   `website-integration.md` — no rivalrous per-player performance display.
2. **Schedule the ingest sweep.** `/api/cron/inhouse-ingest` exists and is
   authenticated but nothing calls it. This repo already has the pattern in
   `.github/workflows/sync-player-stats.yml`. Without it, matches still ingest via
   the webhook, but replay parses are never folded in, so the silly awards never
   appear.
3. **Fix the two live-refresh gaps** if you judge them worth it: a finished match
   vanishes from the board until reload, and `/inhouse/[id]` is a plain server
   render.
4. **Medals need a product decision before code** — the category list, and whether
   they are all-time or per-season. Do not start building until that is answered.

Do the work you can verify. Where a task needs a decision or a credential you do
not have, stop and put it in Part 3 rather than guessing.

## Part 3 — Explain these to the developer, step by step

**Do not attempt these yourself — they need dashboard access and credentials.**
Write them out as a numbered checklist the developer can follow, in this order,
saying for each one what breaks if it is skipped. Be specific about which value
goes where; most of these are silent failures.

1. **One shared webhook secret.** Two different values were generated, one per
   repo. They must be a single identical string, set as
   `INHOUSE_BOT_WEBHOOK_SECRET` on both sides. Mismatched values 401 every call
   and results fall back to the 10–15 minute sweep, which looks like "working but
   slow" rather than an error.

2. **`FIREBASE_SERVICE_ACCOUNT_BASE64` — from the bot's existing Firebase
   project.** Copy it from the bot's Railway environment. Creating a new Firebase
   project yields an empty database and every inhouse page correctly showing
   nothing, which reads as a working site. **This blocks everything else** — with
   it unset, `isInhouseConfigured()` is false and every inhouse surface renders
   its "unavailable" state.

3. **Environment variables go in the hosting dashboard, not just `.env.local`.**
   `.env.local` is gitignored and local-only; Vercel never reads it. Every
   variable needs setting twice: locally for development, and in
   Vercel → Settings → Environment Variables for the deployed site, followed by a
   redeploy. `NEXT_PUBLIC_SITE_URL` is baked in at build time, so changing it
   always requires a rebuild. The bot's own variables go in Railway.

4. **Align the site URL in three places.** It is currently
   `https://dota2inhouse.pl` in `.env.local` while the site is actually hosted at
   `https://dota2-community-site-291p-zeta.vercel.app`. Until the domain is live,
   all three must be the Vercel URL, with no trailing slash: this repo's
   `NEXT_PUBLIC_SITE_URL`, the bot's `SITE_URL` in Railway, and the Discord
   developer portal's OAuth redirect URI. That Vercel URL is the stable project
   alias, so Steam OpenID will verify against it; per-deployment preview URLs will
   not, because Steam checks `realm` and `return_to`. When the domain goes live,
   add it as a second Discord redirect URI *before* switching, then change all
   three together.

5. **Remaining missing variables**, with sourcing in `docs/inhouse-setup.md` §1:
   `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `DISCORD_GUILD_ID`,
   `STEAM_API_KEY` (moved here from the bot when ingestion moved), and
   `OPENDOTA_API_KEY` (optional — unset is fine at this volume).

6. **Deploy the Firestore rules** to the same project the bot uses:
   `firebase deploy --only firestore:rules`.

7. **Create the composite indexes** listed in `docs/inhouse-setup.md` §3.
   Firestore logs a creation link on first failure, so this can be done
   reactively, but doing it up front avoids a broken first evening.

8. **Set `leagueId` in `inhouseConfig/global`.** It defaults to `0`, meaning
   unset. Games still run, but the match is not publicly retrievable, so the
   attendance ledger stays empty, match pages have no rosters, awards never
   generate and retroactive credit finds nothing — all silently. This gates
   launch.

9. **Populate `inhouseConfig/admins`** with both Discord *and* Steam IDs. It fails
   closed, so in-lobby `!kick` and `!ban` do not work until it exists.

9a. **Write `inhouseConfig/lobby`** as `{ password, maxOpenLobbies }` from the
    admin panel. Both halves now read it: the password is the one shared value
    every lobby uses, and the cap is enforced on the website *and* the Discord
    create path. Leaving it unset falls back to a generated per-game password and
    a cap of 2.

10. **Set `CRON_SECRET`** on whatever runs the ingest schedule, matching this
    repo's value.

11. **Run the league backfill by hand** once `leagueId` is set, repeatedly until
    `ingested` returns 0. Command is in `docs/inhouse-setup.md` §3a.

## Part 4 — How to verify it actually works

Once the developer has done Part 3, walk one game end to end and confirm each
link in the chain, because most failures here are silent:

1. Create a lobby from the website. Confirm the **lobby name shown on the site is
   the name that appears in Dota's in-game lobby browser** — this is the path that
   was broken and it is how most players join.
2. Confirm the lobby is Public in the browser, since website lobbies auto-publish.
3. Join with a second account; confirm `slotSnapshot` moves and the ring matches
   its centre number.
4. Play or force-start a match. On completion, confirm: `dotaMatchId` lands on the
   game document, the webhook returns 200 rather than 401, `state` becomes
   `finished`, attendance rows are written, and `gamesPlayed` increments by
   **exactly one** per player — not two.
5. Confirm an unpublished game in state `open` appears on no public route, API
   response, sitemap or counter, then finish it and confirm it appears.

Report what passed and what did not, plainly. Do not report a step as verified if
you could not actually run it.
