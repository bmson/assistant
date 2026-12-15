FROM mirror.gcr.io/library/node:26-slim AS build
WORKDIR /src
RUN npm install --global corepack@0.36.0 && corepack enable

# Manifests first: dependency layers survive source edits.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs turbo.json tsconfig.base.json ./
COPY patches ./patches
COPY packages/config/package.json ./packages/config/
COPY packages/persistence/package.json ./packages/persistence/
COPY packages/db/package.json ./packages/db/
COPY packages/core/package.json ./packages/core/
COPY packages/application/package.json ./packages/application/
COPY packages/tools/package.json ./packages/tools/
COPY packages/modules/package.json ./packages/modules/
COPY packages/setup/package.json ./packages/setup/
COPY apps/web/package.json ./apps/web/
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter @assistant/web...

COPY assistant.config.ts ./
COPY packages ./packages
COPY apps/web ./apps/web
# Next also typechecks the Calendar recovery integration test.
COPY scripts/recover-household-calendar.ts scripts/recover-household-mail.ts scripts/isolated-test-database.fixture.ts scripts/test-target.ts ./scripts/
# Next typechecks the release-policy parity test against this public source declaration.
COPY infra/gcp/release-contracts.json ./infra/gcp/release-contracts.json
ARG GIT_SHA=unknown
ENV BUILD_SHA=${GIT_SHA}
RUN pnpm --filter @assistant/web build

FROM mirror.gcr.io/library/node:26-slim AS runtime
# Apply available Debian security updates even when the base image is older.
RUN apt-get update \
  && apt-get upgrade -y --no-install-recommends \
  && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
ENV HOSTNAME=0.0.0.0
ENV PORT=8080
ENV ASSISTANT_REPO_ROOT=/app
WORKDIR /app
COPY infra/gcp/release-contracts.json /app/infra/gcp/release-contracts.json

COPY --from=build --chown=node:node /src/apps/web/.next/standalone ./
COPY --from=build --chown=node:node /src/apps/web/.next/static ./apps/web/.next/static
COPY --from=build --chown=node:node /src/apps/web/public ./apps/web/public

# The standalone server runs on node directly; npm is never invoked at runtime.
# Strip the base image's bundled npm so its vendored deps (tar/sigstore/
# brace-expansion/picomatch, all HIGH/CRITICAL) don't ship or fail the scan.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

ARG GIT_SHA=unknown
ENV BUILD_SHA=${GIT_SHA}
USER node
EXPOSE 8080
CMD ["node", "/app/apps/web/server.js"]
