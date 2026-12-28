# claude-fleet network gateway: Envoy + fleet-gatekeeper (gatekeeper/README.md).
# Build context is the repo root. Pins: docker/versions.yaml (envoy, gatekeeper_rust).

FROM rust:1.91-alpine@sha256:45c1c35cd364b8055e9e86f8ecd3e8c874b2dcb658d8a4f94b5d111aa0d651a2 AS build
RUN apk add --no-cache musl-dev
# Use the image's toolchain rather than letting rust-toolchain.toml download one.
ENV RUSTUP_TOOLCHAIN=${RUST_VERSION}
WORKDIR /src/gatekeeper
COPY gatekeeper/ ./
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/gatekeeper/target \
    cargo build --release --locked && install -D target/release/fleet-gatekeeper /out/fleet-gatekeeper

FROM envoyproxy/envoy:v1.40.2@sha256:8de97e654644827d62afdbf7e1d3dc9fee01a8690d410dd1c63a30dc6b6cecbb
COPY --from=build /out/fleet-gatekeeper /usr/local/bin/fleet-gatekeeper
# The app runs this as the host user's uid (not 101) with a tmpfs over
# /var/lib/gatekeeper. The tmpfs takes the mount point's owner and mode (seen with
# Docker 28), so the state dirs are world-writable (sticky) for any uid, with or
# without the tmpfs. /run/gatekeeper is the app's bind-mounted control dir.
RUN mkdir -p /var/lib/gatekeeper/xds /run/gatekeeper /etc/gatekeeper/tls \
    && chown 1000:1000 /var/lib/gatekeeper /var/lib/gatekeeper/xds /run/gatekeeper \
    && chmod 1777 /var/lib/gatekeeper /var/lib/gatekeeper/xds /run/gatekeeper
USER 101:101
ENV GATEKEEPER_ENVOY=/usr/local/bin/envoy
ENTRYPOINT ["/usr/local/bin/fleet-gatekeeper"]
