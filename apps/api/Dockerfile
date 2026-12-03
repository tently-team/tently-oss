# syntax=docker/dockerfile:1
#
# Multi-stage build for @repo/api (Fastify REST + GitHub webhook receiver).
#
# Build from the REPO ROOT so the whole workspace is in context:
#   docker build -f apps/api/Dockerfile -t tently-api .
#
# Strategy: `turbo prune` carves out only the packages @repo/api actually
# depends on, so the install layer stays small and caches well. Debian slim
# (not Alpine) because sibling packages pull glibc-linked native modules.

FROM node:22-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable
WORKDIR /app

# --- prune: isolate @repo/api's slice of the monorepo -----------------------
FROM base AS pruner
COPY . .
RUN pnpm dlx turbo@2.3.3 prune @repo/api --docker

# --- build: install deps (cached on lockfile) then compile ------------------
FROM base AS builder
# Install first against just the package.jsons + lockfile so edits to source
# don't bust the (slow) install layer.
COPY --from=pruner /app/out/json/ .
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile
COPY --from=pruner /app/out/full/ .
RUN pnpm turbo build --filter=@repo/api

# --- runtime ----------------------------------------------------------------
FROM base AS runner
ENV NODE_ENV=production
# Non-root: the API touches no host paths.
RUN groupadd -r nodejs && useradd -r -g nodejs -m appuser
COPY --from=builder --chown=appuser:nodejs /app .
USER appuser
WORKDIR /app/apps/api
EXPOSE 3001
# The commit this image was built from, as Sentry's release (deploy.yml passes it).
# Last, so a new SHA never invalidates the cached layers above.
ARG GIT_SHA=
ENV SENTRY_RELEASE=$GIT_SHA
# --env-file-if-exists is a no-op in-cluster (config arrives as env vars).
CMD ["node", "--env-file-if-exists=../../.env", "dist/server.js"]
