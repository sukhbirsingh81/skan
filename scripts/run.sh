#!/usr/bin/env bash
# Run the planner service and the BFF, rebuilding the UI first if its sources
# changed. uv rebuilds the Rust core itself when Rust sources change.
# Arguments go to `drone-traj serve`, for example: scripts/run.sh --port 9000
. "$(dirname "$0")/lib.sh"
need uv

bundle=python/drone_traj/static/app.js
if [[ ! -f "$bundle" ]] || [[ -n "$(find frontend/src frontend/build.mjs frontend/package-lock.json -newer "$bundle" -print -quit)" ]]; then
  need npm
  step npm --prefix frontend run build
fi
exec uv run drone-traj serve "$@"
