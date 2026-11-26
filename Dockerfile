# syntax=docker/dockerfile:1

# Build the web frontend. The WASM bindings in web/src/wasm are checked in, so
# this stage only needs Bun and the locked frontend dependencies.
FROM oven/bun:1 AS web

WORKDIR /web

COPY web/package.json web/bun.lock ./
RUN bun install --frozen-lockfile

COPY web/ ./
RUN bun run build

FROM rust:1.100-bookworm AS builder

WORKDIR /app

# Copy the workspace manifests, crates, migrations, and server sources needed to
# build the release binary.
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY migrations ./migrations
COPY src ./src

RUN cargo build --release --locked --bin planrs

FROM debian:bookworm-slim AS runtime

RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 10001 planrs \
    && useradd --system --uid 10001 --gid planrs --no-create-home \
        --shell /usr/sbin/nologin planrs

WORKDIR /app

COPY --from=builder /app/target/release/planrs /usr/local/bin/planrs
# Serve the built frontend from the API process so the workspace is reachable on
# a single host and port.
COPY --from=web /web/dist /app/web

ENV RUST_LOG=info \
    PLANRS_WEB_DIR=/app/web
EXPOSE 3000
USER 10001:10001

ENTRYPOINT ["/usr/local/bin/planrs"]
