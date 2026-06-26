#!/usr/bin/env bash
# Single entrypoint for the predictive-maintenance demo. Lives inside the demo
# directory so the demo stays self-contained (no repo-level justfile/Make
# pollution).
#
# Usage:
#   ./demo.sh install [helm extra args]
#   ./demo.sh inject
#   ./demo.sh reset
#   ./demo.sh e2e
#
# All commands honor the env knobs documented in each script under scripts/.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPTS="$SCRIPT_DIR/scripts"

cmd="${1:-}"
shift || true

case "$cmd" in
  install) exec "$SCRIPTS/install.sh" "$@" ;;
  inject)  exec "$SCRIPTS/inject-fault.sh" "$@" ;;
  reset)   exec "$SCRIPTS/reset-demo.sh" "$@" ;;
  deploy-agents) exec "$SCRIPTS/deploy-agents.sh" "$@" ;;
  e2e)     exec "$SCRIPTS/run-e2e.sh" "$@" ;;
  ""|-h|--help|help)
    cat <<EOF
predictive-maintenance demo

Commands:
  install   helm upgrade --install the chart and wait for rollouts
  inject    POST /admin/inject seeded fault to fault-injector
  reset     stop active failure mode + clear ledger
  e2e       inject, wait for maintenance-coordinator context, dump artifacts
            (assumes cluster already installed; SKIP_INSTALL=0 to helm install first)

Env knobs are documented at the top of each scripts/*.sh.
EOF
    [[ -z "$cmd" ]] && exit 1 || exit 0
    ;;
  *)
    echo "unknown command: $cmd" >&2
    exec "$0" --help
    ;;
esac
