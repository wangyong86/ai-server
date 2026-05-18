#!/usr/bin/env bash
set -euo pipefail

SRC_DIR="${SRC_DIR:-/home/ec2-user/ai-server-src}"
DEPLOY_DIR="${DEPLOY_DIR:-/home/ec2-user/ai-server-deploy}"
DATA_DIR="${AIASSITANT_DATA_DIR:-/home/ec2-user/ai-server-data}"
RUNTIME_DIR="${AIASSITANT_RUNTIME_DIR:-/home/ec2-user/ai-server-runtime}"
PORT="${WEB_PORT:-8443}"

mkdir -p "$DEPLOY_DIR" "$DATA_DIR" "$RUNTIME_DIR"
rsync -a --delete \
  --exclude '.git' \
  --exclude 'data' \
  --exclude 'certs' \
  "$SRC_DIR/" "$DEPLOY_DIR/"

PID="$(ss -ltnp 2>/dev/null | awk -v port=":$PORT" '$0 ~ port { if (match($0, /pid=([0-9]+)/, a)) print a[1] }' | head -n1 || true)"
if [[ -n "${PID:-}" ]]; then
  kill -TERM "$PID" || true
  for _ in $(seq 1 20); do
    if ! kill -0 "$PID" 2>/dev/null; then break; fi
    sleep 0.2
  done
fi

cd "$DEPLOY_DIR"
setsid env \
  AIASSITANT_DATA_DIR="$DATA_DIR" \
  AIASSITANT_RUNTIME_DIR="$RUNTIME_DIR" \
  WEB_CERT="${WEB_CERT:-$RUNTIME_DIR/certs/localhost.pem}" \
  WEB_KEY="${WEB_KEY:-$RUNTIME_DIR/certs/localhost-key.pem}" \
  node server.js > "$RUNTIME_DIR/server.log" 2>&1 < /dev/null &

echo "$!" > "$RUNTIME_DIR/server.pid"
sleep 1
ss -ltnp | grep ":$PORT"
