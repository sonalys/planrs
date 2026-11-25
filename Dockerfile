FROM rust:1.100-bookworm AS builder

WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY migrations ./migrations
COPY src ./src
RUN cargo build --release --bin planrs

FROM debian:bookworm-slim

COPY --from=builder /app/target/release/planrs /usr/local/bin/planrs
ENV RUST_LOG=info
EXPOSE 3000
USER 10001:10001
ENTRYPOINT ["/usr/local/bin/planrs"]
