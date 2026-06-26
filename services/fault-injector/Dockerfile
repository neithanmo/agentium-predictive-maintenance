# syntax=docker/dockerfile:1.7
FROM rust:1.88-slim-bookworm AS builder
WORKDIR /src
RUN apt-get update && apt-get install -y --no-install-recommends pkg-config libssl-dev ca-certificates && rm -rf /var/lib/apt/lists/*
COPY rust-toolchain.toml Cargo.toml ./
COPY services ./services
RUN cargo build --release --bin fault-injector

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
COPY --from=builder /src/target/release/fault-injector /usr/local/bin/fault-injector
ENV PORT=8080 LEDGER_DB_PATH=/data/fault-injector/ledger.sqlite
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/fault-injector"]
