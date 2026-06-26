# Predictive Maintenance Demo — Operating Guide

Namespace: `agentium-demo`. Release: `agentium-observability-demo`.

## Install

```bash
just nuke k3d
just pf-start
```

Verify:

```bash
kubectl -n agentium-demo get pods
curl -s http://127.0.0.1:18080/agents | jq -r '.[].agent_package'
# maintenance-coordinator
# telemetry-investigator
# slack-notify
```

## Main demo flow

1. Open Grafana: <http://127.0.0.1:3000> (`admin` / `$GRAFANA_PASSWORD`).
2. Open alert list: <http://127.0.0.1:3000/alerting/list>.
3. Wait ≥10 minutes so baseline windows have healthy telemetry.
4. Inject fault:

```bash
just inject
# or
INCIDENT_ID=demo-fault-001 SEED=0 DURATION_SECONDS=300 ./scripts/inject-fault.sh
```

Seed mapping:

| Seed | Scenario | Expected root | Expected alert |
|------|----------|---------------|----------------|
| `0` | `coolant_degradation` | `coolant_flow_lpm` drop | `HighChamberTemperature` |
| `1` | `bearing_wear` | vibration source | `HighChamberTemperature` |
| `2` | `exhaust_restriction` | pressure source | `HighChamberPressure` |

5. Watch runner contexts / dashboard:

```bash
curl -s http://127.0.0.1:18080/contexts | jq
```

Dashboard URL shape:

```text
http://127.0.0.1:18080/?view=dashboard&contextId=<context_id>
```

6. Expected Slack/report: maintenance report naming root metric, telemetry evidence, MES evidence, CMMS history, predictive assessment, recommended maintenance action.

## Reset

```bash
just reset
# keeps ledger:
KEEP_LEDGER=1 just reset
```

Reset stops active fault profile on `stepper-sim` and clears `fault-injector` ledger unless `KEEP_LEDGER=1`.

## Useful logs

```bash
kubectl -n agentium-demo logs -f deploy/stepper-sim
kubectl -n agentium-demo logs -f statefulset/fault-injector
kubectl -n agentium-demo logs -f statefulset/agentium-runner -c runner
kubectl -n agentium-demo logs -l job-name=agentium-demo-agent-deployer --all-containers
```

## Useful queries

Prometheus:

```promql
scada_chamber_temperature_celsius{machine="cvd-chamber-01"}
scada_vibration_velocity_mm_s{machine="cvd-chamber-01"}
scada_chamber_pressure_kpa{machine="cvd-chamber-01"}
scada_coolant_flow_lpm{machine="cvd-chamber-01"}
scada_fault_active{machine="cvd-chamber-01"}
```

Loki:

```logql
{service="stepper-sim", log_kind="mes"}
{service="stepper-sim", machine="cvd-chamber-01"}
```

Ledger:

```bash
kubectl -n agentium-demo exec statefulset/fault-injector -- \
  curl -fsS localhost:8080/admin/ledger | jq

kubectl -n agentium-demo exec statefulset/fault-injector -- \
  curl -fsS localhost:8080/admin/ledger/demo-fault-001 | jq
```

## Expected report quality

- `telemetry[].role == "root"` names non-alerting root metric when applicable, especially `coolant_flow_lpm` for seed `0`.
- `temperature_celsius` is symptom for coolant degradation, not root.
- MES samples cite raw Loki lines from `stepper-sim`.
- Maintenance history comes from Grafana annotations (`kind=cmms`).
- Predictive section includes trend, risk, and time-to-failure estimate or `n/a` if unsupported.
- No invented metric values, log lines, timestamps, or service history.

## Troubleshooting

| Symptom | Check |
|---------|-------|
| No alert after inject | `scada_*` metrics in Prometheus; alert eval may lag ~1 min |
| No agents | `kubectl -n agentium-demo logs -l job-name=agentium-demo-agent-deployer --all-containers` |
| Runner unreachable | `just pf-start`; ensure no local process owns `:18080` |
| Slack missing | `SLACK_BOT_TOKEN`, `SLACK_NOTIFY_CHANNEL_ID`, runner logs |
| Fault stuck active | `just reset`; then check `scada_fault_active` |

## Uninstall

```bash
helm -n agentium-demo uninstall agentium-observability-demo
kubectl delete namespace agentium-demo --ignore-not-found
```
