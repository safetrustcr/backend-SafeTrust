# ── Stage 1: Build ────────────────────────────────────────────────────────────
# Base images are pinned by digest; the tag stays in the reference so Dependabot
# can track it. Never add a trailing `# …` comment to a FROM line: the Dockerfile
# parser reads it as extra FROM arguments and fails the build.
FROM node:26-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9 AS builder

# Build context is the repo root, so source paths are repo-root relative.
WORKDIR /app

# 1. Node dependencies first (cached until package.json changes).
COPY webhook/package*.json ./webhook/
RUN cd webhook && npm ci --ignore-scripts

# 2. TypeScript sources + config.
COPY webhook/tsconfig.json ./webhook/
COPY webhook/src/ ./webhook/src/

# 3. Compile TypeScript. No native addon remains: the Rust crates were replaced
#    with TypeScript (#755/#816) and the official @x402 packages (#767), so this
#    image needs no Rust toolchain and no crate artifacts.
RUN cd webhook && npm run build

# ── Stage 2: Production ───────────────────────────────────────────────────────
FROM node:26-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9 AS production

WORKDIR /app/webhook

# No extra binaries: the health check below uses Node's built-in fetch. The
# base image ships curl, so remove it — nothing in the runtime needs it and it
# is one more download tool an attacker could use.
RUN apt-get update \
    && apt-get upgrade -y --with-new-pkgs --no-install-recommends \
    && if dpkg -s curl >/dev/null 2>&1; then apt-get purge -y curl; fi \
    && rm -rf /var/lib/apt/lists/*

COPY webhook/package*.json ./
RUN npm ci --omit=dev --ignore-scripts
# npm is only needed during image construction, not in the production runtime.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

COPY --from=builder /app/webhook/dist ./dist

# node user/group already exists in the official Node image.
USER node

# One port definition for the image, Compose and the health check. Compose
# publishes this on 127.0.0.1 and sets PORT to the matching container port.
ARG PORT=3000
ENV PORT=${PORT}
EXPOSE ${PORT}

# Node instead of curl: the production image has no curl.
HEALTHCHECK --interval=30s --timeout=10s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health/live').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "dist/index.js"]
