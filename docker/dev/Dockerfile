# syntax=docker/dockerfile:1
# Dev runner image — the base claude-fleet runner + a polyglot dev toolchain:
# GitHub CLI (gh), C/C++ build-essential, Python + uv, Go, Rust (rustup), the
# Playwright browser system libraries, and Xvfb + GTK for headless Electron.
# Builds the app's native modules (better-sqlite3, node-pty, keytar), runs
# `npx electron-rebuild`, runs the e2e suite (browsers install non-root at
# runtime via `npx playwright install`), and screenshots the app (`ui:shot`).
#
# Built FROM the published base (NOT devops — so it carries none of the
# cloud/k8s tooling). Build with the REPO ROOT as context so docker/scripts/
# are reachable.
ARG BASE_IMAGE=ghcr.io/imioimi/claude-fleet/runner:latest
FROM ${BASE_IMAGE}

# Tool versions — defaults mirror docker/versions.yaml; CI passes them via
# --build-arg from that file so there's one source of truth.
ARG GH_VERSION=2.87.3
ARG GO_VERSION=1.27.4
ARG RUST_VERSION=1.91
ARG UV_VERSION=0.5.14

# Capability metadata — claude-fleet surfaces image labels as searchable chips
# in the workspace image picker.
LABEL org.opencontainers.image.title="claude-fleet runner · dev" \
      org.opencontainers.image.description="Base claude-fleet runner + polyglot dev toolchain: GitHub CLI (gh), C/C++ build-essential, Python + uv, Go, Rust (rustup), Playwright browser system libs, and Xvfb + GTK for headless Electron. Builds the app's native modules, runs its test suite, and screenshots its UI." \
      com.claude-fleet.variant="dev" \
      com.claude-fleet.capabilities="gh gcc g++ make pkg-config python3 pip uv go rust cargo playwright-deps electron-rebuild xvfb electron-ui"

# Toolchain roots any container UID (docker run --user) can use; PATH picks up
# each toolchain's bin (/etc/profile.d repeats it, since /etc/profile resets
# PATH in login shells).
ENV GOTOOLCHAIN=local \
    CARGO_HOME=/opt/cargo \
    RUSTUP_HOME=/opt/rustup \
    PATH=/usr/local/go/bin:/opt/cargo/bin:/usr/local/bin:$PATH

USER root
COPY docker/scripts/ /opt/install-scripts/
# Installers hit GitHub releases (gh/rust/go/uv) → anonymous builds risk the
# 60 req/hr/IP limit. Mount CI's token as a BuildKit secret (optional; keeps
# it out of image layers).
RUN --mount=type=secret,id=github_token set -eux; \
    if [ -f /run/secrets/github_token ]; then \
      GITHUB_TOKEN="$(cat /run/secrets/github_token)"; export GITHUB_TOKEN; \
    fi; \
    cd /opt/install-scripts; \
    bash gh.sh; \
    bash dev-build.sh; \
    bash go.sh; \
    bash rust.sh; \
    bash uv.sh; \
    rm -rf /opt/install-scripts; \
    printf 'export PATH="/usr/local/go/bin:/opt/cargo/bin:$PATH"\n' > /etc/profile.d/dev-toolchains.sh

# Back to the unprivileged fleet user. ENTRYPOINT (tini) + CMD (broker) are
# inherited from the base — still a fleet runner, just with a dev toolchain.
USER fleet
WORKDIR /workspace
