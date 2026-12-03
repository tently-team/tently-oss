# syntax=docker/dockerfile:1
#
# Multi-stage build for @repo/worker (pg-boss consumer: mining, classification,
# liveness scans).
#
# Build from the REPO ROOT:
#   docker build -f apps/worker/Dockerfile -t tently-worker .
#
# The worker is heavier than the API: it compiles native modules (tree-sitter,
# onnxruntime-node, sharp) and shells out to `git` at runtime to clone repos
# into an ephemeral checkout (source is never persisted — CLAUDE.md §6).

FROM node:22-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable
WORKDIR /app

# --- prune ------------------------------------------------------------------
FROM base AS pruner
COPY . .
RUN pnpm dlx turbo@2.3.3 prune @repo/worker --docker

# --- build: needs a C/C++ toolchain + python for node-gyp native builds -----
FROM base AS builder
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ git ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY --from=pruner /app/out/json/ .
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile
COPY --from=pruner /app/out/full/ .
RUN pnpm turbo build --filter=@repo/worker

# --- runtime: git for checkouts + libgomp for onnxruntime -------------------
# `ca-certificates` is only a *Recommends* of git on Debian, so
# `--no-install-recommends` drops it and git's curl transport ends up with no
# trust store at all ("server certificate verification failed. CAfile: none").
# Node bundles its own CAs, so this only ever breaks the `git fetch` in
# checkout.ts — list it explicitly.
FROM base AS runner
ENV NODE_ENV=production
RUN apt-get update && apt-get install -y --no-install-recommends \
    git ca-certificates libgomp1 \
  && rm -rf /var/lib/apt/lists/*
RUN groupadd -r nodejs && useradd -r -g nodejs -m appuser
COPY --from=builder --chown=appuser:nodejs /app .
USER appuser
WORKDIR /app/apps/worker
# Health/liveness endpoint (added in the worker health server).
EXPOSE 3002
# The commit this image was built from, as Sentry's release (deploy.yml passes it).
# Last, so a new SHA never invalidates the cached layers above.
ARG GIT_SHA=
ENV SENTRY_RELEASE=$GIT_SHA
CMD ["node", "--env-file-if-exists=../../.env", "dist/main.js"]
