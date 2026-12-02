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
COPY --chown=node:node services/catalog-service/package.json ./services/catalog-service/package.json
COPY --chown=node:node services/community-service/package.json ./services/community-service/package.json
COPY --chown=node:node services/notification-service/package.json ./services/notification-service/package.json
RUN npm ci --ignore-scripts
COPY --chown=node:node services/identity-service/tests/helpers/tls-certificate.ts ./services/identity-service/tests/helpers/tls-certificate.ts

FROM deps AS dev
ENV NODE_ENV=development
ENV NEXT_TELEMETRY_DISABLED=1
USER node
COPY --chown=node:node packages/contracts ./packages/contracts
COPY --chown=node:node apps/customer-web ./apps/customer-web
RUN mkdir -p /app/apps/customer-web/.next
WORKDIR /app/apps/customer-web
EXPOSE 3000
CMD ["npx", "next", "dev", "--hostname", "0.0.0.0", "--port", "3000"]

FROM deps AS builder
ENV NEXT_OUTPUT_STANDALONE=true
ENV NEXT_TELEMETRY_DISABLED=1
USER node
COPY --chown=node:node packages/contracts ./packages/contracts
COPY --chown=node:node apps/customer-web ./apps/customer-web
RUN npm run build --workspace=apps/customer-web

FROM base AS prd
ENV NODE_ENV=production
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
ENV NEXT_TELEMETRY_DISABLED=1
USER node

RUN mkdir -p /app/apps/customer-web/.next
COPY --from=builder --chown=node:node /app/apps/customer-web/.next/standalone ./
COPY --from=builder --chown=node:node /app/apps/customer-web/.next/static ./apps/customer-web/.next/static
COPY --from=builder --chown=node:node /app/apps/customer-web/public ./apps/customer-web/public

WORKDIR /app/apps/customer-web
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || '3000') + '/api/movies').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "server.js"]
