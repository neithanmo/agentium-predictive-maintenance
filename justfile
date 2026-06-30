# Predictive maintenance demo helper commands.
# Run from this directory, or: just -f demo/predictive-maintenance/justfile <recipe>

set dotenv-load := true

demo_dir := justfile_directory()
default_registry := env_var_or_default("MAINTENANCE_DEMO_REGISTRY", "ghcr.io/semiotic-ai/agent-platform-demo")
default_tag := env_var_or_default("MAINTENANCE_DEMO_TAG", "latest")
default_runner_image := env_var_or_default("MAINTENANCE_DEMO_RUNNER_IMAGE", "agentium-runner:demo")
runner_build_mode := env_var_or_default("RUNNER_BUILD_MODE", "release")
agentium_os_version := env_var_or_default("AGENTIUM_OS_VERSION", "v0.1.2")
agentium_os_repo := env_var_or_default("AGENTIUM_OS_REPO", "https://github.com/semiotic-agentium/agentium-os.git")
agentium_os_ref := env_var_or_default("AGENTIUM_OS_REF", "main")
mcp_grafana_version := env_var_or_default("MCP_GRAFANA_VERSION", "v0.14.0")
cluster := "agentium"
default_namespace := env_var_or_default("NAMESPACE", "agentium-demo")
default_runner_secret := env_var_or_default("RUNNER_SECRET", "agentium-demo-secrets")
default_runner_token_key := env_var_or_default("RUNNER_TOKEN_KEY", "RUNNER_TOKEN")

# Local-dev (no cluster) settings. The runner + cargo-agent-platform crates live
# in the parent monorepo (two levels up from this demo dir).
local_runner_url := env_var_or_default("RUNNER_URL", "http://127.0.0.1:18080")
local_serve_addr := env_var_or_default("RUNNER_SERVE_ADDR", "127.0.0.1:18080")
grafana_mcp_config := env_var_or_default("GRAFANA_MCP_CONFIG", "/tmp/grafana-mcp-servers.json")
grafana_mcp_url := env_var_or_default("GRAFANA_URL", "http://127.0.0.1:3000")
grafana_mcp_user := env_var_or_default("GRAFANA_USERNAME", "admin")

# List recipes.
default:
    @just --justfile {{justfile()}} --list

# Validate local service workspace and Helm chart rendering.
check:
    #!/usr/bin/env bash
    set -euo pipefail
    cd "{{demo_dir}}"
    cargo check --workspace
    helm template agentium-observability-demo ./helm >/tmp/predictive-maintenance-helm.yaml
    echo "[check] cargo + helm ok"

# Repack helm/files/demo-agents.tar from current agent sources.
pack-agents:
    #!/usr/bin/env bash
    set -euo pipefail
    cd "{{demo_dir}}"
    out=helm/files/demo-agents.tar
    mkdir -p "$(dirname "$out")"
    tar --sort=name --owner=0 --group=0 --numeric-owner \
        --mtime='2026-01-01 00:00:00 UTC' \
        -cf "$out" \
        agents/maintenance-coordinator \
        agents/telemetry-investigator \
        agents/slack-notify
    echo "[pack-agents] wrote $out ($(stat -c%s "$out") bytes)"

# Create local k3d cluster used by demo. Idempotent.
cluster-create:
    #!/usr/bin/env bash
    set -euo pipefail
    cd "{{demo_dir}}/k3d"
    if k3d cluster list -o json | grep -q '"name":[[:space:]]*"{{cluster}}"'; then
      echo "[cluster-create] cluster '{{cluster}}' already exists, skipping"
      exit 0
    fi
    k3d cluster create --config cluster.yaml
    kubectl wait --for=condition=Ready node --all --timeout=120s

# Delete local k3d cluster.
cluster-delete:
    k3d cluster delete {{cluster}}

# Build demo service images. Runner image is assumed prebuilt/pulled.
build-services registry=default_registry tag=default_tag:
    #!/usr/bin/env bash
    set -euo pipefail
    cd "{{demo_dir}}"
    docker build -t '{{registry}}/stepper-sim:{{tag}}' -f services/stepper-sim/Dockerfile .
    docker build -t '{{registry}}/fault-injector:{{tag}}' -f services/fault-injector/Dockerfile .

# Build runner image. Default uses released agentium-os binaries; source mode clones/builds AGENTIUM_OS_REF.
build-runner runner_image=default_runner_image mode=runner_build_mode:
    #!/usr/bin/env bash
    set -euo pipefail
    cd "{{demo_dir}}"
    case '{{mode}}' in
      release)
        docker build -t '{{runner_image}}' \
          -f Dockerfile.runner-demo \
          --build-arg AGENTIUM_OS_VERSION='{{agentium_os_version}}' \
          --build-arg MCP_GRAFANA_VERSION='{{mcp_grafana_version}}' \
          .
        ;;
      source)
        # DOCKER_NO_CACHE=1 forces a fresh clone + recompile of AGENTIUM_OS_REF.
        # Docker caches the `git clone` layer on the command string, not the branch
        # HEAD, so without this it silently reuses whatever commit was cloned first
        # and new pushes to the branch are invisible. Source mode only — release mode
        # pins a versioned binary, so its cache is always correct.
        nocache=()
        [[ "${DOCKER_NO_CACHE:-0}" == "1" ]] && nocache=(--no-cache-filter web-builder --no-cache-filter builder)
        docker build -t '{{runner_image}}' \
          -f Dockerfile.runner-demo.source \
          "${nocache[@]}" \
          --build-arg AGENTIUM_OS_REPO='{{agentium_os_repo}}' \
          --build-arg AGENTIUM_OS_REF='{{agentium_os_ref}}' \
          --build-arg MCP_GRAFANA_VERSION='{{mcp_grafana_version}}' \
          .
        ;;
      *)
        echo "unknown RUNNER_BUILD_MODE='{{mode}}' (use release or source)" >&2
        exit 1
        ;;
    esac

# Build services, and optionally runner with BUILD_RUNNER_IMAGE=1.
build-images registry=default_registry tag=default_tag runner_image=default_runner_image:
    #!/usr/bin/env bash
    set -euo pipefail
    if [[ "${BUILD_RUNNER_IMAGE:-0}" == "1" ]]; then
      just --justfile "{{justfile()}}" build-runner '{{runner_image}}'
    else
      echo "[build-images] skipping runner build; using runner_image={{runner_image}}"
      echo "[build-images] set BUILD_RUNNER_IMAGE=1 to build runner (RUNNER_BUILD_MODE=release|source)"
    fi
    just --justfile "{{justfile()}}" build-services '{{registry}}' '{{tag}}'

# Load images into k3d/kind cluster.
load-images kind='k3d' registry=default_registry tag=default_tag runner_image=default_runner_image:
    #!/usr/bin/env bash
    set -euo pipefail
    images=(
      '{{runner_image}}'
      '{{registry}}/stepper-sim:{{tag}}'
      '{{registry}}/fault-injector:{{tag}}'
    )
    case '{{kind}}' in
      k3d)
        for image in "${images[@]}"; do k3d image import "$image" -c '{{cluster}}'; done
        ;;
      kind)
        for image in "${images[@]}"; do kind load docker-image "$image" --name '{{cluster}}'; done
        ;;
      none|skip)
        echo "[load-images] skip"
        ;;
      *)
        echo "unknown cluster kind '{{kind}}' (use k3d, kind, none)" >&2
        exit 1
        ;;
    esac

# Install/upgrade Helm chart. Extra args pass through to scripts/install.sh.
install *args='':
    cd "{{demo_dir}}" && scripts/install.sh {{args}}

# Full local setup: pack agents, build images, optionally load into cluster, install chart.
setup load='none' *args='':
    #!/usr/bin/env bash
    set -euo pipefail
    just --justfile "{{justfile()}}" pack-agents
    just --justfile "{{justfile()}}" build-images
    if [[ '{{load}}' != 'none' && '{{load}}' != 'skip' ]]; then
      just --justfile "{{justfile()}}" load-images '{{load}}'
    fi
    cd "{{demo_dir}}" && scripts/install.sh {{args}}

# Fresh local k3d path: create cluster, pack/build/load/install.
up *args='':
    just --justfile "{{justfile()}}" cluster-create
    just --justfile "{{justfile()}}" setup k3d {{args}}

# Delete namespace and reinstall from rebuilt images.
nuke kind='k3d' namespace=default_namespace:
    cd "{{demo_dir}}" && NAMESPACE='{{namespace}}' LOAD_KIND='{{kind}}' bash scripts/nuke.sh

# Deploy all demo agents to already-running runner by regenerating then pushing each agent.
deploy-agents namespace=default_namespace secret=default_runner_secret key=default_runner_token_key runner_image=default_runner_image runner_url=local_runner_url:
    just --justfile "{{justfile()}}" push-agents '{{namespace}}' '{{secret}}' '{{key}}' '{{runner_image}}' '{{runner_url}}'

# Regen then push all demo agents, one agent at a time. Uses the deployed runner-compatible CLI image.
push-agents namespace=default_namespace secret=default_runner_secret key=default_runner_token_key runner_image=default_runner_image runner_url=local_runner_url:
    #!/usr/bin/env bash
    set -euo pipefail
    agents=(
      "agents/maintenance-coordinator"
      "agents/telemetry-investigator"
      "agents/slack-notify"
    )
    for agent in "${agents[@]}"; do
      echo "[push-agents] regen $agent"
      just --justfile "{{justfile()}}" regen "$agent" '{{runner_image}}' '{{runner_url}}'
    done
    for agent in "${agents[@]}"; do
      echo "[push-agents] push $agent"
      just --justfile "{{justfile()}}" push "$agent" '{{namespace}}' '{{secret}}' '{{key}}' '{{runner_image}}' '{{runner_url}}'
    done

# Deploy coordinator only to already-running runner. Useful for fast iteration; full incident flow still needs investigator + slack-notify deployed.
deploy-coordinator runner_url='http://127.0.0.1:18080':
    #!/usr/bin/env bash
    set -euo pipefail
    cd "{{demo_dir}}"
    repo_url="{{runner_url}}/repository"
    agent="{{demo_dir}}/agents/maintenance-coordinator"
    cargo-agent-platform regen --repository-url "$repo_url" --path "$agent"
    cargo-agent-platform push \
      --repository-url "$repo_url" \
      --url "{{runner_url}}" \
      --runner-token "${RUNNER_TOKEN:-}" \
      --agents "$agent"

# ---- Local development (no cluster) -------------------------------------------
# Two-terminal flow:
#   term 1:  just dev-runner          # runner + Grafana MCP, foreground
#   term 2:  just dev-setup           # enable MCP + regen agents (DEV_PUSH=1 to deploy)
# The cluster path (helm agent-deployer) does the enable/regen/push automatically;
# these recipes reproduce it locally for fast iteration and to commit generated files.
# Override path with GRAFANA_MCP_CONFIG, endpoint with GRAFANA_URL, user with GRAFANA_USERNAME.

# Write a temporary Grafana MCP server config for local dev (uvx-based; host needs `uvx`).
dev-mcp-config:
    #!/usr/bin/env bash
    set -euo pipefail
    cfg='{{grafana_mcp_config}}'
    mkdir -p "$(dirname "$cfg")"
    cat >"$cfg" <<'JSON'
    {
      "mcpServers": {
        "grafana": {
          "command": "uvx",
          "args": ["mcp-grafana", "-t", "stdio"],
          "env": {
            "GRAFANA_URL": "{{grafana_mcp_url}}",
            "GRAFANA_USERNAME": "{{grafana_mcp_user}}",
            "HOME": "/tmp",
            "XDG_CACHE_HOME": "/tmp/.cache"
          },
          "secrets": [
            {
              "name": "GRAFANA_PASSWORD",
              "description": "Grafana credential",
              "reason": "Read Prometheus/Loki/annotations through Grafana MCP"
            }
          ],
          "sandbox": {
            "import_timeout_secs": 60,
            "runtime_call_timeout_secs": 120
          }
        }
      }
    }
    JSON
    echo "[dev-mcp-config] wrote $cfg (GRAFANA_URL={{grafana_mcp_url}})"

# Requires GRAFANA_PASSWORD (defaults to admin). Needs Grafana reachable at GRAFANA_URL
# (e.g. `just pf-start` or a local Grafana on :3000). Run `just dev-setup` in another terminal.

# Start the runner locally in the FOREGROUND with the Grafana MCP config.
dev-runner:
    #!/usr/bin/env bash
    set -euo pipefail
    cfg='{{grafana_mcp_config}}'
    [[ -f "$cfg" ]] || just --justfile "{{justfile()}}" dev-mcp-config
    repo_root="$(cd "{{demo_dir}}/../.." && pwd)"
    mkdir -p "{{demo_dir}}/.run"
    export BAML_MCP_SERVERS_CONFIG="$cfg"
    export GRAFANA_PASSWORD="${GRAFANA_PASSWORD:-admin}"
    echo "[dev-runner] serving {{local_serve_addr}} | mcp=$cfg | provenance={{demo_dir}}/.run/provenance.db"
    cd "$repo_root"
    cargo run -p baml-agent-runner --features baml-agent-runner/grafana-alerts,baml-agent-runner/slack-notify -- \
      --a2a-stdio \
      --serve-http '{{local_serve_addr}}' \
      --provenance-db "{{demo_dir}}/.run/provenance.db"

# Requires `just dev-runner` in another terminal. Set DEV_PUSH=1 to also publish+deploy.

# Enable Grafana MCP + regen all three agents against the running local runner.
dev-setup:
    #!/usr/bin/env bash
    set -euo pipefail
    cfg='{{grafana_mcp_config}}'
    [[ -f "$cfg" ]] || just --justfile "{{justfile()}}" dev-mcp-config
    repo_root="$(cd "{{demo_dir}}/../.." && pwd)"
    repo_url="{{local_runner_url}}/repository"
    token="${RUNNER_TOKEN:-demo-runner-token}"
    export GRAFANA_PASSWORD="${GRAFANA_PASSWORD:-admin}"

    cli=(cargo run -q -p cargo-agent-platform --features baml-rt-builder/grafana-alerts,baml-rt-builder/slack-notify --)
    if command -v cargo-agent-platform >/dev/null 2>&1; then cli=(cargo-agent-platform); fi

    agents=(
      "{{demo_dir}}/agents/maintenance-coordinator"
      "{{demo_dir}}/agents/telemetry-investigator"
      "{{demo_dir}}/agents/slack-notify"
    )
    paths=()
    for a in "${agents[@]}"; do paths+=(--path "$a"); done

    cd "$repo_root"
    echo "[dev-setup] enabling Grafana MCP from $cfg"
    "${cli[@]}" mcp enable grafana --config "$cfg" --repository-url "$repo_url" --runner-token "$token" --yes
    echo "[dev-setup] regenerating agents against $repo_url"
    "${cli[@]}" regen --repository-url "$repo_url" "${paths[@]}"
    if [[ "${DEV_PUSH:-0}" == "1" ]]; then
      echo "[dev-setup] pushing agents to {{local_runner_url}}"
      "${cli[@]}" push --repository-url "$repo_url" --url "{{local_runner_url}}" --runner-token "$token" --agents "${agents[@]}"
    fi
    echo "[dev-setup] done"

# Regen one local agent dir against the local runner. Usage: just dev-regen agents/telemetry-investigator
dev-regen path:
    #!/usr/bin/env bash
    set -euo pipefail
    repo_root="$(cd "{{demo_dir}}/../.." && pwd)"
    repo_url="{{local_runner_url}}/repository"
    cli=(cargo run -q -p cargo-agent-platform --features baml-rt-builder/grafana-alerts,baml-rt-builder/slack-notify --)
    if command -v cargo-agent-platform >/dev/null 2>&1; then cli=(cargo-agent-platform); fi
    cd "$repo_root"
    "${cli[@]}" regen --repository-url "$repo_url" --path "{{demo_dir}}/{{path}}"

# Regen one agent using the deployed runner-compatible CLI image. Usage: just regen agents/telemetry-investigator
regen path runner_image=default_runner_image runner_url=local_runner_url:
    #!/usr/bin/env bash
    set -euo pipefail
    docker run --rm --network host \
      --entrypoint /usr/local/bin/cargo-agent-platform \
      -v "{{demo_dir}}:/work" -w /work \
      '{{runner_image}}' \
      regen \
        --repository-url '{{runner_url}}/repository' \
        --path '/work/{{path}}'

# Push one agent using the deployed runner-compatible CLI image. Usage: just push agents/telemetry-investigator
push path namespace=default_namespace secret=default_runner_secret key=default_runner_token_key runner_image=default_runner_image runner_url=local_runner_url:
    #!/usr/bin/env bash
    set -euo pipefail
    token="${RUNNER_TOKEN:-}"
    if [[ -z "$token" ]]; then
      token="$(kubectl -n '{{namespace}}' get secret '{{secret}}' -o jsonpath='{.data.{{key}}}' | base64 -d)"
    fi
    if [[ -z "$token" ]]; then
      echo "RUNNER_TOKEN empty; set RUNNER_TOKEN or check secret {{namespace}}/{{secret}} key {{key}}" >&2
      exit 1
    fi
    docker run --rm --network host \
      --entrypoint /usr/local/bin/cargo-agent-platform \
      -v "{{demo_dir}}:/work" -w /work \
      -e RUNNER_TOKEN="$token" \
      '{{runner_image}}' \
      push \
        --repository-url '{{runner_url}}/repository' \
        --url '{{runner_url}}' \
        --runner-token "$token" \
        --agents '/work/{{path}}'

# Regen then push one agent using the deployed runner-compatible CLI image. Usage: just regen-push agents/telemetry-investigator
regen-push path namespace=default_namespace secret=default_runner_secret key=default_runner_token_key runner_image=default_runner_image runner_url=local_runner_url:
    just --justfile "{{justfile()}}" regen '{{path}}' '{{runner_image}}' '{{runner_url}}'
    just --justfile "{{justfile()}}" push '{{path}}' '{{namespace}}' '{{secret}}' '{{key}}' '{{runner_image}}' '{{runner_url}}'

# Trigger fault incident.
inject:
    cd "{{demo_dir}}" && scripts/inject-fault.sh

# Reset active demo incident + ledger.
reset:
    cd "{{demo_dir}}" && scripts/reset-demo.sh

# Smoke e2e: inject, wait for context, dump artifacts (SKIP_INSTALL=0 to helm install first).
e2e:
    cd "{{demo_dir}}" && scripts/run-e2e.sh

# Negative-control e2e: no injection, expect no false-positive context.
negative-control:
    cd "{{demo_dir}}" && scripts/run-negative-control.sh

# Seeded evaluation loop: runs seeds + negative controls, aggregates PASS/FAIL.
eval-loop:
    cd "{{demo_dir}}" && scripts/eval-loop.sh

# Follow agentium-runner logs from the cluster. Ctrl-C to stop. Optional: just runner-logs -- --tail=200 --since=10m
runner-logs namespace=default_namespace *args='':
    kubectl -n '{{namespace}}' logs -f statefulset/agentium-runner -c runner {{args}}

# Show namespace workloads, port-forwards, and runner agents (if reachable).
status namespace=default_namespace runner_url='http://127.0.0.1:18080':
    #!/usr/bin/env bash
    set -euo pipefail
    token="${RUNNER_TOKEN:-demo-runner-token}"
    echo "=== pods & services ({{namespace}}) ==="
    kubectl -n '{{namespace}}' get pods,svc
    echo
    just --justfile "{{justfile()}}" pf-status '{{namespace}}'
    echo
    if curl -fsS "{{runner_url}}/readyz" >/dev/null 2>&1; then
      echo "=== runner agents ({{runner_url}}) ==="
      if command -v jq >/dev/null 2>&1; then
        curl -s "{{runner_url}}/agents" | jq -r '.[] | "\(.agent_package)@\(.version)"'
      else
        curl -s "{{runner_url}}/agents"
      fi
      echo
      echo "=== MCP servers ==="
      if command -v jq >/dev/null 2>&1; then
        curl -s -H "X-Runner-Token: $token" "{{runner_url}}/repository/mcp/servers" \
          | jq -r '.servers[] | "\(.server_id) (v\(.latest_version))"'
      else
        curl -s -H "X-Runner-Token: $token" "{{runner_url}}/repository/mcp/servers"
      fi
    else
      echo "=== runner unreachable at {{runner_url}} — run: just pf-start ==="
    fi

# Restart the Agentium runner StatefulSet and wait for rollout.
restart-runner namespace=default_namespace:
    #!/usr/bin/env bash
    set -euo pipefail
    kubectl -n '{{namespace}}' rollout restart statefulset/agentium-runner
    kubectl -n '{{namespace}}' rollout status statefulset/agentium-runner --timeout=5m

# Rebuild/reload images and restart workloads in cluster.
reload kind='k3d' namespace=default_namespace:
    #!/usr/bin/env bash
    set -euo pipefail
    just --justfile "{{justfile()}}" pack-agents
    just --justfile "{{justfile()}}" build-images
    just --justfile "{{justfile()}}" load-images '{{kind}}'
    kubectl -n '{{namespace}}' rollout restart statefulset/agentium-runner || true
    kubectl -n '{{namespace}}' rollout restart deploy/stepper-sim || true
    kubectl -n '{{namespace}}' rollout restart statefulset/fault-injector || true
    kubectl -n '{{namespace}}' rollout status statefulset/agentium-runner --timeout=5m
    kubectl -n '{{namespace}}' rollout status deploy/stepper-sim --timeout=2m
    kubectl -n '{{namespace}}' rollout status statefulset/fault-injector --timeout=2m
    just --justfile "{{justfile()}}" install

# Start demo port-forwards in background. Logs/PIDs live under .run/port-forward/.
pf-start namespace=default_namespace:
    #!/usr/bin/env bash
    set -euo pipefail
    pf_dir="{{demo_dir}}/.run/port-forward"
    mkdir -p "$pf_dir"

    start_pf() {
      local name="$1" svc="$2" local_port="$3" remote_port="$4"
      local pidfile="$pf_dir/$name.pid"
      local logfile="$pf_dir/$name.log"
      if [[ -f "$pidfile" ]] && kill -0 "$(cat "$pidfile")" 2>/dev/null; then
        echo "[pf-start] $name already running pid=$(cat "$pidfile")"
        return 0
      fi
      rm -f "$pidfile"
      echo "[pf-start] $name http://127.0.0.1:$local_port -> svc/$svc:$remote_port"
      kubectl -n '{{namespace}}' port-forward "svc/$svc" "$local_port:$remote_port" >"$logfile" 2>&1 &
      echo $! > "$pidfile"
    }

    start_pf grafana grafana 3000 3000
    start_pf runner agentium-runner 18080 18080
    start_pf prometheus prometheus 9090 9090
    start_pf loki loki 3100 3100
    sleep 1
    just --justfile "{{justfile()}}" pf-status '{{namespace}}'

# Stop demo port-forwards started by pf-start/port-forward.
pf-stop namespace=default_namespace:
    #!/usr/bin/env bash
    set -euo pipefail
    pf_dir="{{demo_dir}}/.run/port-forward"
    shopt -s nullglob
    for pidfile in "$pf_dir"/*.pid; do
      name="$(basename "$pidfile" .pid)"
      pid="$(cat "$pidfile")"
      if kill -0 "$pid" 2>/dev/null; then
        echo "[pf-stop] stopping $name pid=$pid"
        kill "$pid" 2>/dev/null || true
      else
        echo "[pf-stop] $name not running"
      fi
      rm -f "$pidfile"
    done

# Show demo port-forward process status and URLs.
pf-status namespace=default_namespace:
    #!/usr/bin/env bash
    set -euo pipefail
    pf_dir="{{demo_dir}}/.run/port-forward"
    printf '%-12s %-8s %-7s %s\n' NAME PID STATUS URL
    for row in \
      "grafana:3000:http://127.0.0.1:3000" \
      "runner:18080:http://127.0.0.1:18080" \
      "prometheus:9090:http://127.0.0.1:9090" \
      "loki:3100:http://127.0.0.1:3100"; do
      IFS=: read -r name port url_scheme url_rest <<< "$row"
      url="$url_scheme:$url_rest"
      pidfile="$pf_dir/$name.pid"
      if [[ -f "$pidfile" ]] && kill -0 "$(cat "$pidfile")" 2>/dev/null; then
        printf '%-12s %-8s %-7s %s\n' "$name" "$(cat "$pidfile")" running "$url"
      else
        printf '%-12s %-8s %-7s %s\n' "$name" - stopped "$url"
      fi
    done
    echo "logs: $pf_dir/*.log"

# Foreground convenience: start port-forwards and stop them on Ctrl-C.
port-forward namespace=default_namespace:
    #!/usr/bin/env bash
    set -euo pipefail
    just --justfile "{{justfile()}}" pf-start '{{namespace}}'
    echo "[port-forward] running. Ctrl-C stops all demo port-forwards."
    cleanup() { just --justfile "{{justfile()}}" pf-stop '{{namespace}}'; }
    trap cleanup INT TERM EXIT
    while true; do sleep 3600; done

# Build Loom demo script PDF (one act per page) from presentation/demo_script/ slices.
demo-script-pdf include_appendix="1":
    #!/usr/bin/env bash
    set -euo pipefail
    INCLUDE_APPENDIX='{{include_appendix}}' \
      "{{justfile_directory()}}/presentation/scripts/build-demo-script-pdf.sh"
