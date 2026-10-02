#!/usr/bin/env bash
# Install the frontend and Python dependencies and build the Rust core once.
. "$(dirname "$0")/lib.sh"
need npm uv
step npm --prefix frontend ci
step uv sync
