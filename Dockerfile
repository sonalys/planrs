# syntax=docker/dockerfile:1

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

COPY --from=builder /app/target/release/planrs /usr/local/bin/planrs

ENV RUST_LOG=info
EXPOSE 3000
USER 10001:10001

ENTRYPOINT ["/usr/local/bin/planrs"]
