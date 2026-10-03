#!/usr/bin/env bash
# One entry point for working on drone-traj. Run `./just.sh help` for the commands.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

# A machine-specific toolchain (for example an offline Cargo or Node) can be
# loaded from a shell file outside the repository.
if [[ -n "${DRONE_TOOLS_ENV:-}" ]]; then
  # shellcheck source=/dev/null
  . "$DRONE_TOOLS_ENV"
fi

if [[ -t 2 ]]; then BOLD=$'\033[1m' GREEN=$'\033[1;32m' PLAIN=$'\033[0m'; else BOLD='' GREEN='' PLAIN=''; fi

# Print a step, then run it.
step() {
  printf '%s==> %s%s\n' "$BOLD" "$*" "$PLAIN" >&2
  "$@"
}

need() {
  for tool in "$@"; do
    command -v "$tool" >/dev/null || fail "'$tool' is not installed or not on PATH" 127
  done
}

fail() {
  echo "just.sh: $1" >&2
  exit "${2:-2}"
}

# --- Commands ---------------------------------------------------------------

cmd_help() {
  cat <<'USAGE'
Usage: ./just.sh <command> [arguments]

  setup                         install frontend and Python dependencies, compile the Rust core
  run [serve options]           rebuild the UI if it changed, then start both services
                                (options go to `drone-traj serve`, e.g. --port 9000)
  build [ui|core|wheels ...]    build the UI and the Rust core (default), or both wheels into dist/
  test [rust|frontend|python]   formatting, lints, type checks, tests and builds (default: all)
  help                          show this help

Set DRONE_TOOLS_ENV to a shell file that puts a machine-specific toolchain on PATH.
USAGE
}

cmd_setup() {
  need npm uv
  step npm --prefix frontend ci
  step uv sync
}

cmd_run() {
  need uv
  local bundle=python/drone_traj/static/app.js
  if [[ ! -f "$bundle" ]] ||
    [[ -n "$(find frontend/src frontend/build.mjs frontend/package-lock.json -newer "$bundle" -print -quit)" ]]; then
    build_ui
  fi
  # uv rebuilds the Rust core itself when Rust sources change.
  exec uv run drone-traj serve "$@"
}

build_ui() { need npm; step npm --prefix frontend run build; }
build_core() { need uv cargo; step uv sync --reinstall-package drone-traj-core; }
build_wheels() { build_ui; need uv cargo; step uv build --all-packages; }

cmd_build() {
  local targets=("$@")
  [[ ${#targets[@]} -gt 0 ]] || targets=(ui core)
  for target in "${targets[@]}"; do
    case "$target" in
      ui | core | wheels) "build_$target" ;;
      *) fail "unknown build target '$target' (use ui, core or wheels)" ;;
    esac
  done
}

test_rust() {
  need cargo
  step cargo fmt --all -- --check
  step cargo clippy --workspace --all-targets --locked -- -D warnings
  step cargo test --workspace --locked
  step cargo run --locked --quiet --example basic_trajectory
  step cargo run --locked --quiet --example advanced_trajectory
  RUSTDOCFLAGS='-D warnings' step cargo doc --workspace --no-deps --locked
}

test_frontend() {
  need npm
  step npm --prefix frontend run check
  step npm --prefix frontend test
  step npm --prefix frontend run format:check
  step npm --prefix frontend run build
}

test_python() {
  need uv
  step uv lock --check
  step uv run ruff check python
  step uv run ruff format --check python
  step uv run pytest -q
}

cmd_test() {
  local groups=("$@")
  [[ ${#groups[@]} -gt 0 ]] || groups=(rust frontend python)
  for group in "${groups[@]}"; do
    case "$group" in
      rust | frontend | python) "test_$group" ;;
      *) fail "unknown test group '$group' (use rust, frontend or python)" ;;
    esac
  done
  printf '%s==> all checks passed%s\n' "$GREEN" "$PLAIN" >&2
}

command="${1:-help}"
[[ $# -gt 0 ]] && shift
case "$command" in
  setup | run | build | test | help) "cmd_$command" "$@" ;;
  -h | --help) cmd_help ;;
  *) cmd_help >&2; fail "unknown command '$command'" ;;
esac
