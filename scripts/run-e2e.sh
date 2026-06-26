#!/usr/bin/env bash
# Smoke end-to-end for predictive maintenance: install -> inject fault ->
# wait for maintenance-coordinator context -> dump ledger + conversation
# history + provenance to OUT_DIR for the grader (scripts/grade.sh).
#
# Ledger grading (root_metric vs alerting_metric, required_queries) is not
# run here — see scripts/grade.sh.
#
# Env knobs:
#   NAMESPACE         target namespace (default: agentium-demo)
#   RUNNER_SVC        runner service name (default: agentium-runner)
#   RUNNER_PORT       runner service port (default: 18080)
#   INCIDENT_ID       ledger row id (default: demo-e2e-<epoch>)
#   SEED              fault-injector scenario seed (default: 0)
#   ROOT_CAUSE        optional explicit scenario: coolant_degradation|bearing_wear|exhaust_restriction
#   MAGNITUDE         optional scenario magnitude override
#   DURATION_SECONDS  injection window (default: 300)
#   AGENT_PACKAGE     coordinator package filter (default: maintenance-coordinator)
#   WAIT_SECONDS      max wait for coordinator context (default: 240)
#   POLL_SECONDS      poll interval (default: 5)
#   OUT_DIR           artifact dir (default: <demo>/.e2e-out/<incident_id>)
#   SKIP_INSTALL      skip helm install when 1 (default: 1). Set SKIP_INSTALL=0 for install-then-e2e.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEMO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

NAMESPACE="${NAMESPACE:-agentium-demo}"
RUNNER_SVC="${RUNNER_SVC:-agentium-runner}"
RUNNER_PORT="${RUNNER_PORT:-18080}"
INCIDENT_ID="${INCIDENT_ID:-demo-e2e-$(date +%s)}"
SEED="${SEED:-0}"
DURATION_SECONDS="${DURATION_SECONDS:-300}"
AGENT_PACKAGE="${AGENT_PACKAGE:-maintenance-coordinator}"
WAIT_SECONDS="${WAIT_SECONDS:-240}"
POLL_SECONDS="${POLL_SECONDS:-5}"
OUT_DIR="${OUT_DIR:-$DEMO_DIR/.e2e-out/$INCIDENT_ID}"
SKIP_INSTALL="${SKIP_INSTALL:-1}"
FAULT_INJECTOR="${FAULT_INJECTOR:-statefulset/fault-injector}"

mkdir -p "$OUT_DIR"
echo "[e2e] artifacts -> $OUT_DIR"

if [[ "$SKIP_INSTALL" != "1" ]]; then
  NAMESPACE="$NAMESPACE" "$SCRIPT_DIR/install.sh"
fi

# Port-forward the runner so we can hit /contexts and provenance APIs from host.
PF_LOG="$OUT_DIR/port-forward.log"
LOCAL_PORT="${LOCAL_PORT:-18080}"
echo "[e2e] port-forwarding svc/$RUNNER_SVC $LOCAL_PORT -> $RUNNER_PORT"
kubectl -n "$NAMESPACE" port-forward "svc/$RUNNER_SVC" "$LOCAL_PORT:$RUNNER_PORT" >"$PF_LOG" 2>&1 &
PF_PID=$!
cleanup() {
  if kill -0 "$PF_PID" 2>/dev/null; then
    kill "$PF_PID" 2>/dev/null || true
    wait "$PF_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

RUNNER_URL="http://127.0.0.1:$LOCAL_PORT"

# Wait for readyz.
echo "[e2e] waiting for runner readyz at $RUNNER_URL/readyz"
for _ in $(seq 1 60); do
  if curl -fsS "$RUNNER_URL/readyz" >/dev/null 2>&1; then
    break
  fi
  sleep 2
done
curl -fsS "$RUNNER_URL/readyz" >/dev/null || {
  echo "[e2e] runner never became ready" >&2
  exit 1
}

# Snapshot baseline /contexts so we can distinguish the new investigation.
baseline_ctx="$OUT_DIR/contexts-baseline.json"
curl -fsS "$RUNNER_URL/contexts?agentPackage=$AGENT_PACKAGE&limit=50" >"$baseline_ctx" || echo '{}' >"$baseline_ctx"
baseline_ids=$(jq -r '.items[]?.contextId // .items[]?.context_id // empty' "$baseline_ctx" 2>/dev/null | sort -u || true)

# Inject seeded SCADA fault (default seed 0 -> coolant_degradation -> HighChamberTemperature).
echo "[e2e] injecting fault incident=$INCIDENT_ID seed=$SEED duration=${DURATION_SECONDS}s"
inject_env=(
  INCIDENT_ID="$INCIDENT_ID"
  NAMESPACE="$NAMESPACE"
  SEED="$SEED"
  DURATION_SECONDS="$DURATION_SECONDS"
  INJECT_RESPONSE_FILE="$OUT_DIR/inject-response.json"
)
if [[ -n "${ROOT_CAUSE:-}" ]]; then
  inject_env+=(ROOT_CAUSE="$ROOT_CAUSE")
fi
if [[ -n "${MAGNITUDE:-}" ]]; then
  inject_env+=(MAGNITUDE="$MAGNITUDE")
fi
env "${inject_env[@]}" "$SCRIPT_DIR/inject-fault.sh"

# Pull injector ledger immediately so context join can use incident_id/time overlap.
echo "[e2e] fetching fault-injector ledger for join"
kubectl -n "$NAMESPACE" exec "$FAULT_INJECTOR" -- \
  curl -fsS "localhost:8080/admin/ledger/$INCIDENT_ID" >"$OUT_DIR/ledger.json" || \
  kubectl -n "$NAMESPACE" exec "$FAULT_INJECTOR" -- \
    curl -fsS localhost:8080/admin/ledger >"$OUT_DIR/ledger.json" || true

# Poll for a new coordinator context to appear, then join incident_id -> context_id.
echo "[e2e] polling for new $AGENT_PACKAGE context (timeout=${WAIT_SECONDS}s)"
context_id=""
deadline=$(( $(date +%s) + WAIT_SECONDS ))
while [[ $(date +%s) -lt $deadline ]]; do
  curl -fsS "$RUNNER_URL/contexts?agentPackage=$AGENT_PACKAGE&limit=50" >"$OUT_DIR/contexts-latest.json" || true
  if context_candidate=$(python3 "$SCRIPT_DIR/join-context.py" \
      --baseline "$baseline_ctx" \
      --latest "$OUT_DIR/contexts-latest.json" \
      --ledger "$OUT_DIR/ledger.json" \
      --incident-id "$INCIDENT_ID" 2>/dev/null); then
    if [[ -n "$context_candidate" ]]; then
      context_id="$context_candidate"
      python3 "$SCRIPT_DIR/join-context.py" \
        --baseline "$baseline_ctx" \
        --latest "$OUT_DIR/contexts-latest.json" \
        --ledger "$OUT_DIR/ledger.json" \
        --incident-id "$INCIDENT_ID" \
        --explain >"$OUT_DIR/context-join.json" 2>/dev/null || true
      break
    fi
  fi
  sleep "$POLL_SECONDS"
done

if [[ -z "$context_id" ]]; then
  echo "[e2e] no new coordinator context appeared within ${WAIT_SECONDS}s" >&2
  echo "[e2e] dumping ledger for debug:" >&2
  kubectl -n "$NAMESPACE" exec "$FAULT_INJECTOR" -- \
    curl -fsS localhost:8080/admin/ledger >"$OUT_DIR/ledger.json" || true
  cat "$OUT_DIR/ledger.json" >&2 || true
  exit 1
fi

echo "[e2e] context_id=$context_id"
echo "$context_id" >"$OUT_DIR/context_id.txt"

# Pull runner artifacts (report lives in conversation-history / provenance).
echo "[e2e] fetching conversation-history + provenance"
curl -fsS "$RUNNER_URL/contexts/$context_id/conversation-history" >"$OUT_DIR/conversation-history.json" || true
curl -fsS "$RUNNER_URL/provenance/llm-calls?context_id=$context_id" >"$OUT_DIR/llm-calls.json" || true
curl -fsS "$RUNNER_URL/provenance/tool-calls?context_id=$context_id" >"$OUT_DIR/tool-calls.json" || true

# Pull injector ground truth (never seen by the agent — used by grade.sh).
echo "[e2e] fetching fault-injector ledger for $INCIDENT_ID"
kubectl -n "$NAMESPACE" exec "$FAULT_INJECTOR" -- \
  curl -fsS "localhost:8080/admin/ledger/$INCIDENT_ID" >"$OUT_DIR/ledger.json" || \
  kubectl -n "$NAMESPACE" exec "$FAULT_INJECTOR" -- \
    curl -fsS localhost:8080/admin/ledger >"$OUT_DIR/ledger.json" || true

if command -v jq >/dev/null 2>&1 && [[ -s "$OUT_DIR/ledger.json" ]]; then
  jq '.ground_truth // .items[0].ground_truth // empty' "$OUT_DIR/ledger.json" >"$OUT_DIR/ground-truth.json" 2>/dev/null || true

  inject_json='{}'
  if [[ -s "$OUT_DIR/inject-response.json" ]]; then
    inject_json=$(cat "$OUT_DIR/inject-response.json")
  fi

  jq -n \
    --arg incident_id "$INCIDENT_ID" \
    --arg context_id "$context_id" \
    --arg agent_package "$AGENT_PACKAGE" \
    --arg namespace "$NAMESPACE" \
    --argjson seed "$SEED" \
    --arg duration_seconds "$DURATION_SECONDS" \
    --arg out_dir "$OUT_DIR" \
    --arg root_cause "${ROOT_CAUSE:-}" \
    --argjson inject "$inject_json" \
    --slurpfile ledger "$OUT_DIR/ledger.json" \
    '{
      incident_id: $incident_id,
      context_id: $context_id,
      agent_package: $agent_package,
      namespace: $namespace,
      seed: $seed,
      duration_seconds: ($duration_seconds | tonumber),
      root_cause_override: (if $root_cause == "" then null else $root_cause end),
      scada_alert_metrics: ["temperature_celsius", "vibration_mm_s", "pressure_kpa"],
      scada_root_metric: "coolant_flow_lpm",
      promql_metrics: [
        "scada_chamber_temperature_celsius",
        "scada_vibration_velocity_mm_s",
        "scada_chamber_pressure_kpa",
        "scada_coolant_flow_lpm"
      ],
      inject: $inject,
      ground_truth: ($ledger[0].ground_truth // $ledger[0].items[0].ground_truth // null),
      artifacts_dir: $out_dir
    }' >"$OUT_DIR/run-meta.json" 2>/dev/null || true
fi

cat <<EOF

[e2e] done.
  incident_id   = $INCIDENT_ID
  context_id    = $context_id
  seed          = $SEED
  artifacts     = $OUT_DIR
    inject-response.json
    ledger.json
    ground-truth.json
    run-meta.json
    context-join.json
    conversation-history.json
    llm-calls.json
    tool-calls.json
  dashboard URL = http://127.0.0.1:$LOCAL_PORT/?view=dashboard&contextId=$context_id
EOF
