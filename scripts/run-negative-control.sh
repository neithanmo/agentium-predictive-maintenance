#!/usr/bin/env bash
# Negative-control window: do NOT inject. Watch runner contexts and fail on
# false-positive maintenance investigations unless they explicitly report
# confidence: unknown.
#
# Env knobs:
#   NAMESPACE        target namespace (default: agentium-demo)
#   RUNNER_SVC       runner service name (default: agentium-runner)
#   RUNNER_PORT      runner service port (default: 18080)
#   AGENT_PACKAGE    coordinator package filter (default: maintenance-coordinator)
#   WAIT_SECONDS     quiet window duration (default: 180)
#   POLL_SECONDS     poll interval (default: 5)
#   OUT_DIR          artifact dir (default: <demo>/.e2e-out/negative-<epoch>)
#   SKIP_INSTALL     1 to skip helm install step (default: 0)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEMO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

NAMESPACE="${NAMESPACE:-agentium-demo}"
RUNNER_SVC="${RUNNER_SVC:-agentium-runner}"
RUNNER_PORT="${RUNNER_PORT:-18080}"
AGENT_PACKAGE="${AGENT_PACKAGE:-maintenance-coordinator}"
WAIT_SECONDS="${WAIT_SECONDS:-180}"
POLL_SECONDS="${POLL_SECONDS:-5}"
OUT_DIR="${OUT_DIR:-$DEMO_DIR/.e2e-out/negative-$(date +%s)}"
SKIP_INSTALL="${SKIP_INSTALL:-0}"
LOCAL_PORT="${LOCAL_PORT:-18080}"

mkdir -p "$OUT_DIR"
echo "[negative] artifacts -> $OUT_DIR"

if [[ "$SKIP_INSTALL" != "1" ]]; then
  NAMESPACE="$NAMESPACE" "$SCRIPT_DIR/install.sh"
fi

PF_LOG="$OUT_DIR/port-forward.log"
echo "[negative] port-forwarding svc/$RUNNER_SVC $LOCAL_PORT -> $RUNNER_PORT"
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

echo "[negative] waiting for runner readyz at $RUNNER_URL/readyz"
for _ in $(seq 1 60); do
  if curl -fsS "$RUNNER_URL/readyz" >/dev/null 2>&1; then
    break
  fi
  sleep 2
done
curl -fsS "$RUNNER_URL/readyz" >/dev/null || {
  echo "[negative] runner never became ready" >&2
  exit 1
}

baseline_ctx="$OUT_DIR/contexts-baseline.json"
curl -fsS "$RUNNER_URL/contexts?agentPackage=$AGENT_PACKAGE&limit=50" >"$baseline_ctx" || echo '{}' >"$baseline_ctx"
baseline_ids=$(python3 - "$baseline_ctx" <<'PY'
import json,sys
p=sys.argv[1]
try: data=json.load(open(p))
except Exception: data={}
items=data.get('items') or data.get('contexts') or []
ids=sorted({(x.get('contextId') or x.get('context_id') or x.get('id') or '') for x in items if isinstance(x,dict)})
print('\n'.join([x for x in ids if x]))
PY
)

echo "[negative] watching for false-positive $AGENT_PACKAGE contexts (${WAIT_SECONDS}s)"
deadline=$(( $(date +%s) + WAIT_SECONDS ))
new_ids=""
while [[ $(date +%s) -lt $deadline ]]; do
  curl -fsS "$RUNNER_URL/contexts?agentPackage=$AGENT_PACKAGE&limit=50" >"$OUT_DIR/contexts-latest.json" || true
  current_ids=$(python3 - "$OUT_DIR/contexts-latest.json" <<'PY'
import json,sys
p=sys.argv[1]
try: data=json.load(open(p))
except Exception: data={}
items=data.get('items') or data.get('contexts') or []
ids=sorted({(x.get('contextId') or x.get('context_id') or x.get('id') or '') for x in items if isinstance(x,dict)})
print('\n'.join([x for x in ids if x]))
PY
)
  new_ids=$(comm -23 <(printf '%s\n' "$current_ids") <(printf '%s\n' "$baseline_ids") || true)
  if [[ -n "$new_ids" ]]; then
    break
  fi
  sleep "$POLL_SECONDS"
done

status="PASS"
detail="no new coordinator context during quiet window"
context_id=""

if [[ -n "$new_ids" ]]; then
  context_id=$(printf '%s\n' "$new_ids" | head -n1)
  echo "$context_id" >"$OUT_DIR/context_id.txt"
  curl -fsS "$RUNNER_URL/contexts/$context_id/conversation-history" >"$OUT_DIR/conversation-history.json" || true
  curl -fsS "$RUNNER_URL/provenance/tool-calls?context_id=$context_id" >"$OUT_DIR/tool-calls.json" || true
  if python3 - "$OUT_DIR/conversation-history.json" <<'PY'
import json,re,sys
p=sys.argv[1]
try:
    data=json.load(open(p))
except Exception:
    data=open(p, errors='ignore').read()
def flat(x):
    if isinstance(x,str): return [x]
    if isinstance(x,dict):
        out=[]
        for k,v in x.items():
            out.append(str(k)); out.extend(flat(v))
        return out
    if isinstance(x,list):
        out=[]
        for v in x: out.extend(flat(v))
        return out
    return [str(x)]
text='\n'.join(flat(data))
sys.exit(0 if re.search(r'confidence[^A-Za-z0-9]+unknown|"confidence"\s*:\s*"unknown"', text, re.I) else 1)
PY
  then
    status="PASS"
    detail="new context appeared but reported confidence unknown"
  else
    status="FAIL"
    detail="false-positive context appeared without confidence unknown"
  fi
fi

python3 - "$OUT_DIR/negative-control.json" "$status" "$detail" "$context_id" "$WAIT_SECONDS" <<'PY'
import json,sys
path,status,detail,context_id,wait=sys.argv[1:]
json.dump({
  'status': status,
  'detail': detail,
  'context_id': context_id or None,
  'wait_seconds': int(wait),
}, open(path,'w'), indent=2)
PY

cat <<EOF
[negative] $status: $detail
  artifacts  = $OUT_DIR
  context_id = ${context_id:-n/a}
EOF

[[ "$status" == "PASS" ]]
