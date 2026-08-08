// bot-worker/README.md
# Dota 2 Lobby Bot

An npm workspace containing the shared domain package and two processes that
together run Dota 2 lobbies for dota2inhouse.pl:

```
packages/core/     @dota2inhouse/core — shared with the website (separate repo)
src/               the bot: Discord gateway + Steam/Dota lobby workers
```


| Process | Entry point | Scale | Talks to |
|---|---|---|---|
| **Lobby worker** | `src/index.ts`, spawned by `src/manager.ts` | one per Steam account | Steam + Dota 2 GC, Firestore |
| **Discord gateway** | `src/discord/gateway.ts` | exactly one | Discord, Firestore |

They handle two kinds of session:

- **Tournament matches** — fixed teams, auto-kick of uninvited players, late
  timer and forfeit voting. Driven by the Next.js orchestrator.
- **Inhouses** — open 5v5 games anyone can join, with reservations, publishing,
  an attendance ledger and a lobby chat command surface. Driven by the Discord
  gateway and the website.

The distinction is carried by `settings.mode`. Tournament behaviour is unchanged
by the inhouse work.

**The Discord bot never talks to Steam.** It owns interactions and rendering;
game state lives in Firestore; lobby workers are executors behind a command
queue. That is what lets either process restart mid-game without dropping a
lobby.

## Building

```bash
npm install          # installs both workspaces
npm run build        # builds @dota2inhouse/core, then the bot against it
npm run typecheck
```

The bot imports the shared logic as `@dota2inhouse/core`, resolved through the
workspace symlink. **Core must be built before the bot** — `npm run build`
handles the ordering; if you run `npx tsc` directly, run `npm run build:core`
first.

## Inhouse documentation

- [`packages/core/README.md`](packages/core/README.md) — the shared package:
  what's in it, why, and how the website installs it
- [`docs/website-integration.md`](docs/website-integration.md) — **start here if
  you're building the website.** Full spec: invariants, auth, every surface,
  the admin panel, deployment, build order
- [`docs/inhouse-data-model.md`](docs/inhouse-data-model.md) — Firestore
  collections, required composite indexes, Steam account leasing
- [`docs/worker-api.md`](docs/worker-api.md) — command and event contract, chat
  commands, slot accounting, match lifecycle signals
- [`docs/admin-panel-notes.md`](docs/admin-panel-notes.md) — condensed handover
  for the admin panel specifically

### Running the Discord gateway

```bash
npm run discord           # dev
npm run build && npm run discord:built   # production
```

It needs its own service in Railway/PM2 — do **not** add it to the manager,
which spawns one process per Steam account.

### Before the first inhouse

1. Set `SITE_URL` to exactly the website's `NEXT_PUBLIC_SITE_URL`. www/non-www
   drift breaks OAuth returns and sends players to a dead address.
2. Set `INHOUSE_BOT_WEBHOOK_SECRET` to the same value the website holds, so the
   worker can tell it a match finished. Without it results still land, but via
   the website's 10–15 minute cron sweep rather than within seconds.
3. Set `leagueId` in `inhouseConfig/global`, so matches are publicly
   retrievable and match pages have rosters.
4. Populate `inhouseConfig/admins` with both Discord and Steam IDs. It fails
   closed, so in-lobby `!kick` / `!ban` won't work until it exists.
5. Set `publishGateGames` to `0` while the community is new — nobody has three
   games yet, and the host of a lobby is exempt but their guests are not.
6. Create the composite indexes listed in the data model doc.

`STEAM_API_KEY` and the OpenDota settings belong on the **website** now, not
here: match ingestion moved there so one process owns the ledger and the
counters. See [`docs/worker-api.md`](docs/worker-api.md).

## Architecture

```
┌─────────────────────────────────────────────┐
│           Next.js Application                │
│  ┌───────────────────────────────────────┐  │
│  │  Admin Panel (Bot Tab)                │  │
│  │  - Configure lobby settings           │  │
│  │  - Manage bot accounts                │  │
│  │  - Monitor active lobbies             │  │
│  └───────────────┬───────────────────────┘  │
│                   │                          │
│  ┌───────────────▼───────────────────────┐  │
│  │  Bot Orchestrator (API Routes)        │  │
│  │  - Schedule lobby sessions            │  │
│  │  - Assign bots to sessions            │  │
│  │  - Process bot events                 │  │
│  │  - Trigger match sync                 │  │
│  └───────────────┬───────────────────────┘  │
│                   │                          │
│     Firestore (Command Queue + Events)      │
│                   │                          │
└───────────────────┼──────────────────────────┘
                    │
      ┌─────────────▼─────────────┐
      │   Bot Worker Process(es)   │
      │                            │
      │  ┌──────────────────────┐  │
      │  │  Steam Client        │  │
      │  │  (node-steam-user)   │  │
      │  └──────────┬───────────┘  │
      │             │              │
      │  ┌──────────▼───────────┐  │
      │  │  Dota 2 GC Client    │  │
      │  │  (node-dota2)        │  │
      │  │                      │  │
      │  │  - Create lobbies    │  │
      │  │  - Invite players    │  │
      │  │  - Monitor chat      │  │
      │  │  - Track game state  │  │
      │  │  - Observe matches   │  │
      │  └──────────────────────┘  │
      │                            │
      │  One process per bot       │
      │  account (Dota 2 limits    │
      │  one lobby per client)     │
      └────────────────────────────┘
```

## Communication Protocol

The bot-worker communicates with the Next.js orchestrator via **Firestore documents** acting as a message queue:

### Commands (Orchestrator → Worker)
- Stored at: `/botCommands/{botAccountId}/queue/{commandId}`
- Worker watches for new documents with `status: 'pending'`
- Types: `create_lobby`, `invite_players`, `send_chat`, `kick_player`, `start_game`, `leave_lobby`, `shutdown`

### Events (Worker → Orchestrator)
- Stored at: `/botEvents/{eventId}`
- Orchestrator polls for `processed: false` events
- Types: `lobby_created`, `player_joined`, `chat_message`, `game_started`, `game_ended`, etc.

## Prerequisites

- Node.js 18+
- A Steam account with Dota 2 installed (for the bot)
- Steam Guard must be disabled or handled via shared secret
- The bot's Steam account should have a Dota 2 game license

## Setup

```bash
cd bot-worker
npm install
cp .env.example .env
# Edit .env with bot credentials and Firebase config
```

## Running

```bash
# Single bot instance
npm start -- --bot-id=<bot_account_id>

# Or with environment variable
BOT_ACCOUNT_ID=abc123 npm start
```

## Scaling

Each bot account runs as a **separate process**. For multiple concurrent matches:
1. Register multiple bot accounts in the admin panel
2. Run one worker process per bot account
3. The Bot Pool Manager automatically assigns sessions to available bots

In production, use Docker containers or Cloud Run instances — one per bot account.

## Key Dependencies

- `steam-user` - Steam client connection
- `dota2` - Dota 2 Game Coordinator protocol (node-dota2)
- `firebase-admin` - Firestore for command/event queue
