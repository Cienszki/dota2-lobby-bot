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

# Copy package files first for layer caching
COPY package.json package-lock.json ./

RUN npm ci --omit=dev

# Copy source and tsconfig
COPY tsconfig.json ./
COPY src/ ./src/

# Build TypeScript → dist/
RUN npm install --save-dev typescript \
    && npx tsc \
    && npm uninstall typescript

# Remove dev source to keep image lean
RUN rm -rf src/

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
