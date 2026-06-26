#!/usr/bin/env bash
# Delete demo namespace (with stuck-namespace recovery) and reinstall from rebuilt images.
#
# Env knobs:
#   NAMESPACE              target namespace (default: agentium-demo)
#   CLUSTER                k3d cluster name (default: agentium)
#   LOAD_KIND              k3d|kind|none — passed to setup (default: k3d)
#   DELETE_NAMESPACE_WAIT  kubectl delete --timeout (default: 3m)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEMO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
JUSTFILE="$DEMO_DIR/justfile"

NAMESPACE="${NAMESPACE:-agentium-demo}"
CLUSTER="${CLUSTER:-agentium}"
LOAD_KIND="${LOAD_KIND:-k3d}"
DELETE_NAMESPACE_WAIT="${DELETE_NAMESPACE_WAIT:-3m}"

force_finalize_namespace() {
  local ns="$1"
  if ! kubectl get namespace "$ns" >/dev/null 2>&1; then
    return 0
  fi

  echo "[nuke] namespace $ns still present — force-deleting remaining pods"
  kubectl delete pod -n "$ns" --all --force --grace-period=0 --ignore-not-found=true >/dev/null 2>&1 || true

  echo "[nuke] clearing namespace finalizers on $ns"
  kubectl get namespace "$ns" -o json \
    | jq '.spec.finalizers = []' \
    | kubectl replace --raw "/api/v1/namespaces/${ns}/finalize" -f - >/dev/null
}

delete_namespace() {
  local ns="$1"
  if ! kubectl get namespace "$ns" >/dev/null 2>&1; then
    echo "[nuke] namespace $ns not found, skipping delete"
    return 0
  fi

  local phase
  phase="$(kubectl get namespace "$ns" -o jsonpath='{.status.phase}' 2>/dev/null || true)"
  if [[ "$phase" == "Terminating" ]]; then
    echo "[nuke] namespace $ns already terminating (may be stuck) — attempting recovery"
    force_finalize_namespace "$ns"
    return 0
  fi

  echo "[nuke] deleting namespace $ns (timeout=$DELETE_NAMESPACE_WAIT)"
  if kubectl delete namespace "$ns" --ignore-not-found --wait=true --timeout="$DELETE_NAMESPACE_WAIT"; then
    echo "[nuke] namespace $ns deleted"
    return 0
  fi

  echo "[nuke] namespace delete timed out or failed — forcing finalize" >&2
  force_finalize_namespace "$ns"
}

if ! k3d cluster list -o json 2>/dev/null | grep -q '"name":[[:space:]]*"'$CLUSTER'"'; then
  echo "[nuke] k3d cluster '$CLUSTER' missing — creating"
  just --justfile "$JUSTFILE" cluster-create
else
  echo "[nuke] k3d cluster '$CLUSTER' found"
  delete_namespace "$NAMESPACE"
  echo "[nuke] removing legacy cluster-scoped alloy RBAC (if any)"
  kubectl delete clusterrole,clusterrolebinding alloy --ignore-not-found
fi

echo "[nuke] packing agents, building images, loading into cluster, helm install"
just --justfile "$JUSTFILE" setup "$LOAD_KIND"
echo "[nuke] done"
