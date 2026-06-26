#!/usr/bin/env bash
# Episode eval loop: run seeded injections, grade each, run negative controls,
# aggregate PASS/FAIL score.
#
# Env knobs:
#   SEEDS              space/comma list (default: "0 1 2")
#   NEGATIVE_CONTROLS  count (default: 1)
#   OUT_ROOT           artifact root (default: <demo>/.e2e-out/eval-<epoch>)
#   COOLDOWN_SECONDS   sleep between episodes (default: 90)
#   SKIP_INSTALL       1 skip install; otherwise install on first episode only
#   STRICT_BANDS       pass through to grade.sh (default: 0)
# Plus run-e2e.sh / run-negative-control.sh knobs: NAMESPACE, WAIT_SECONDS, etc.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEMO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

SEEDS_RAW="${SEEDS:-0 1 2}"
NEGATIVE_CONTROLS="${NEGATIVE_CONTROLS:-1}"
OUT_ROOT="${OUT_ROOT:-$DEMO_DIR/.e2e-out/eval-$(date +%s)}"
COOLDOWN_SECONDS="${COOLDOWN_SECONDS:-90}"
SKIP_INSTALL_INITIAL="${SKIP_INSTALL:-0}"
STRICT_BANDS="${STRICT_BANDS:-0}"

mkdir -p "$OUT_ROOT"
summary_tsv="$OUT_ROOT/results.tsv"
: >"$summary_tsv"

normalize_seeds() {
  printf '%s\n' "$SEEDS_RAW" | tr ',' ' ' | xargs -r -n1
}

run_grade() {
  local out_dir="$1"
  if [[ "$STRICT_BANDS" == "1" ]]; then
    "$SCRIPT_DIR/grade.sh" "$out_dir" --json --strict-bands >"$out_dir/grade.json"
  else
    "$SCRIPT_DIR/grade.sh" "$out_dir" --json >"$out_dir/grade.json"
  fi
}

record() {
  local kind="$1" id="$2" status="$3" out_dir="$4"
  printf '%s\t%s\t%s\t%s\n' "$kind" "$id" "$status" "$out_dir" >>"$summary_tsv"
}

pass_count=0
fail_count=0
episode_index=0
install_done=0

for seed in $(normalize_seeds); do
  incident_id="eval-seed-${seed}-$(date +%s)"
  out_dir="$OUT_ROOT/seed-$seed"
  mkdir -p "$out_dir"
  echo "[eval] seed=$seed incident=$incident_id out=$out_dir"

  episode_skip_install=1
  if [[ "$SKIP_INSTALL_INITIAL" != "1" && "$install_done" == "0" ]]; then
    episode_skip_install=0
    install_done=1
  fi

  set +e
  INCIDENT_ID="$incident_id" SEED="$seed" OUT_DIR="$out_dir" SKIP_INSTALL="$episode_skip_install" \
    "$SCRIPT_DIR/run-e2e.sh" >"$out_dir/run-e2e.log" 2>&1
  run_status=$?
  if [[ $run_status -eq 0 ]]; then
    run_grade "$out_dir" >"$out_dir/grade.log" 2>&1
    grade_status=$?
  else
    grade_status=1
    echo "run-e2e failed with code $run_status" >"$out_dir/grade.log"
  fi
  set -e

  if [[ $run_status -eq 0 && $grade_status -eq 0 ]]; then
    status="PASS"; pass_count=$((pass_count + 1))
  else
    status="FAIL"; fail_count=$((fail_count + 1))
  fi
  record "seed" "$seed" "$status" "$out_dir"
  echo "[eval] seed=$seed $status"

  episode_index=$((episode_index + 1))
  if [[ "$COOLDOWN_SECONDS" -gt 0 ]]; then
    echo "[eval] cooldown ${COOLDOWN_SECONDS}s"
    sleep "$COOLDOWN_SECONDS"
  fi
done

for i in $(seq 1 "$NEGATIVE_CONTROLS"); do
  out_dir="$OUT_ROOT/negative-$i"
  mkdir -p "$out_dir"
  echo "[eval] negative-control=$i out=$out_dir"

  set +e
  OUT_DIR="$out_dir" SKIP_INSTALL=1 "$SCRIPT_DIR/run-negative-control.sh" >"$out_dir/run-negative-control.log" 2>&1
  neg_status=$?
  set -e

  if [[ $neg_status -eq 0 ]]; then
    status="PASS"; pass_count=$((pass_count + 1))
  else
    status="FAIL"; fail_count=$((fail_count + 1))
  fi
  record "negative" "$i" "$status" "$out_dir"
  echo "[eval] negative-control=$i $status"

  if [[ "$COOLDOWN_SECONDS" -gt 0 && "$i" -lt "$NEGATIVE_CONTROLS" ]]; then
    echo "[eval] cooldown ${COOLDOWN_SECONDS}s"
    sleep "$COOLDOWN_SECONDS"
  fi
done

python3 - "$summary_tsv" "$OUT_ROOT/summary.json" "$OUT_ROOT/summary.md" <<'PY'
import json,sys
from pathlib import Path
tsv, json_path, md_path = map(Path, sys.argv[1:])
rows=[]
for line in tsv.read_text().splitlines():
    if not line.strip(): continue
    kind, ident, status, out_dir = line.split('\t', 3)
    rows.append({'kind': kind, 'id': ident, 'status': status, 'artifacts': out_dir})
passes=sum(1 for r in rows if r['status']=='PASS')
fails=sum(1 for r in rows if r['status']=='FAIL')
summary={'status': 'FAIL' if fails else 'PASS', 'pass': passes, 'fail': fails, 'total': len(rows), 'results': rows}
json_path.write_text(json.dumps(summary, indent=2) + '\n')
md=['# Predictive-maintenance eval summary','',f"Status: **{summary['status']}**",f"Score: {passes}/{len(rows)} pass",'', '| Kind | ID | Status | Artifacts |','| --- | --- | --- | --- |']
for r in rows:
    md.append(f"| {r['kind']} | {r['id']} | {r['status']} | `{r['artifacts']}` |")
md_path.write_text('\n'.join(md) + '\n')
PY

cat <<EOF
[eval] done
  status   = $([[ $fail_count -eq 0 ]] && echo PASS || echo FAIL)
  pass     = $pass_count
  fail     = $fail_count
  out_root = $OUT_ROOT
  summary  = $OUT_ROOT/summary.md
EOF

[[ "$fail_count" -eq 0 ]]
