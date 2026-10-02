#!/usr/bin/env bash
# Run the checks: formatting, lints, type checks, tests and builds.
#   scripts/test.sh                 all groups
#   scripts/test.sh python rust     only those groups (rust, frontend, python)
# Stops at the first failure.
. "$(dirname "$0")/lib.sh"

rust() {
  need cargo
  step cargo fmt --all -- --check
  step cargo clippy --workspace --all-targets --locked -- -D warnings
  step cargo test --workspace --locked
  step cargo run --locked --quiet --example basic_trajectory
  step cargo run --locked --quiet --example advanced_trajectory
  RUSTDOCFLAGS='-D warnings' step cargo doc --workspace --no-deps --locked
}

frontend() {
  need npm
  step npm --prefix frontend run check
  step npm --prefix frontend test
  step npm --prefix frontend run format:check
  step npm --prefix frontend run build
}

python() {
  need uv
  step uv lock --check
  step uv run ruff check python
  step uv run ruff format --check python
  step uv run pytest -q
}

groups=("$@")
[[ ${#groups[@]} -gt 0 ]] || groups=(rust frontend python)
for group in "${groups[@]}"; do
  case "$group" in
    rust | frontend | python) "$group" ;;
    *) echo "test.sh: unknown group '$group' (use rust, frontend or python)" >&2; exit 2 ;;
  esac
done
printf '%s==> all checks passed%s\n' "$GREEN" "$PLAIN" >&2
