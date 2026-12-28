# ─── Stage 1: build the in-container broker binary ───────────────────────
# The broker is claude-fleet's session multiplexer. It owns every claude
# PTY inside the container and exposes them over a Unix socket the host
# attaches to instead of running `docker exec claude` directly. This
# stage compiles the Go binary against the broker module at //broker.
#
# The image is built with the REPO ROOT as build context (see the CI
# workflow and the host's local-build fallback), so paths below are
# relative to claude-fleet/.
FROM golang:1.22-alpine AS broker-build

WORKDIR /src
COPY broker/go.mod broker/go.sum ./
RUN go mod download
COPY broker/ .
# CGO disabled → fully static binary. ldflags strip debug info to keep
# the runtime image small (~6 MB instead of ~20 MB).
RUN CGO_ENABLED=0 go build -ldflags="-s -w" -o /out/broker ./cmd/broker

# ─── Stage 1b: fleet-shim (static musl) ──────────────────────────────────
# The workspace end of the mTLS link to the network gateway (shim/README.md).
# The broker starts it only when FLEET_SHIM_GATEWAY is set. Same rust:alpine
# pin as docker/gateway/Dockerfile (docker/versions.yaml gatekeeper_rust).
FROM rust:1.91-alpine@sha256:45c1c35cd364b8055e9e86f8ecd3e8c874b2dcb658d8a4f94b5d111aa0d651a2 AS shim-build
RUN apk add --no-cache musl-dev
ENV RUSTUP_TOOLCHAIN=${RUST_VERSION}
WORKDIR /src/shim
COPY shim/ ./
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/shim/target \
    cargo build --release --locked && install -D target/release/fleet-shim /out/fleet-shim

# ─── Stage 2: runtime image ──────────────────────────────────────────────
FROM node:22-bookworm-slim

ARG USER_UID=1000
ARG USER_GID=1000

RUN apt-get update && apt-get install -y --no-install-recommends \
      git \
      ca-certificates \
      curl \
      ripgrep \
      fd-find \
      jq \
      less \
      socat \
      tini \
    && rm -rf /var/lib/apt/lists/*

# Docker CLI + compose/buildx plugins for workspaces with Docker access; the
# daemon is the host's, reached through the workspace's proxy (DOCKER_HOST).
# Versions mirror docker/versions.yaml.
ARG DOCKER_CLI_VERSION=28.3.3
ARG DOCKER_COMPOSE_VERSION=2.39.2
ARG DOCKER_BUILDX_VERSION=0.26.1
COPY docker/scripts/_arch.sh docker/scripts/docker-cli.sh /tmp/install-scripts/
RUN DOCKER_CLI_VERSION=${DOCKER_CLI_VERSION} DOCKER_COMPOSE_VERSION=${DOCKER_COMPOSE_VERSION} DOCKER_BUILDX_VERSION=${DOCKER_BUILDX_VERSION} \
      bash /tmp/install-scripts/docker-cli.sh \
 && rm -rf /tmp/install-scripts

# Claude is pinned, not pulled fresh on every build. The "Managed
# settings require approval" startup gate that claude 2.1.150 added
# (when an org pushes a privileged setting like
# OTEL_EXPORTER_OTLP_LOGS_ENDPOINT down to the client) was unnavigable
# over our broker PTY in 2.1.150 — Enter / arrows / digit-plus-Enter
# all reached claude (echo confirmed) but the prompt didn't advance.
# 2.1.169 fixed navigation; the pin protects against silent regressions
# in this code path — bump deliberately, after re-verifying the prompt
# navigates over a PTY against a built image (see issue #65 for the
# test recipe).
# Remote session attribution relies on this version's `attribution` setting and inline
# --settings; src/host/attributionClaude.test.ts re-checks both against the installed claude.
RUN npm install -g @anthropic-ai/claude-code@2.1.281

# Pi: the other agent a workspace can pick (model endpoints only). The broker runs
# it when the container is created with CLAUDE_FLEET_BROKER_CLAUDE=pi. Pinned:
# fleet's extension (src/main/pi/) uses its extension API. PI_OFFLINE stops its
# startup calls to pi.dev; the tools it would otherwise download are ripgrep and fd-find above.
RUN npm install -g @earendil-works/pi-coding-agent@1.10.0
ENV PI_OFFLINE=1

# Force claude's classic renderer. Fullscreen (alternate screen + mouse
# tracking) breaks drag-select copy and right-click paste in xterm.js, and
# fresh installs, trials, feature flags or managed settings can turn it on.
# This env var outranks all of them, including `/tui fullscreen`.
ENV CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1

# The node:22 base ships a 'node' user at UID 1000; remove it so we can
# claim UID 1000 for 'fleet'. Make /home/fleet world-writable so the
# container can run as any host UID at start time (via docker run --user)
# and still have a writable $HOME for tooling that consults it.
RUN userdel -r node 2>/dev/null || rm -rf /home/node \
 && groupadd --gid ${USER_GID} fleet \
 && useradd  --uid ${USER_UID} --gid ${USER_GID} --shell /bin/bash --create-home fleet \
 && chmod 777 /home/fleet

# Drop the broker binary in PATH. World-executable so any host UID
# (set via docker run --user) can run it.
COPY --from=broker-build /out/broker /usr/local/bin/broker
COPY --from=shim-build /out/fleet-shim /usr/local/bin/fleet-shim
RUN chmod 0755 /usr/local/bin/broker /usr/local/bin/fleet-shim

# Pre-create /run/broker so the broker doesn't need to mkdir it at
# startup as a non-root user. World-writable so any host UID can own files
# (the broker socket) inside it; sticky so no other UID can unlink them.
RUN mkdir -p /run/broker && chmod 1777 /run/broker

# claude-fleet hooks: input-wait-report.sh reports AskUserQuestion pose/clear
# edges; session-report.sh emits session metadata on SessionStart; summarize.sh
# emits a final transcript digest on Stop; summary-core.sh is the sourced
# generation core shared by summarize.sh and backfill-summaries.sh;
# backfill-summaries.sh is the SessionStart backfill sweep. Loaded via
# --settings on each claude launch (trusted; no /hooks approval gate).
RUN mkdir -p /usr/local/lib/claude-fleet
COPY docker/runner/input-wait-report.sh /usr/local/lib/claude-fleet/input-wait-report.sh
COPY docker/runner/session-report.sh /usr/local/lib/claude-fleet/session-report.sh
COPY docker/runner/summarize.sh /usr/local/lib/claude-fleet/summarize.sh
COPY docker/runner/summary-core.sh /usr/local/lib/claude-fleet/summary-core.sh
COPY docker/runner/backfill-summaries.sh /usr/local/lib/claude-fleet/backfill-summaries.sh
COPY docker/runner/hooks.settings.json /usr/local/lib/claude-fleet/hooks.settings.json
# fleet-emit: builds automation script-step stdout lines ({"todo":…}, {"notify":…},
# {"state":…}) safely with jq (#407 Phase 7). On PATH for every script step.
COPY docker/runner/fleet-emit /usr/local/bin/fleet-emit
RUN chmod 0755 /usr/local/lib/claude-fleet/input-wait-report.sh \
 && chmod 0755 /usr/local/lib/claude-fleet/session-report.sh \
 && chmod 0755 /usr/local/lib/claude-fleet/summarize.sh \
 && chmod 0755 /usr/local/lib/claude-fleet/summary-core.sh \
 && chmod 0755 /usr/local/lib/claude-fleet/backfill-summaries.sh \
 && chmod 0644 /usr/local/lib/claude-fleet/hooks.settings.json \
 && chmod 0755 /usr/local/bin/fleet-emit

# git asks gh for github.com credentials (GITHUB_TOKEN/GH_TOKEN or gh's login);
# silent when gh is absent. Per-workspace GitHub access resets this via GIT_CONFIG_*.
RUN git config --system credential.https://github.com.helper \
      '!f() { command -v gh >/dev/null 2>&1 || exit 0; exec gh auth git-credential "$@"; }; f'

USER fleet
WORKDIR /workspace

ENV TERM=xterm-256color \
    DISABLE_AUTOUPDATER=1 \
    DISABLE_TELEMETRY=1 \
    CLAUDE_FLEET_BROKER_SOCKET=/run/broker/broker.sock

# tini reaps zombies (claude processes spawned and reaped by the
# broker) and forwards signals. The broker is the long-running
# foreground process — when it exits, the container exits.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/usr/local/bin/broker"]
