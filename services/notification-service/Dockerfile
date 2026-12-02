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
COPY --chown=node:node packages/test-harness/package.json ./packages/test-harness/package.json
COPY --chown=node:node packages/ui/package.json ./packages/ui/package.json
COPY --chown=node:node services/cinema-core/package.json ./services/cinema-core/package.json
COPY --chown=node:node services/edge-signer/package.json ./services/edge-signer/package.json
COPY --chown=node:node services/identity-service/package.json ./services/identity-service/package.json
COPY --chown=node:node services/notification-service/package.json ./services/notification-service/package.json
COPY --chown=node:node services/catalog-service/package.json ./services/catalog-service/package.json
COPY --chown=node:node services/community-service/package.json ./services/community-service/package.json
RUN npm ci --ignore-scripts

FROM base AS prd-deps
USER node
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node apps/customer-web/package.json ./apps/customer-web/package.json
COPY --chown=node:node packages/contracts/package.json ./packages/contracts/package.json
COPY --chown=node:node packages/design-tokens/package.json ./packages/design-tokens/package.json
COPY --chown=node:node packages/shared-logic/package.json ./packages/shared-logic/package.json
COPY --chown=node:node packages/test-harness/package.json ./packages/test-harness/package.json
COPY --chown=node:node packages/ui/package.json ./packages/ui/package.json
COPY --chown=node:node services/cinema-core/package.json ./services/cinema-core/package.json
COPY --chown=node:node services/edge-signer/package.json ./services/edge-signer/package.json
COPY --chown=node:node services/identity-service/package.json ./services/identity-service/package.json
COPY --chown=node:node services/notification-service/package.json ./services/notification-service/package.json
COPY --chown=node:node services/catalog-service/package.json ./services/catalog-service/package.json
COPY --chown=node:node services/community-service/package.json ./services/community-service/package.json
RUN npm ci --omit=dev --workspace=@platform/notification-service --workspace=@platform/contracts --include-workspace-root --ignore-scripts

FROM deps AS dev
ENV NODE_ENV=development
USER node
COPY --chown=node:node packages/contracts ./packages/contracts
COPY --chown=node:node services/notification-service ./services/notification-service
COPY --chown=node:node services/identity-service/tests/helpers/tls-certificate.ts ./services/identity-service/tests/helpers/tls-certificate.ts
WORKDIR /app/services/notification-service
EXPOSE 4020
CMD ["node", "src/runtime.ts"]

FROM base AS prd
ENV NODE_ENV=production
USER node
COPY --from=prd-deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./package.json
COPY --chown=node:node packages/contracts/package.json ./packages/contracts/package.json
COPY --chown=node:node packages/contracts/src ./packages/contracts/src
COPY --chown=node:node services/notification-service/package.json ./services/notification-service/package.json
COPY --chown=node:node services/notification-service/src ./services/notification-service/src
COPY --chown=node:node services/notification-service/drizzle ./services/notification-service/drizzle
WORKDIR /app/services/notification-service
EXPOSE 4020
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.NOTIFICATION_PORT || '4020') + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "src/runtime.ts"]
