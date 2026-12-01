FROM node:24.19.0-slim

WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/contracts/package.json packages/contracts/package.json
COPY services/cinema-core/package.json services/cinema-core/package.json

RUN npm ci --workspace=@platform/contracts --workspace=@platform/cinema-core --include-workspace-root

COPY packages/contracts packages/contracts
COPY services/cinema-core services/cinema-core

WORKDIR /app/services/cinema-core
ENV NODE_ENV=production
EXPOSE 4022

HEALTHCHECK --interval=10s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4022) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["npm", "run", "start"]
