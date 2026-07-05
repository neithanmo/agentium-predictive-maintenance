#!/usr/bin/env bash
# Enable Grafana MCP, regenerate demo agents against the live runner registry,
# then publish+deploy them into the runner via the released agentium image.
#
# No local agentium/cargo repo required. CLI runs inside RUNNER_IMAGE.
#
# Env knobs:
#   RUNNER_URL         runner base URL (default: http://127.0.0.1:18080)
#   REPOSITORY_URL     repository URL (default: $RUNNER_URL/repository)
#   RUNNER_IMAGE       image containing /usr/local/bin/agentium (default: agentium-runner:demo)
#   MCP_CONFIG         mcp-servers.json path (default: ~/.agentium-os/mcp-servers.json)
#   GRAFANA_MCP_ID     MCP server id (default: grafana)
#   RUNNER_TOKEN       runner token (default: demo-runner-token)
#   SKIP_MCP_ENABLE    1 to skip mcp enable; auto-skipped if server absent from MCP_CONFIG
#   SKIP_REGEN         1 to skip regen
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEMO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

RUNNER_URL="${RUNNER_URL:-http://127.0.0.1:18080}"
REPOSITORY_URL="${REPOSITORY_URL:-$RUNNER_URL/repository}"
RUNNER_IMAGE="${RUNNER_IMAGE:-agentium-runner:demo}"
MCP_CONFIG="${MCP_CONFIG:-$HOME/.agentium-os/mcp-servers.json}"
GRAFANA_MCP_ID="${GRAFANA_MCP_ID:-grafana}"
RUNNER_TOKEN="${RUNNER_TOKEN:-demo-runner-token}"

agent_args=(
  --path /work/agents/maintenance-coordinator
  --path /work/agents/telemetry-investigator
  --path /work/agents/slack-notify
)

push_agents=(
  /work/agents/maintenance-coordinator
  /work/agents/telemetry-investigator
  /work/agents/slack-notify
)

common_env=(
  -e RUNNER_TOKEN="$RUNNER_TOKEN"
)
for key in OPENROUTER_API_KEY BAML_TEST_MODEL BAML_TOOL_MODEL BAML_SYNTHESIS_MODEL GRAFANA_API_TOKEN GRAFANA_API_KEY GRAFANA_PASSWORD SLACK_BOT_TOKEN SLACK_USER_TOKEN SLACK_NOTIFY_CHANNEL_ID; do
  if [[ -n "${!key:-}" ]]; then
    common_env+=(-e "$key=${!key}")
  fi
done

agentium() {
  docker run --rm --network host \
    -v "$DEMO_DIR:/work" \
    -w /work \
    "${common_env[@]}" \
    --entrypoint /usr/local/bin/agentium \
    "$RUNNER_IMAGE" \
    "$@"
}

agentium_with_mcp_config() {
  docker run --rm --network host \
    -v "$DEMO_DIR:/work" \
    -v "$MCP_CONFIG:/config/mcp-servers.json:ro" \
    -w /work \
    "${common_env[@]}" \
    --entrypoint /usr/local/bin/agentium \
    "$RUNNER_IMAGE" \
    "$@"
}

mcp_server_in_config() {
  local config="$1" server_id="$2"
  [[ -f "$config" ]] || return 1
  command -v jq >/dev/null 2>&1 || return 1
  jq -e --arg id "$server_id" '.mcpServers | has($id)' "$config" >/dev/null 2>&1
}

if [[ "${SKIP_MCP_ENABLE:-0}" != "1" ]]; then
  if mcp_server_in_config "$MCP_CONFIG" "$GRAFANA_MCP_ID"; then
    echo "[deploy-agents] enabling MCP server '$GRAFANA_MCP_ID' from $MCP_CONFIG using $RUNNER_IMAGE"
    agentium_with_mcp_config mcp enable "$GRAFANA_MCP_ID" \
      --config /config/mcp-servers.json \
      --repository-url "$REPOSITORY_URL" \
      --runner-token "$RUNNER_TOKEN" \
      --yes
  else
    echo "[deploy-agents] skip mcp enable: '$GRAFANA_MCP_ID' not in $MCP_CONFIG"
    echo "[deploy-agents] (cluster install already enables Grafana MCP via Helm; set MCP_CONFIG or SKIP_MCP_ENABLE=0 to force)"
  fi
fi

if [[ "${SKIP_REGEN:-0}" != "1" ]]; then
  echo "[deploy-agents] regenerating demo agents from $REPOSITORY_URL using $RUNNER_IMAGE"
  agentium regen --repository-url "$REPOSITORY_URL" "${agent_args[@]}"
fi

echo "[deploy-agents] publishing and deploying demo agents to $RUNNER_URL using $RUNNER_IMAGE"
agentium push \
  --repository-url "$REPOSITORY_URL" \
  --url "$RUNNER_URL" \
  --runner-token "$RUNNER_TOKEN" \
  --agents "${push_agents[@]}"

echo "[deploy-agents] done"
