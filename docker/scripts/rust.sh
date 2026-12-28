#!/usr/bin/env bash
# Rust via rustup into /opt (not $HOME) so every container UID (docker run
# --user) shares one toolchain. PATH is set by the Dockerfile ENV.
set -euo pipefail
# The toolchain name must equal the rust-toolchain.toml channel ("1.91", not
# "1.91.0"), or rustup tries to download another one on first use.
V="${RUST_VERSION:-1.91}"
export CARGO_HOME=/opt/cargo RUSTUP_HOME=/opt/rustup
curl -fsSL https://sh.rustup.rs \
  | sh -s -- -y --no-modify-path --profile minimal --default-toolchain "$V" \
      --component clippy --component rustfmt
# Static musl builds of shim/ and gatekeeper/ (their footprint tests).
/opt/cargo/bin/rustup target add "$(uname -m)-unknown-linux-musl"
# Writable by any UID: cargo writes its registry/git caches under CARGO_HOME,
# and rustup installs a newer pinned channel into RUSTUP_HOME on first use.
chmod -R a+rwX /opt/cargo /opt/rustup
/opt/cargo/bin/rustc --version | sed -n '1p'
/opt/cargo/bin/cargo --version | sed -n '1p'
