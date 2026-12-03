# syntax=docker/dockerfile:1

FROM node:24.19.0-slim AS base
WORKDIR /app
RUN chown node:node /app

FROM base AS deps
USER node
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node apps/customer-web/package.json ./apps/customer-web/package.json
COPY --chown=node:node packages/contracts/package.json ./packages/contracts/package.json
COPY --chown=node:node packages/design-tokens/package.json ./packages/design-tokens/package.json
COPY --chown=node:node packages/shared-logic/package.json ./packages/shared-logic/package.json
COPY --chown=node:node packages/ui/package.json ./packages/ui/package.json
COPY --chown=node:node services/identity-service/package.json ./services/identity-service/package.json
COPY --chown=node:node services/catalog-service/package.json ./services/catalog-service/package.json
COPY --chown=node:node services/cinema-core/package.json ./services/cinema-core/package.json
COPY --chown=node:node services/community-service/package.json ./services/community-service/package.json
COPY --chown=node:node packages/test-harness/package.json ./packages/test-harness/package.json
COPY --chown=node:node services/edge-signer/package.json ./services/edge-signer/package.json
COPY --chown=node:node services/notification-service/package.json ./services/notification-service/package.json
RUN npm ci --ignore-scripts

FROM deps AS dev
ENV NODE_ENV=development
USER node
COPY --chown=node:node packages/contracts ./packages/contracts
COPY --chown=node:node services/cinema-core ./services/cinema-core
WORKDIR /app/services/cinema-core
EXPOSE 4022
HEALTHCHECK --interval=10s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4022) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["npm", "run", "start"]

FROM deps AS builder
USER node
COPY --chown=node:node packages/contracts ./packages/contracts
COPY --chown=node:node services/cinema-core ./services/cinema-core
RUN npm run build --workspace=@platform/cinema-core && \
    mkdir -p /app/services/cinema-core/dist/db/migrations /app/services/cinema-core/dist/infrastructure/migrations && \
    cp -r /app/services/cinema-core/src/db/migrations/* /app/services/cinema-core/dist/db/migrations/ && \
    cp -r /app/services/cinema-core/src/infrastructure/migrations/* /app/services/cinema-core/dist/infrastructure/migrations/

FROM base AS prd-deps
USER node
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node apps/customer-web/package.json ./apps/customer-web/package.json
COPY --chown=node:node packages/contracts/package.json ./packages/contracts/package.json
COPY --chown=node:node packages/design-tokens/package.json ./packages/design-tokens/package.json
COPY --chown=node:node packages/shared-logic/package.json ./packages/shared-logic/package.json
COPY --chown=node:node packages/ui/package.json ./packages/ui/package.json
COPY --chown=node:node services/identity-service/package.json ./services/identity-service/package.json
COPY --chown=node:node services/catalog-service/package.json ./services/catalog-service/package.json
COPY --chown=node:node services/cinema-core/package.json ./services/cinema-core/package.json
COPY --chown=node:node services/community-service/package.json ./services/community-service/package.json
COPY --chown=node:node packages/test-harness/package.json ./packages/test-harness/package.json
COPY --chown=node:node services/edge-signer/package.json ./services/edge-signer/package.json
COPY --chown=node:node services/notification-service/package.json ./services/notification-service/package.json
RUN npm ci --omit=dev --workspace=@platform/cinema-core --workspace=@platform/contracts --include-workspace-root --ignore-scripts

FROM base AS prd
ENV NODE_ENV=production
USER node
COPY --from=prd-deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./package.json
COPY --chown=node:node packages/contracts/package.json ./packages/contracts/package.json
COPY --chown=node:node packages/contracts/src ./packages/contracts/src
COPY --chown=node:node services/cinema-core/package.json ./services/cinema-core/package.json
COPY --from=builder --chown=node:node /app/services/cinema-core/dist ./services/cinema-core/dist
WORKDIR /app/services/cinema-core
EXPOSE 4022
HEALTHCHECK --interval=10s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4022) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "dist/main.js"]
