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
RUN npm ci --ignore-scripts

FROM deps AS dev
ENV NODE_ENV=development
USER node
COPY --chown=node:node packages/contracts ./packages/contracts
COPY --chown=node:node services/notification-service ./services/notification-service
WORKDIR /app/services/notification-service
EXPOSE 4020
CMD ["node", "src/runtime.ts"]
