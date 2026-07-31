# @dota2inhouse/core

Shared inhouse domain logic, consumed by two independent codebases:

- **the lobby bot** — this repo (Discord gateway + Steam/Dota workers)
- **the website** — separate repo (public pages, member surfaces, admin panel)

## Why this package exists

Three pieces of logic are safety-critical and must stay byte-identical across
both halves. Reimplementing any of them on one side produces bugs that only
appear under load, on a busy evening, in front of everyone:

| Function | What breaks if it drifts |
|---|---|
| `InhouseStore.createReservation` | Overbooking. Three people press Join at 9/10 and all three get a slot. |
| `InhouseStore.createModerationRecord` | A ban that silently doesn't enforce, because the index entries weren't written. |
| `InhouseStore.computeSlots` | A player who joined via the web is counted twice, so the lobby looks full at nine. |

Everything else here is shared because duplicating it is pointless: settings
resolution, Steam account leasing, result ingestion, award selection.

## Install

Published to GitHub Packages. In the consuming repo:

```
# .npmrc
@dota2inhouse:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

```bash
npm install @dota2inhouse/core firebase-admin
```

`firebase-admin` is a **peer dependency** — the consumer owns the Firestore
connection and passes it in. That keeps one app from initialising two SDK
instances against the same project.

## Usage

```ts
import { getFirestore } from 'firebase-admin/firestore';
import { InhouseStore, resolveSettings, LOBBY_CAPACITY } from '@dota2inhouse/core';

const store = new InhouseStore(getFirestore());

// Admin defaults, with code-level fallbacks when the config doc is absent
const settings = resolveSettings(await store.getAdminDefaults(), { mode: 'inhouse' });

// Race-safe. Re-reads and re-checks committed < 10 inside a transaction.
const result = await store.createReservation(gameId, {
  discordId, steamId32, playerName,
  ttlSeconds: settings.reservationTtlSeconds,
});

if (!result.ok && result.reason === 'full') {
  await store.addToWaitlist(gameId, { discordId, steamId32, playerName });
}
```

### The only safe public listing query

```ts
const games = await store.listPublishedOpenGames();
```

`published` is an authorization boundary, not a UI state. An unpublished game
must leave no trace on any public surface. This is the only listing helper that
public read paths may use.

### Logging

Defaults to `console`. Route it into your own stack:

```ts
import { setLogSink } from '@dota2inhouse/core';

setLogSink((level, message, data) => myLogger[level]({ msg: message, data }));
```

Level filtering (`LOG_LEVEL`) is applied before the sink is called.

## What is deliberately not here

Worker-only, and dependent on a live Dota Game Coordinator connection:

- `ban-guard.ts` — kicks a banned Steam ID out of a lobby
- `chat-commands.ts` — the `!command` surface
- `session.ts` — per-game orchestration against the GC
- `fun.ts` — `!roll`, `!coin`, `!wisdom`

The silly *awards* are here (`awards.ts`), because the website renders them on
match pages.

## Two rules the exports don't enforce

**Never expose the balance rating.** `shuffle` and `applyMatchResult` are
exported because the bot needs them, but the rating itself must never reach a
user-facing surface — not the player, not admins, not an API response, not a
sorted column. Visible anywhere, it becomes a ladder within a week. There is
deliberately no method that lists or ranks ratings; don't add one.

**Rank participation, never performance.** No MMR, no win-rate boards, no
KDA/GPM/damage rankings on any page, ever. `InhousePlayer` carries only
cumulative, non-rivalrous, monotonic counters, and none of them decay.

## Development

Part of the bot repo's npm workspace. From the repo root:

```bash
npm run build:core          # build just this package
npm run build               # build the package, then the bot against it
```

The bot resolves it through the workspace symlink in `node_modules`, so a
rebuild is picked up without reinstalling.

## Publishing

```bash
npm version patch --workspace @dota2inhouse/core
npm publish --workspace @dota2inhouse/core
```

`prepublishOnly` runs the build, so `dist/` is always current in the tarball.

The scope must match the GitHub organisation that owns the repo, or GitHub
Packages will reject the publish.
