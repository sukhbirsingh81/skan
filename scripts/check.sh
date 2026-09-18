#!/bin/sh
# Run after installing the locked frontend dependencies with npm ci.
set -eu
PROJECT_ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
cd "$PROJECT_ROOT"
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo run --locked --example basic_trajectory
cargo run --locked --example advanced_trajectory
RUSTDOCFLAGS='-D warnings' cargo doc --workspace --no-deps --locked
npm --prefix frontend run check
npm --prefix frontend test
npm --prefix frontend run format:check
npm --prefix frontend run build
uv sync --locked
uv run --locked ruff check python
uv run --locked ruff format --check python
uv run --locked pytest -q
