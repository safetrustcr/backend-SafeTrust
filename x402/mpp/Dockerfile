FROM node:24-bookworm-slim AS build

WORKDIR /app
COPY x402/mpp/package.json x402/mpp/package-lock.json ./
RUN npm ci

COPY x402/mpp/tsconfig.json ./
COPY x402/mpp/src ./src
RUN npm run build

FROM node:24-bookworm-slim AS runtime

WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*

COPY x402/mpp/package.json x402/mpp/package-lock.json ./
RUN npm ci --omit=dev

COPY --from=build /app/dist ./dist

ENV NODE_ENV=production
EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=10s --start-period=10s --retries=3 \
  CMD curl -f http://localhost:3001/health || exit 1

USER node
CMD ["node", "dist/server.js"]
