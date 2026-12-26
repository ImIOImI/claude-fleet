#!/usr/bin/env bash
# Smoke test for the gateway image: runs it read-only and unprivileged, PUTs a
# state over the control socket and checks Envoy took the config.
# Usage: smoke.test.sh <image>
set -euo pipefail
img=${1:?image}
run=$(mktemp -d)
chmod 777 "$run"
name=gateway-smoke-$$
cleanup() { docker logs "$name" 2>&1 | tail -20 || true; docker rm -f "$name" >/dev/null 2>&1 || true; rm -rf "$run"; }
trap cleanup EXIT

docker run --rm --entrypoint fleet-gatekeeper "$img" --version | grep -q '^fleet-gatekeeper '
docker run --rm --entrypoint sh "$img" -c '[ "$(id -u)" = 101 ]'

docker run -d --name "$name" --read-only --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /var/lib/gatekeeper:uid=101,gid=101 --tmpfs /tmp \
  -v "$run":/run/gatekeeper "$img" >/dev/null

api() { curl -sf --unix-socket "$run/control.sock" "$@"; }
for _ in $(seq 1 50); do
  if api http://gk/v1/health 2>/dev/null | grep -q '"running":true'; then break; fi
  sleep 0.2
done
api http://gk/v1/health | grep -q '"running":true'

state='{"revision":1,"workspaces":[{"id":"01KWSMOKE","listeners":{"workspace":{"address":"127.0.0.1"}},"proxyPort":3128,
  "appEndpoints":[{"port":7071,"target":"127.0.0.1:9"}]}]}'
api -X PUT --data "$state" http://gk/v1/state | grep -q '"stateRevision":1'

# Envoy loaded both listeners from the files gatekeeper wrote.
stat() { docker exec "$name" bash -c 'exec 3<>/dev/tcp/127.0.0.1/9901; printf "GET /stats?filter=^listener_manager.total_listeners_active$ HTTP/1.0\r\n\r\n" >&3; cat <&3' | tr -d '\r' | sed -n 's/^listener_manager.total_listeners_active: //p'; }
for _ in $(seq 1 50); do
  [ "$(stat)" = 2 ] && break
  sleep 0.2
done
[ "$(stat)" = 2 ]
api http://gk/v1/health | grep -q '"restarts":0'

# A request with no policy for its workspace listener is refused by ext_authz.
code=$(docker exec "$name" bash -c 'exec 3<>/dev/tcp/127.0.0.1/3128; printf "GET http://127.0.0.1:9901/ HTTP/1.1\r\nHost: 127.0.0.1:9901\r\nConnection: close\r\n\r\n" >&3; head -1 <&3' | tr -d '\r' | awk '{print $2}')
[ "$code" = 403 ]

docker stop -t 10 "$name" >/dev/null
[ "$(docker inspect -f '{{.State.ExitCode}}' "$name")" = 0 ]
echo "gateway smoke: ok"
