#!/usr/bin/env bash
# Inject a seeded predictive-maintenance fault via fault-injector admin API.
#
# Env knobs (flags override env):
#   NAMESPACE         target namespace (default: agentium-demo)
#   INCIDENT_ID       ledger row id (default: demo-fault-001)
#   SEED              deterministic scenario seed (default: 0)
#   ROOT_CAUSE        optional explicit scenario: coolant_degradation|bearing_wear|exhaust_restriction
#   MAGNITUDE         optional scenario magnitude override
#   DURATION_SECONDS  injection window (default: 300)
#   DRY_RUN           1 prints payload only
#   INJECT_RESPONSE_FILE  optional path to save injector response JSON
#
# Flags:
#   -n, --namespace NAMESPACE
#   -i, --incident-id INCIDENT_ID
#   -s, --seed SEED
#   -r, --root-cause ROOT_CAUSE   (alias: --scenario)
#   -m, --magnitude MAGNITUDE
#   -d, --duration-seconds SECONDS
#       --dry-run
#   -h, --help
set -euo pipefail

allowed_root_causes=(coolant_degradation bearing_wear exhaust_restriction)

NAMESPACE="${NAMESPACE:-agentium-demo}"
INCIDENT_ID="${INCIDENT_ID:-demo-fault-001}"
SEED="${SEED:-0}"
DURATION_SECONDS="${DURATION_SECONDS:-300}"
ROOT_CAUSE="${ROOT_CAUSE:-}"
MAGNITUDE="${MAGNITUDE:-}"
DRY_RUN="${DRY_RUN:-0}"
INJECT_RESPONSE_FILE="${INJECT_RESPONSE_FILE:-}"

usage() {
  cat <<'EOF'
Usage: scripts/inject-fault.sh [options]

Inject seeded predictive-maintenance fault through fault-injector /admin/inject.

Options:
  -n, --namespace NAMESPACE          Kubernetes namespace (default: agentium-demo)
  -i, --incident-id INCIDENT_ID      Incident/ledger id (default: demo-fault-001)
  -s, --seed SEED                    Deterministic scenario seed (default: 0)
  -r, --root-cause ROOT_CAUSE        Explicit scenario override
      --scenario ROOT_CAUSE          Alias for --root-cause
  -m, --magnitude MAGNITUDE          Scenario magnitude override
  -d, --duration-seconds SECONDS     Fault window seconds (default: 300)
      --dry-run                      Print payload; do not call kubectl
  -h, --help                         Show help

Root causes:
  coolant_degradation, bearing_wear, exhaust_restriction

Examples:
  SEED=0 scripts/inject-fault.sh
  scripts/inject-fault.sh --seed 2 --incident-id inc-002
  scripts/inject-fault.sh --scenario coolant_degradation --duration-seconds 420
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -n|--namespace)
      NAMESPACE="${2:?missing value for $1}"; shift 2 ;;
    -i|--incident-id)
      INCIDENT_ID="${2:?missing value for $1}"; shift 2 ;;
    -s|--seed)
      SEED="${2:?missing value for $1}"; shift 2 ;;
    -r|--root-cause|--scenario)
      ROOT_CAUSE="${2:?missing value for $1}"; shift 2 ;;
    -m|--magnitude)
      MAGNITUDE="${2:?missing value for $1}"; shift 2 ;;
    -d|--duration-seconds)
      DURATION_SECONDS="${2:?missing value for $1}"; shift 2 ;;
    --dry-run)
      DRY_RUN=1; shift ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      echo "[inject] unknown option: $1" >&2
      usage >&2
      exit 2 ;;
  esac
done

is_uint() { [[ "$1" =~ ^[0-9]+$ ]]; }
is_number() { [[ "$1" =~ ^[0-9]+([.][0-9]+)?$ ]]; }
contains_root_cause() {
  local candidate="$1"
  local root
  for root in "${allowed_root_causes[@]}"; do
    [[ "$root" == "$candidate" ]] && return 0
  done
  return 1
}

if [[ -z "$INCIDENT_ID" ]]; then
  echo "[inject] INCIDENT_ID must not be empty" >&2
  exit 2
fi
if ! is_uint "$SEED"; then
  echo "[inject] SEED must be unsigned integer: $SEED" >&2
  exit 2
fi
if ! is_uint "$DURATION_SECONDS"; then
  echo "[inject] DURATION_SECONDS must be unsigned integer: $DURATION_SECONDS" >&2
  exit 2
fi
if [[ -n "$ROOT_CAUSE" ]] && ! contains_root_cause "$ROOT_CAUSE"; then
  echo "[inject] ROOT_CAUSE must be one of: ${allowed_root_causes[*]}" >&2
  exit 2
fi
if [[ -n "$MAGNITUDE" ]] && ! is_number "$MAGNITUDE"; then
  echo "[inject] MAGNITUDE must be numeric: $MAGNITUDE" >&2
  exit 2
fi

scenario_hint="$ROOT_CAUSE"
if [[ -z "$scenario_hint" ]]; then
  scenario_hint="${allowed_root_causes[$(( SEED % ${#allowed_root_causes[@]} ))]}"
fi

json_escape() {
  python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$1"
}

payload="{\"incident_id\":$(json_escape "$INCIDENT_ID"),\"seed\":$SEED,\"duration_seconds\":$DURATION_SECONDS"
if [[ -n "$ROOT_CAUSE" ]]; then
  payload+=",\"root_cause\":$(json_escape "$ROOT_CAUSE")"
fi
if [[ -n "$MAGNITUDE" ]]; then
  payload+=",\"magnitude\":$MAGNITUDE"
fi
payload+="}"

echo "[inject] incident=$INCIDENT_ID seed=$SEED scenario=$scenario_hint duration=${DURATION_SECONDS}s magnitude=${MAGNITUDE:-default}"

if [[ "$DRY_RUN" == "1" ]]; then
  printf '%s\n' "$payload"
  exit 0
fi

raw_response=""
curl_rc=0
raw_response=$(kubectl -n "$NAMESPACE" exec statefulset/fault-injector -- \
  curl -sS -X POST localhost:8080/admin/inject \
    -H 'content-type: application/json' \
    -d "$payload" \
    -w '\n%{http_code}') || curl_rc=$?

http_status="${raw_response##*$'\n'}"
response="${raw_response%$'\n'$http_status}"

if [[ "$curl_rc" -ne 0 ]]; then
  printf '%s\n' "$response" >&2
  echo "[inject] request failed (curl/kubectl exit=$curl_rc)" >&2
  exit "$curl_rc"
fi

if [[ ! "$http_status" =~ ^2[0-9][0-9]$ ]]; then
  printf '%s\n' "$response" >&2
  if [[ "$http_status" == "409" ]]; then
    parsed=$(python3 -c 'import json,sys
try:
    data=json.loads(sys.stdin.read() or "{}")
except Exception:
    data={}
err=data.get("error")
retry=data.get("retry_after_seconds")
until=data.get("cooldown_until")
if err == "cooldown_active":
    mins = None
    if isinstance(retry, (int, float)):
        mins = int((retry + 59) // 60)
    msg = "[inject] cooldown active"
    if retry is not None:
        msg += f"; retry_after={retry}s"
        if mins is not None:
            msg += f" (~{mins}m)"
    if until:
        msg += f"; cooldown_until={until}"
    print(msg)
    print("[inject] wait, or run: just reset && just inject")
elif err:
    print(f"[inject] conflict: {err}")
else:
    print("[inject] conflict (HTTP 409)")
' <<<"$response")
    printf '%s\n' "$parsed" >&2
  else
    echo "[inject] request failed (http_status=$http_status)" >&2
  fi
  exit 22
fi

printf '%s\n' "$response"
if [[ -n "$INJECT_RESPONSE_FILE" ]]; then
  mkdir -p "$(dirname "$INJECT_RESPONSE_FILE")"
  printf '%s\n' "$response" >"$INJECT_RESPONSE_FILE"
fi
echo "[inject] ok"
