# bot-worker/Dockerfile
# Builds and runs the Dota 2 lobby bot manager on Railway.app

FROM node:20-slim

# Install build tools needed by native Steam dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    make \
    g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy every manifest first, for layer caching. The workspace package's
# package.json must be present before `npm ci`, or npm cannot resolve the
# `@dota2inhouse/core` workspace link and installs a broken tree.
COPY package.json package-lock.json ./
COPY packages/core/package.json ./packages/core/
# Needed before `npm ci`, which runs it from postinstall: it adds the
# `do_player_draft` field (Immortal Draft) missing from the protobuf schema
# bundled with dota2@6.2.0. Without it the flag never reaches the GC.
COPY scripts/ ./scripts/

RUN npm ci --omit=dev

# Copy source and tsconfigs
COPY tsconfig.json ./
COPY packages/ ./packages/
COPY src/ ./src/

# Build the shared package first — the bot's tsc run resolves
# @dota2inhouse/core through its `types` field, which points at dist/.
RUN npm install --save-dev typescript \
    && npm run build --workspace @dota2inhouse/core \
    && npx tsc \
    && npm uninstall typescript

# Drop TypeScript sources, keeping the built package (node_modules/@dota2inhouse
# /core is a symlink into packages/core, so its dist/ must survive).
RUN rm -rf src/ packages/core/src packages/core/tsconfig.json

ENV NODE_ENV=production

# One image, two roles. Deploy it twice and set PROCESS_ROLE per service:
#
#   PROCESS_ROLE=manager  (default) — spawns one lobby worker per Steam account
#   PROCESS_ROLE=discord            — the single Discord gateway
#
# The gateway must NOT run inside the manager: the manager scales with Steam
# accounts, and N gateway connections would fight over the same interactions.
ENV PROCESS_ROLE=manager

CMD ["sh", "-c", "if [ \"$PROCESS_ROLE\" = \"discord\" ]; then node dist/discord/gateway.js; else node dist/manager.js; fi"]
