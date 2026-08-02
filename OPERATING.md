# Predictive Maintenance Demo

Agentium predictive-maintenance copilot over a simulated CVD chamber: continuous SCADA telemetry, MES logs, Grafana alerts, fault injection, investigator agents, maintenance report, Slack notify.

**Operator detail:** [`OPERATING.md`](OPERATING.md)

## Prereqs

- `docker`, `kubectl`, `helm`, `k3d`, `jq`, `curl`, `just`
- Demo image `agentium-runner:demo` — the single `agentium` binary (runner + builder + SDK) running `agentium serve`; loaded into k3d. Build with `just build-release` then `docker build -t agentium-runner:demo .` if missing.
- `.env` with secrets (see below)

> **One binary.** Agentium now ships a single `agentium` binary that wraps the
> former `baml-agent-runner` (runner → `agentium serve`), the build pipeline
> (server-side build on publish), and `cargo-agent-platform` (SDK subcommands:
> `install`, `deploy`, `chat`, `eval`, `new-agent`). There is no separate runner,
> builder, or `cargo-agent-platform` binary. See [`docs/reference/agentium-cli.md`](docs/reference/agentium-cli.md).

## Configure

```bash
cp .env_example .env
$EDITOR .env
```

Minimum for a full run:

```bash
OPENROUTER_API_KEY=...
GRAFANA_PASSWORD=admin
# Read-only Grafana service-account token used by Plasm (glsa_...)
GRAFANA_API_TOKEN=glsa_...
PLASM_AUTH_STORAGE_ENCRYPTION_KEY=<output of: openssl rand -base64 32>
SLACK_BOT_TOKEN=xoxb-...
SLACK_NOTIFY_CHANNEL_ID=C0123456789   # channel ID, not name
```

Optional: `RUNNER_TOKEN=demo-runner-token` (chart default; needed only for host-side `deploy-agents`).

## Run demo

One command installs cluster stack, service images, Helm chart, Grafana MCP, and all three agents via in-cluster deployer Job.

```bash
just nuke k3d
just pf-start
```

`just pf-start` runs port-forwards in background. Alternative: `just port-forward` blocks current terminal and stops forwards on Ctrl-C.

Stop any local runner on `:18080` before port-forwarding.

Verify:

```bash
kubectl -n agentium-demo get pods
curl -s http://127.0.0.1:18080/agents | jq -r '.[].agent_package'
# maintenance-coordinator, telemetry-investigator, slack-notify
```

Open Grafana alert query view, keep port-forwards running, wait ≥10 minutes for baseline telemetry, then:

```bash
just inject
```

Reset / smoke test (cluster must already be installed — `just install` or `just nuke` first):

```bash
just reset
just e2e
```

Fresh install + e2e in one shot:

```bash
SKIP_INSTALL=0 just e2e
```

### URLs (`just pf-start`)

| Service | URL |
|---------|-----|
| Grafana | http://127.0.0.1:3000 (`admin` / `$GRAFANA_PASSWORD`) |
| HighChamberTemperature alert | http://127.0.0.1:3000/alerting/list |
| Agentium runner | http://127.0.0.1:18080 |
| Plasm Grafana MCP health | http://127.0.0.1:3001/v1/health |
| Plasm Grafana MCP endpoint | http://127.0.0.1:3001/mcp |
| Agentium dashboard | `http://127.0.0.1:18080/?view=dashboard&contextId=<id>` |

## What `just nuke` deploys

| In cluster | Purpose |
|------------|---------|
| `stepper-sim` | Simulated CVD chamber: temperature, vibration, pressure, coolant flow, MES logs |
| `fault-injector` | Seeded bounded fault injection, Grafana CMMS/window annotations, ground-truth ledger |
| `grafana`, `prometheus`, `loki`, `alloy` | Observability stack |
| `plasm-grafana` | Plasm Streamable HTTP MCP server for the curated Grafana catalog |
| `agentium-runner` | Single `agentium` binary via `agentium serve` (runner + server-side builder + SDK) + MCP runtime |
| `agentium-demo-agent-deployer` (Job) | Enables Grafana MCP, publishes agents (server-side build on publish) |

The official Grafana MCP runs in the cluster `agentium` image (`/usr/local/bin/mcp-grafana`) and Helm ConfigMap `agentium-demo-mcp`. Plasm runs separately as `deploy/plasm-grafana` and reaches Grafana at `http://grafana:3000/api`.

## Common commands

| Goal | Command |
|------|---------|
| Build the `agentium` binary | `just build-release` (produces `target/release/agentium`) |
| Fresh install | `just nuke k3d` |
| Install only | `just setup k3d` or `just install` |
| First-time cluster + install | `just up` |
| Port-forwards | `just pf-start` / `just pf-stop` / `just pf-status` |
| Workspace overview | `just status` |
| Follow runner logs | `just runner-logs` |
| Rebuild images + restart | `just reload k3d` |
| Inject fault | `just inject` |
| Push agent edits from laptop | `just deploy-agents` |

Equivalent shell entrypoint: `./demo.sh install|inject|reset|e2e`.

## Local agent iteration

```bash
just pf-start
RUNNER_TOKEN=demo-runner-token just deploy-agents
```

Skip MCP setup if cluster already enabled it: `SKIP_MCP_ENABLE=1 just deploy-agents`.

After agent-only changes without local push: `just pack-agents && just install`.

## Honest framing

- Metrics and MES logs are real Prometheus/Loki streams from live pods.
- CMMS/service history is synthetic Grafana annotations from `fault-injector`.
- Agent never sees fault-injector ground truth ledger; grader joins ledger with provenance later.
- Final report lives in Agentium provenance; Slack gets summary pointer.

## Troubleshooting

| Symptom | Check |
|---------|-------|
| Empty `/agents` on `:18080` | Local runner blocking port-forward; use cluster runner via `just pf-start` |
| `deploy-agents` token error | Set `RUNNER_TOKEN=demo-runner-token` in `.env` |
| `grafana` not in MCP config | Normal for host deploy; skip with `SKIP_MCP_ENABLE=1` |
| No alert after inject | Wait for warm-up; check `scada_*` metrics in Prometheus; alert eval may lag ~1 min |
| Hook Job failed | `kubectl -n agentium-demo logs -l job-name=agentium-demo-agent-deployer --all-containers` |

More: [`OPERATING.md`](OPERATING.md), [`helm/README.md`](helm/README.md).
