# The allowance biller's image. Build context is the repo root:
#   docker compose -f deploy/allow/docker-compose.yml build
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY web ./web
COPY scripts ./scripts
# The /rattle page is built from these two (scripts/rattle-page.mjs).
COPY docs/rattle-checks.json ./docs/
COPY core/bin/built.json ./core/bin/
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# The proved program (core/README.md). Runs only with CHARTER_CORE_PULL or CHARTER_CORE_REFUND shadow or on.
COPY core/bin ./core/bin
COPY package.json ./
USER node
CMD ["node", "dist/allow/main.js"]
