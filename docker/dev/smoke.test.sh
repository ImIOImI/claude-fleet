#!/usr/bin/env bash
# Smoke the dev runner image AS THE NON-ROOT fleet USER — the real regression
# guard is a tool installed root-only that `fleet` can't reach on PATH.
# Usage: docker/dev/smoke.test.sh [image-tag]
set -euo pipefail
IMG="${1:-claude-fleet/runner-dev:test}"

run() { docker run --rm --user fleet --entrypoint bash "$IMG" -lc "$1"; }

echo "== dev runner smoke ($IMG, user=fleet) =="
# Base-image env contract, inherited FROM base (docker/Dockerfile): the
# classic-renderer pin (no fullscreen). Guards against the ENV being renamed/dropped in a
# Dockerfile refactor. See SPEC §4.
run '[ "$CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN" = "1" ] && echo "CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: ok"'
run 'printf "protocol=https\nhost=github.com\n\n" | GH_TOKEN=smoke-tok git credential fill | grep -qx "password=smoke-tok" && echo "git credential helper (gh): ok"'
run 'pi --version         | sed -n "1p"'
run 'fdfind --version     | sed -n "1p"'
run 'gh --version         | sed -n "1p"'
run 'gcc --version        | sed -n "1p"'
run 'g++ --version        | sed -n "1p"'
run 'make --version       | sed -n "1p"'
run 'pkg-config --version | sed -n "1p"'
run 'pkg-config --exists libsecret-1 && echo "libsecret-1: ok"'
run 'python3 --version    | sed -n "1p"'
run 'pip3 --version       | sed -n "1p"'
run 'uv --version         | sed -n "1p"'
run 'go version           | sed -n "1p"'
run 'cargo --version      | sed -n "1p"'
run 'rustc --version      | sed -n "1p"'
# The repo's rust-toolchain.toml channel is preinstalled (no download on first
# cargo), and fleet can build: cargo writes caches under CARGO_HOME.
run 'd=$(mktemp -d) && cd "$d" && printf "[toolchain]\nchannel = \"1.91\"\n" > rust-toolchain.toml && cargo init -q --name smoke && cargo build -q --offline && ./target/debug/smoke && echo "cargo build as fleet (1.91): ok"'
run 'd=$(mktemp -d) && cd "$d" && cargo init -q --name smoke && cargo build -q --offline --target "$(uname -m)-unknown-linux-musl" && echo "musl target: ok"'
run 'touch "$RUSTUP_HOME/.w" "$CARGO_HOME/.w" && echo "rustup/cargo homes writable: ok"'
run 'command -v Xvfb xvfb-run'
run '/sbin/ldconfig -p | grep -q "libgtk-3.so.0 " && echo "libgtk-3: ok"'
run 'xvfb-run -a true && echo "xvfb-run: ok"'
echo "== all toolchains reachable as fleet =="
