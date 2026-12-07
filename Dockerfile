# syntax=docker/dockerfile:1

# Build the server binary and the wasm-bindgen package from one Rust toolchain.
FROM rust:1.100-bookworm AS builder

WORKDIR /app

# Copy the workspace manifests, crates, migrations, and server sources needed to
# build the release binary and the WebAssembly module. The plugin host's
# bindings are generated from the WIT world at compile time (DR-0072,
# crates/planrs-plugins/src/runtime/host.rs reads ../../wit/planrs-plugin).
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY migrations ./migrations
COPY src ./src
COPY wit ./wit

RUN cargo build --release --locked --bin planrs
RUN rustup target add wasm32-unknown-unknown \
    && cargo install wasm-bindgen-cli --version 0.2.130 --locked
RUN cargo build --profile wasm-release --locked --target wasm32-unknown-unknown --lib \
    && wasm-bindgen --target web --typescript \
        --remove-name-section --remove-producers-section \
        target/wasm32-unknown-unknown/wasm-release/planrs.wasm \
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
RUN bun install --frozen-lockfile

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
