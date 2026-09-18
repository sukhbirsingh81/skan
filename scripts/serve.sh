#!/bin/sh
# Start the planner service on PORT+1 and the BFF on PORT (default 8080), both on loopback.
# Build the frontend first with npm --prefix frontend run build.
set -eu
PROJECT_ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
cd "$PROJECT_ROOT"
PORT=${1:-8080}
PLANNER_PORT=$((PORT + 1))
uv sync --locked --quiet
UVICORN=.venv/bin/uvicorn
"$UVICORN" drone_traj.planner_service:create_app --factory \
  --host 127.0.0.1 --port "$PLANNER_PORT" --no-server-header &
PLANNER=$!
DRONE_PLANNER_URL="http://127.0.0.1:$PLANNER_PORT" "$UVICORN" drone_traj.bff:create_app --factory \
  --host 127.0.0.1 --port "$PORT" --no-server-header &
BFF=$!
trap 'kill "$PLANNER" "$BFF" 2>/dev/null || true' EXIT INT TERM
wait "$BFF"
