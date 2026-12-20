# Hasura CLI image — migrations, seeds and metadata tooling.
#
# Base image is pinned by digest; the tag stays in the reference so Dependabot can
# track it. Never add a trailing `# …` comment to a FROM line: the Dockerfile
# parser reads it as extra FROM arguments and fails the build.
# THE IMAGE RUNS AS A NON-ROOT USER AND CONTAINS ONLY THE HASURA PROJECT, never
# the repository (no .env files, keys, CI config or docs).
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e

# --no-install-recommends keeps the package set minimal; the apt cache is
# removed so the layer does not ship package indexes. postgresql-client (psql)
# is what bin/prepare-test-db uses to grant and revoke the hasura role's DDL
# window around the test migrations.
# socat is gone: it was only needed for the Hasura v1.x loopback port
# workaround (see start.sh), and Hasura v2.47.0 binds where it is told.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        jq \
        postgresql-client \
    && rm -rf /var/lib/apt/lists/*

# Hasura CLI directly from GitHub releases. Pinned to match the graphql-engine
# server version (v2.47.0), with the release checksum verified: an unpinned
# `latest` drifts silently and a CLI/server skew breaks `migrate apply`.
ARG HASURA_CLI_VERSION=v2.47.0
ARG HASURA_CLI_SHA256=e1beb64a22ee90af6d1375bfd4d20a1f867706ab2c2090c7ecbda284bff77db6
RUN curl -fsSL "https://github.com/hasura/graphql-engine/releases/download/${HASURA_CLI_VERSION}/cli-hasura-linux-amd64" -o /usr/local/bin/hasura \
    && echo "${HASURA_CLI_SHA256}  /usr/local/bin/hasura" | sha256sum -c - \
    && chmod 0755 /usr/local/bin/hasura

# Pinned yq (used by bin/prepare-test-db instead of downloading it at runtime).
RUN ARCH=$(case "$(uname -m)" in aarch64|arm64) echo arm64;; *) echo amd64;; esac) \
    && YQ_SHA256=$(case "${ARCH}" in arm64) echo 8c12fcc10e14774ca6624cc282f092a526568b036fe1192258c3aecbad56d063;; *) echo 6dc2d0cd4e0caca5aeffd0d784a48263591080e4a0895abe69f3a76eb50d1ba3;; esac) \
    && curl -fsSL "https://github.com/mikefarah/yq/releases/download/v4.44.1/yq_linux_${ARCH}" -o /usr/local/bin/yq \
    && echo "${YQ_SHA256}  /usr/local/bin/yq" | sha256sum -c - \
    && chmod 0755 /usr/local/bin/yq

# Non-root runtime user; the CLI keeps its downloaded console assets in $HOME.
RUN useradd --system --create-home --uid 10001 --shell /usr/sbin/nologin hasura

WORKDIR /app

# Copy only what the Hasura CLI needs — never `COPY . .`.
COPY --chown=hasura:hasura config.yaml ./
COPY --chown=hasura:hasura migrations/ ./migrations/
COPY --chown=hasura:hasura metadata/ ./metadata/
COPY --chown=hasura:hasura seeds/ ./seeds/
COPY --chown=hasura:hasura bin/ ./bin/
COPY --chown=hasura:hasura start.sh ./
RUN chmod 0755 ./start.sh ./bin/*

USER hasura

CMD ["./start.sh"]
