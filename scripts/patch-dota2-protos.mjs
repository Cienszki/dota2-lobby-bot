// scripts/patch-dota2-protos.mjs
// Adds `do_player_draft` to the lobby-details protobuf bundled with dota2@6.2.0.
//
// Immortal Draft is the intended team-selection mechanism: with ten players the
// GC picks two captains at random and they draft their teams. Searching the
// protobufs for "immortal" finds nothing, because Valve's internal name for it
// is **Player Draft** — that is why this looked unimplementable for so long.
//
// The field is `optional bool do_player_draft = 53` on
// `CMsgPracticeLobbySetDetails`. The schema bundled with `dota2@6.2.0` stops at
// field 49, so the flag is silently dropped on its way to the Game Coordinator
// no matter what we set. `node-dota2` builds its schema with
// `Protobuf.loadSync()` over these .proto *text* files at require time, so
// adding the field here is enough — there is nothing precompiled to regenerate.
//
// Adding a single `optional` field is wire-compatible: protobuf ignores unknown
// fields, so an older GC would skip it rather than reject the message.
//
// Why patch instead of upgrading the package: the alternative is regenerating
// every proto from SteamDatabase's tracking repo, which pulls in years of
// unrelated schema churn across ~18 files for one boolean. This runs from
// `postinstall`, so it survives `npm ci` in Docker, and it is idempotent — a
// second run over an already-patched tree is a no-op.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);

const MESSAGE = 'CMsgPracticeLobbySetDetails';
const FIELD = 'optional bool do_player_draft = 53;';

function resolveProtoPath() {
  try {
    // Resolve through the package itself so this works whether or not npm
    // hoisted `dota2` to the workspace root.
    const packageRoot = dirname(require.resolve('dota2/package.json'));
    return join(packageRoot, 'proto', 'dota_gcmessages_client_match_management.proto');
  } catch {
    return null;
  }
}

const protoPath = resolveProtoPath();

if (!protoPath || !existsSync(protoPath)) {
  // Not an error: `npm install` runs postinstall in trees where optional or
  // platform-specific deps are absent, and failing the install over it would be
  // a much worse outcome than an unpatched schema.
  console.warn('[patch-dota2-protos] dota2 protos not found — skipping.');
  process.exit(0);
}

const source = readFileSync(protoPath, 'utf8');

if (source.includes('do_player_draft')) {
  console.log('[patch-dota2-protos] do_player_draft already present — nothing to do.');
  process.exit(0);
}

const start = source.indexOf(`message ${MESSAGE} {`);
if (start === -1) {
  console.warn(`[patch-dota2-protos] ${MESSAGE} not found — schema changed upstream. Skipping.`);
  process.exit(0);
}

// The message body has no nested types, so the first closing brace at the start
// of a line after the header is its terminator.
const end = source.indexOf('\n}', start);
if (end === -1) {
  console.warn(`[patch-dota2-protos] Could not find the end of ${MESSAGE}. Skipping.`);
  process.exit(0);
}

const patched = `${source.slice(0, end)}\n\t${FIELD}${source.slice(end)}`;
writeFileSync(protoPath, patched, 'utf8');

console.log(`[patch-dota2-protos] Added "${FIELD}" to ${MESSAGE}.`);
