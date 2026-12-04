#!/bin/bash
# Forced alignment helper for src/split.ts. JSON request on stdin, JSON answer on stdout.
# The first run makes the Python environment in tools/align/.venv (uv) and
# downloads the model (1.2 GB) into the Hugging Face cache.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
UV="$(command -v uv || true)"
[ -n "$UV" ] || { echo "uv is not installed (brew install uv)" >&2; exit 127; }
export TOKENIZERS_PARALLELISM=false
exec "$UV" run --quiet --project "$DIR" python "$DIR/align.py"
