#!/usr/bin/env bash
# Smoke the dev runner image AS THE NON-ROOT fleet USER — the real regression
# guard is a tool installed root-only that `fleet` can't reach on PATH.
# Usage: docker/dev/smoke.test.sh [image-tag]
set -euo pipefail
IMG="${1:-claude-fleet/runner-dev:test}"

run() { docker run --rm --user fleet --entrypoint bash "$IMG" -lc "$1"; }

echo "== dev runner smoke ($IMG, user=fleet) =="
# Base-image env contract, inherited FROM base (docker/Dockerfile): the
# fullscreen-copy/paste fix. Guards against the ENV being renamed/dropped in a
# Dockerfile refactor. See SPEC §4 + anthropics/claude-code#70857, #72681.
run '[ "$CLAUDE_CODE_DISABLE_MOUSE_CLICKS" = "1" ] && echo "CLAUDE_CODE_DISABLE_MOUSE_CLICKS: ok"'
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
echo "== all toolchains reachable as fleet =="

# GitHub credentials from the desktop sign-in (D212), inherited FROM base: the gh
# shim wins on PATH even in a login shell, git asks fleet-host-cred, and with no
# credential server both fall through silently.
run '[ "$(command -v gh)" = /usr/local/lib/fleet-host/bin/gh ] && echo "gh shim first on PATH (login shell): ok"'
docker run --rm --user fleet --entrypoint sh "$IMG" -c '[ "$(command -v gh)" = /usr/local/lib/fleet-host/bin/gh ]' && echo "gh shim first on PATH (env): ok"
run '[ "$(git config --system --get-all credential.https://github.com.helper | tail -1)" = "!fleet-host-cred git-credential" ] && echo "git credential helper: ok"'
run 'out=$(printf "protocol=https\nhost=github.com\npath=acme/a\n\n" | FLEET_HOST_CRED_SOCKET=/nonexistent fleet-host-cred git-credential get 2>&1) && [ -z "$out" ] && echo "helper with no server is silent: ok"'
run 'FLEET_HOST_CRED_SOCKET=/nonexistent gh --version | sed -n "1p"'
# A workspace's own GITHUB_TOKEN (a Vault line, injected at every create) reaches git
# with no `gh auth setup-git`, so git auth survives a recreate. git asks the helper
# itself: `git credential fill` runs the configured helpers for github.com.
docker run --rm --user fleet -e GITHUB_TOKEN=ghp_smoke --entrypoint sh "$IMG" -c \
  'printf "protocol=https\nhost=github.com\npath=acme/a.git\n\n" | git credential fill' | grep -qx 'password=ghp_smoke' \
  && echo "env GITHUB_TOKEN reaches git with no setup: ok"
echo "== GitHub credential helper wired =="
