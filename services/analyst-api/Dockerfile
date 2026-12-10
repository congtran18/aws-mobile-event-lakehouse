# syntax=docker/dockerfile:1
#
# Two stages. The build stage has the toolchain. The runtime stage has the
# compiled JavaScript and production dependencies only, runs as a non-root UID,
# and keeps the filesystem read-only (enforced again by the Helm chart).
#
# Pin the base image by digest in CI before a production release.

FROM node:22.23.5-bookworm-slim AS build
WORKDIR /repo
RUN corepack enable && corepack prepare pnpm@12.5.1 --activate

# Copy manifests first so the dependency layer caches across source-only changes.
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY packages/event-contract/package.json packages/event-contract/
COPY services/analyst-api/package.json services/analyst-api/
# The filtered install resolves analyst-api's dependency graph only. The ingest and infra manifests
# are copied for a stable layer. packages/client-sdk is left out: a filtered frozen install passed
# without it (checked 2026-12-10).
COPY services/ingest/package.json services/ingest/
COPY infra/package.json infra/
# Install only what analyst-api needs. The CDK toolchain in infra/ stays out of the image build.
RUN pnpm install --frozen-lockfile --filter @mel/analyst-api...

COPY tsconfig.base.json ./
COPY packages/event-contract packages/event-contract
COPY services/analyst-api services/analyst-api
RUN pnpm --filter @mel/analyst-api build \
 && pnpm --filter @mel/analyst-api --prod deploy /out

FROM node:22.23.5-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=10001:10001 /out/ ./
USER 10001:10001
EXPOSE 8080
CMD ["node", "dist/server.js"]
