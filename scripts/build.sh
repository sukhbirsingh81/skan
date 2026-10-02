#!/usr/bin/env bash
# Build the project.
#   scripts/build.sh          the UI and the Rust core (the default)
#   scripts/build.sh ui       only the UI, into python/drone_traj/static
#   scripts/build.sh core     only the Rust core, into the uv environment
#   scripts/build.sh wheels   the UI, then both wheels and sdists into dist/
. "$(dirname "$0")/lib.sh"

ui() { need npm; step npm --prefix frontend run build; }
core() { need uv cargo; step uv sync --reinstall-package drone-traj-core; }
wheels() { ui; need uv cargo; step uv build --all-packages; }

targets=("$@")
[[ ${#targets[@]} -gt 0 ]] || targets=(ui core)
for target in "${targets[@]}"; do
  case "$target" in
    ui | core | wheels) "$target" ;;
    *) echo "build.sh: unknown target '$target' (use ui, core or wheels)" >&2; exit 2 ;;
  esac
done
