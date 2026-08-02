# Predictive Maintenance Demo Helm Chart

Deploys predictive-maintenance demo stack into Kubernetes:

- `stepper-sim`
- `fault-injector`
- Prometheus
- Loki
- Alloy log shipper
- Grafana dashboards/alerts/datasources
- Plasm Grafana MCP server (Streamable HTTP)
- Agentium runner with Grafana webhook route and demo agents

## Install

```bash
helm upgrade --install agentium-observability-demo ./helm \
  --namespace agentium-demo \
  --create-namespace \
  --set secrets.openrouterApiKey="$OPENROUTER_API_KEY" \
  --set secrets.grafanaAdminPassword="$GRAFANA_PASSWORD" \
  --set secrets.grafanaApiToken="$GRAFANA_SERVICE_ACCOUNT_TOKEN" \
  --set secrets.plasmAuthStorageEncryptionKey="$PLASM_AUTH_STORAGE_ENCRYPTION_KEY"
```

`secrets.grafanaApiToken` must be a read-only Grafana service-account token (`glsa_...`) for Plasm to execute Grafana catalog operations. The chart does not create this Grafana-side credential.

With Slack notification:

```bash
helm upgrade --install agentium-observability-demo ./helm \
  --namespace agentium-demo \
  --create-namespace \
  --set secrets.openrouterApiKey="$OPENROUTER_API_KEY" \
  --set secrets.grafanaAdminPassword="$GRAFANA_PASSWORD" \
  --set secrets.slackBotToken="$SLACK_BOT_TOKEN" \
  --set secrets.slackNotifyChannelId="$SLACK_NOTIFY_CHANNEL_ID"
```

`SLACK_NOTIFY_CHANNEL_ID` should be `C...` channel ID, not display name.

Demo wrapper loads `.env` by default and maps known secret env vars into Helm values:

```bash
./demo.sh install
```

Known env vars: `OPENROUTER_API_KEY`, `GRAFANA_PASSWORD`, `GRAFANA_API_KEY`/`GRAFANA_API_TOKEN`, `SLACK_BOT_TOKEN`, `SLACK_USER_TOKEN`, `SLACK_NOTIFY_CHANNEL_ID`, `RUNNER_TOKEN`.

## Common values

```yaml
images:
  registry: ghcr.io/semiotic-ai/agent-platform-demo
  tag: latest
  pullPolicy: IfNotPresent

services:
  stepperSim:
    port: 8080
  faultInjector:
    port: 8080
    storage: 1Gi

agentiumRunner:
  mcp:
    grafana:
      enabled: true
      serverId: grafana
      command: /usr/local/bin/mcp-grafana
      args: ["-t", "stdio"]
      env:
        GRAFANA_URL: http://grafana:3000
        GRAFANA_USERNAME: admin
        HOME: /tmp
        XDG_CACHE_HOME: /tmp/.cache
      secretEnvName: GRAFANA_PASSWORD
  uiBaseUrl: http://localhost:18080
  webhookPath: /webhooks/grafana
  model: x-ai/grok-4.3
```

Use `existingSecrets.name` to mount externally managed secrets. Expected key names live in `values.yaml`.

## Ports

```bash
kubectl -n agentium-demo port-forward svc/grafana 3000:3000
kubectl -n agentium-demo port-forward svc/agentium-runner 18080:18080
```

- Grafana: <http://127.0.0.1:3000>
- Agentium dashboard: `http://127.0.0.1:18080/?view=dashboard&contextId=<context_id>`

## Plasm Grafana MCP

The chart deploys `plasm-grafana` as a separate ClusterIP service. Its curated Grafana catalog is vendored from `neithanmo/plasm-core` branch `chore/benchmark`, commit `02158334a93e1521982e398a870536d34cca8bf0`, and its backend is rewritten to `http://grafana:3000/api` at render time.

Build and load the image for local k3d before installing:

```bash
export GRAFANA_API_TOKEN="$GRAFANA_SERVICE_ACCOUNT_TOKEN"
export PLASM_AUTH_STORAGE_ENCRYPTION_KEY="$(openssl rand -base64 32)"
just build-plasm
k3d image import plasm-server:grafana-demo -c agentium
./demo.sh install
```

Or use `just up`, which builds and imports the image with the other demo images. For a registry-hosted image, override `plasmGrafana.image.repository` and `plasmGrafana.image.tag`.

The in-cluster endpoints are:

- Health: `http://plasm-grafana:3001/v1/health`
- MCP Streamable HTTP: `http://plasm-grafana:3001/mcp`

An init container enables only the `grafana` catalog and provisions one persistent MCP transport key. Retrieve it without writing it to logs:

```bash
PLASM_MCP_API_KEY="$(kubectl -n agentium-demo exec deploy/plasm-grafana -- \
  sh -c 'cat /data/plasm-mcp-client.json' | jq -r .api_key)"
```

Pass it to the MCP client as `Authorization: Bearer $PLASM_MCP_API_KEY`. Treat this value as a secret.

Local verification:

```bash
kubectl -n agentium-demo port-forward svc/plasm-grafana 3001:3001
curl -fsS http://127.0.0.1:3001/v1/health
kubectl -n agentium-demo logs deploy/plasm-grafana --tail=200
kubectl -n agentium-demo exec deploy/plasm-grafana -- sh -c \
  'curl -fsS -H "Authorization: Bearer $GRAFANA_SERVICE_ACCOUNT_TOKEN" \
   http://grafana:3000/api/datasources >/dev/null'
```

The server uses embedded PostgreSQL and the MCP key file on a 2 Gi PVC and is intended as a single-replica local benchmark deployment. `plasmGrafana.enabled=false` disables it.

The current Agentium MCP importer enables the official stdio Grafana MCP server. Plasm is exposed separately for the A/B Streamable HTTP harness described in `GRAFANA-PLASM-MCP-BENCHMARK-AND-K3D-DEPLOYMENT.md`; do not expose both integrations to the model in one measured run.

## Notes

- Chart assumes images already exist in cluster registry or have been loaded into local cluster.
- Runner/deployer image must contain single `agentium` binary.
- Runner/deployer image must contain Grafana MCP adapter runtime. `Dockerfile.runner-demo` bakes `/usr/local/bin/mcp-grafana`; values default to that path.
- Agent deployer Helm hook waits for runner, enables Grafana MCP, regenerates demo agents, then pushes `maintenance-coordinator`, `telemetry-investigator`, and `slack-notify`.
- `fault-injector` writes Grafana annotations and SQLite ledger.
- Agentium runner receives Grafana alerts at `/webhooks/grafana`.
- Final report is in Agentium provenance, not Grafana annotations.
