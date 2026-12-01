FROM node:24.19.0-slim

WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/contracts/package.json packages/contracts/package.json
COPY services/catalog-service/package.json services/catalog-service/package.json

RUN npm ci --workspace=@platform/contracts --workspace=@platform/catalog-service --include-workspace-root

COPY packages/contracts packages/contracts
COPY services/catalog-service services/catalog-service

WORKDIR /app/services/catalog-service
ENV NODE_ENV=production
EXPOSE 4021

HEALTHCHECK --interval=10s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4021) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["npm", "run", "start"]
