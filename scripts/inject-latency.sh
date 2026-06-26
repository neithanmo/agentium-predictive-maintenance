#!/usr/bin/env bash
# Deprecated compatibility wrapper. Predictive-maintenance demo uses inject-fault.sh.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
echo "[inject] scripts/inject-latency.sh deprecated; forwarding to scripts/inject-fault.sh" >&2
exec "$SCRIPT_DIR/inject-fault.sh" "$@"
