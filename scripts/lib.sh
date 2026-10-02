# Shared by the scripts in this directory. Source it; do not run it.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# A machine-specific toolchain (for example an offline Cargo or Node) can be
# loaded from an env file outside the repository.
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
    command -v "$tool" >/dev/null || {
      echo "$(basename "$0"): '$tool' is not installed or not on PATH" >&2
      exit 127
    }
  done
}
