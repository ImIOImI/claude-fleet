#!/usr/bin/env bash
# Docker CLI with the compose and buildx plugins. Talks to the workspace's
# Docker API proxy (DOCKER_HOST); no daemon in the image.
set -euo pipefail
source "$(dirname "$0")/_arch.sh"
V="${DOCKER_CLI_VERSION:-28.3.3}"
COMPOSE_V="${DOCKER_COMPOSE_VERSION:-2.39.2}"
BUILDX_V="${DOCKER_BUILDX_VERSION:-0.26.1}"
plugins=/usr/local/lib/docker/cli-plugins
tmp="$(mktemp -d)"
curl -fsSL "https://download.docker.com/linux/static/stable/${ARCH_GNU}/docker-${V}.tgz" | tar -xz -C "$tmp" docker/docker
install -m 0755 "$tmp/docker/docker" /usr/local/bin/docker
mkdir -p "$plugins"
curl -fsSL -o "$plugins/docker-compose" "https://github.com/docker/compose/releases/download/v${COMPOSE_V}/docker-compose-linux-${ARCH_GNU}"
curl -fsSL -o "$plugins/docker-buildx" "https://github.com/docker/buildx/releases/download/v${BUILDX_V}/buildx-v${BUILDX_V}.linux-${ARCH_DEB}"
chmod 0755 "$plugins/docker-compose" "$plugins/docker-buildx"
rm -rf "$tmp"
docker --version
docker compose version
docker buildx version
