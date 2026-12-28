#!/usr/bin/env bash
# Smoke test for the gateway image: runs it unprivileged as the app does
# (src/main/gateway/lifecycle.ts), PUTs a state over the control socket and
# checks Envoy took the config.
# Usage: smoke.test.sh <image>
set -euo pipefail
img=${1:?image}
dirs=()
names=()
cleanup() {
  for n in "${names[@]}"; do
    docker logs "$n" 2>&1 | tail -20 || true
    docker rm -f "$n" >/dev/null 2>&1 || true
  done
  rm -rf "${dirs[@]}"
}
trap cleanup EXIT

docker run --rm --entrypoint fleet-gatekeeper "$img" --version | grep -q '^fleet-gatekeeper '
docker run --rm --entrypoint sh "$img" -c '[ "$(id -u)" = 101 ]'

# check <label> <docker run args...>
check() {
  local label=$1
  shift
  local run name
  run=$(mktemp -d)
  chmod 777 "$run"
  dirs+=("$run")
  name=gateway-smoke-$$-${#names[@]}
  names+=("$name")
  docker run -d --name "$name" --cap-drop ALL --security-opt no-new-privileges "$@" \
    -v "$run":/run/gatekeeper "$img" >/dev/null

  api() { curl -sf --unix-socket "$run/control.sock" "$@"; }
  for _ in $(seq 1 50); do
    if api http://gk/v1/health 2>/dev/null | grep -q '"running":true'; then break; fi
    sleep 0.2
  done
  api http://gk/v1/health | grep -q '"running":true'
  api http://gk/v1/health | grep -q '"contract":2'

  state='{"revision":1,"workspaces":[{"id":"01KWSMOKE","listeners":{"workspace":{"address":"127.0.0.1"}},"proxyPort":3128,
    "appEndpoints":[{"port":7071,"target":"127.0.0.1:9"}]}]}'
  api -X PUT --data "$state" http://gk/v1/state | grep -q '"stateRevision":1'

  # Envoy loaded the listeners from the files gatekeeper wrote: the proxy,
  # its internal Require TLS listener, the app endpoint forward.
  admin() { docker exec "$name" bash -c "exec 3<>/dev/tcp/127.0.0.1/9901 && printf 'GET $1 HTTP/1.1\r\nHost: admin\r\nConnection: close\r\n\r\n' >&3 && cat <&3" 2>/dev/null | tr -d '\r'; }
  stat() { admin '/stats?filter=^listener_manager.total_listeners_active$' | sed -n 's/^listener_manager.total_listeners_active: //p'; }
  for _ in $(seq 1 100); do
    [ "$(stat)" = 3 ] && break
    sleep 0.2
  done
  if [ "$(stat)" != 3 ]; then
    echo "envoy listeners not active ($label):"
    admin /listeners
    admin /stats | grep -E '^(listener_manager|cluster_manager)\.|\.(lds|cds|rds)\.|update_(success|rejected|failure)' || true
    docker exec "$name" ls -la /var/lib/gatekeeper /var/lib/gatekeeper/xds
    return 1
  fi
  api http://gk/v1/health | grep -q '"restarts":0'

  # The app resolves host.docker.internal through getent in the gateway.
  docker exec "$name" getent ahostsv4 localhost | grep -q 127.0.0.1

  # A request with no policy for its workspace listener is refused by ext_authz.
  code=$(docker exec "$name" bash -c 'exec 3<>/dev/tcp/127.0.0.1/3128; printf "GET http://127.0.0.1:9901/ HTTP/1.1\r\nHost: 127.0.0.1:9901\r\nConnection: close\r\n\r\n" >&3; head -1 <&3' | tr -d '\r' | awk '{print $2}')
  [ "$code" = 403 ]

  docker stop -t 10 "$name" >/dev/null
  [ "$(docker inspect -f '{{.State.ExitCode}}' "$name")" = 0 ]
  echo "gateway smoke ($label): ok"
}

# Exactly the app's HostConfig: host uid, read-only root, these two tmpfs.
app_tmpfs=(--read-only --tmpfs /var/lib/gatekeeper:rw,size=64m --tmpfs /tmp:rw,size=64m)
check "app, uid 1000" --user 1000:1000 "${app_tmpfs[@]}"
check "app, another uid" --user 4242:4242 "${app_tmpfs[@]}"
# Without a tmpfs the image's own state dir must still be writable.
check "no tmpfs" --user 1000:1000
