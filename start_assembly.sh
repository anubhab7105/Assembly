#!/usr/bin/env bash

set -e

# Always run from the repository root.
ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

echo
echo "=========================================="
echo "       Assembly - Local Web Launcher"
echo "=========================================="
echo

PYTHON="${PYTHON:-python3}"

echo "[1/2] Preparing local workspace..."
"$PYTHON" scripts/bootstrap_local.py

echo
echo "[2/2] Starting Assembly..."

exec .venv/bin/python scripts/dev_web.py