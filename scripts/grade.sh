#!/usr/bin/env bash
# Grade one predictive-maintenance e2e episode.
#
# Usage:
#   scripts/grade.sh [ARTIFACT_DIR] [--json] [--strict-bands]
#
# Env knobs:
#   OUT_DIR        artifact dir from scripts/run-e2e.sh (used if positional missing)
#   STRICT_BANDS   1 makes metric-band parse/bounds warnings fail
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

artifact_dir="${OUT_DIR:-}"
args=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --json)
      args+=(--json); shift ;;
    --strict-bands)
      args+=(--strict-bands); shift ;;
    -h|--help)
      "$SCRIPT_DIR/grade.py" --help
      exit 0 ;;
    *)
      if [[ -z "$artifact_dir" ]]; then
        artifact_dir="$1"
      else
        args+=("$1")
      fi
      shift ;;
  esac
done

if [[ -z "$artifact_dir" ]]; then
  echo "[grade] artifact dir required (positional or OUT_DIR=...)" >&2
  exit 2
fi

if [[ "${STRICT_BANDS:-0}" == "1" ]]; then
  args+=(--strict-bands)
fi

exec python3 "$SCRIPT_DIR/grade.py" "${args[@]}" "$artifact_dir"
