# syntax=docker/dockerfile:1

# Build the server binary and the wasm-bindgen package from one Rust toolchain.
FROM rust:1.100-bookworm AS builder

WORKDIR /app

# Install the WASM target and wasm-bindgen-cli before copying sources so code
# changes never invalidate the toolchain layer (DR-0080).
RUN rustup target add wasm32-unknown-unknown \
    && cargo install wasm-bindgen-cli --version 0.2.130 --locked

# Copy only manifests first and pre-build third-party dependencies into a
# cacheable layer (works with both BuildKit and classic/Podman builders).
COPY Cargo.toml Cargo.lock ./
COPY crates/authz/Cargo.toml ./crates/authz/Cargo.toml
COPY crates/planrs-api/Cargo.toml ./crates/planrs-api/Cargo.toml
COPY crates/planrs-auth/Cargo.toml ./crates/planrs-auth/Cargo.toml
COPY crates/planrs-automation/Cargo.toml ./crates/planrs-automation/Cargo.toml
COPY crates/planrs-crdt/Cargo.toml ./crates/planrs-crdt/Cargo.toml
COPY crates/planrs-link-preview/Cargo.toml ./crates/planrs-link-preview/Cargo.toml
COPY crates/planrs-local-graphql/Cargo.toml ./crates/planrs-local-graphql/Cargo.toml
COPY crates/planrs-net/Cargo.toml ./crates/planrs-net/Cargo.toml
COPY crates/planrs-plugins/Cargo.toml ./crates/planrs-plugins/Cargo.toml
COPY crates/planrs-richtext/Cargo.toml ./crates/planrs-richtext/Cargo.toml
COPY crates/planrs-themes/Cargo.toml ./crates/planrs-themes/Cargo.toml
COPY crates/planrs-wasm/Cargo.toml ./crates/planrs-wasm/Cargo.toml

RUN mkdir -p src \
      crates/authz/src crates/planrs-api/src crates/planrs-auth/src \
      crates/planrs-automation/src crates/planrs-crdt/src \
      crates/planrs-link-preview/src crates/planrs-local-graphql/src \
      crates/planrs-net/src crates/planrs-plugins/src/bin \
      crates/planrs-richtext/src crates/planrs-themes/src/bin \
      crates/planrs-wasm/src \
    && printf 'fn main() {}\n' > src/main.rs \
    && printf '' > src/lib.rs \
    && printf 'fn main() {}\n' > crates/planrs-plugins/src/bin/planrs-plugin.rs \
    && printf 'fn main() {}\n' > crates/planrs-themes/src/bin/planrs-theme.rs \
    && for c in authz planrs-api planrs-auth planrs-automation planrs-crdt \
                planrs-link-preview planrs-local-graphql planrs-net \
                planrs-plugins planrs-richtext planrs-themes planrs-wasm; do \
         printf '' > "crates/$c/src/lib.rs"; \
       done \
    && cargo build --release --locked --bin planrs \
    && cargo build -p planrs-wasm --profile wasm-release --locked --target wasm32-unknown-unknown --lib \
    && for p in planrs authz planrs-api planrs-auth planrs-automation planrs-crdt \
                planrs-link-preview planrs-net planrs-plugins planrs-richtext planrs-themes; do \
         cargo clean --release -p "$p"; \
       done \
    && for p in authz planrs-api planrs-auth planrs-automation planrs-crdt \
                planrs-local-graphql planrs-richtext planrs-wasm; do \
         cargo clean --profile wasm-release --target wasm32-unknown-unknown -p "$p"; \
       done \
    && rm -rf src crates/*/src

# Copy the real workspace crates, migrations, server sources, and WIT world.
# The plugin host's bindings are generated from the WIT world at compile time
# (DR-0072, crates/planrs-plugins/src/runtime/host.rs reads ../../wit/planrs-plugin).
COPY crates ./crates
COPY migrations ./migrations
COPY src ./src
COPY wit ./wit

RUN cargo build --release --locked --bin planrs
RUN cargo build -p planrs-wasm --profile wasm-release --locked --target wasm32-unknown-unknown --lib \
    && wasm-bindgen --target web --typescript \
        --out-name planrs \
        --remove-name-section --remove-producers-section \
        target/wasm32-unknown-unknown/wasm-release/planrs_wasm.wasm \
        --out-dir /wasm \
    && if command -v wasm-opt >/dev/null 2>&1; then \
        wasm-opt -Oz \
            --enable-bulk-memory \
            --enable-sign-ext \
            --enable-nontrapping-float-to-int \
            --enable-reference-types \
            --enable-multivalue \
            /wasm/planrs_bg.wasm -o /wasm/planrs_bg.opt.wasm \
        && mv -f /wasm/planrs_bg.opt.wasm /wasm/planrs_bg.wasm; \
    fi

# Build the web frontend. The WASM bindings are generated above, so this stage
# only needs Bun and the locked frontend dependencies.
FROM oven/bun:1 AS web

WORKDIR /web

# The patches bun applies while installing (DR-0075) must be there first.
COPY web/package.json web/bun.lock ./
COPY web/patches ./patches
RUN bun install --frozen-lockfile --prefer-offline

COPY web/ ./
COPY --from=builder /wasm ./src/wasm
RUN bun run build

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
# Uploaded file bytes (FR-BLOB-040). Mount a volume here so they outlive the
# container.
RUN mkdir -p /app/data/blobs && chown -R 10001:10001 /app/data

ENV RUST_LOG=info \
    PLANRS_WEB_DIR=/app/web \
    PLANRS_BLOB_DIR=/app/data/blobs
EXPOSE 3000
USER 10001:10001

ENTRYPOINT ["/usr/local/bin/planrs"]
