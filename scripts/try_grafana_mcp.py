#!/usr/bin/env python3
"""
Probe local mcp-grafana against Grafana port-forwarded from cluster.

Install mcp-grafana v0.14.0 locally, then run port-forward separately:
  kubectl -n agentium-demo port-forward svc/grafana 3000:3000

Examples:
  python3 scripts/try_grafana_mcp.py tools
  python3 scripts/try_grafana_mcp.py panel --start 2026-06-29T12:18:00Z --end 2026-06-29T12:25:00Z
  python3 scripts/try_grafana_mcp.py prometheus --start 2026-06-29T12:18:00Z --end 2026-06-29T12:25:00Z
  python3 scripts/try_grafana_mcp.py compare --start 2026-06-29T12:18:00Z --end 2026-06-29T12:25:00Z

Defaults:
  GRAFANA_URL=http://127.0.0.1:3000
  GRAFANA_USERNAME=admin
  GRAFANA_PASSWORD=admin
"""

from __future__ import annotations

import argparse
import json
import os
import selectors
import shutil
import subprocess
import sys
import time
from typing import Any

ENABLED_TOOLS = "search,datasource,prometheus,loki,dashboard,annotations,runpanelquery"
SENSORS = {
    "temperature_celsius": "scada_chamber_temperature_celsius{machine=~\".+\"}",
    "coolant_flow_lpm": "scada_coolant_flow_lpm{machine=~\".+\"}",
    "vibration_mm_s": "scada_vibration_velocity_mm_s{machine=~\".+\"}",
    "pressure_kpa": "scada_chamber_pressure_kpa{machine=~\".+\"}",
}


class McpStdio:
    def __init__(self, cmd: list[str], env: dict[str, str], debug: bool = False):
        self.debug = debug
        if debug:
            print("Starting:", " ".join(cmd), file=sys.stderr)
        self.proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=0,
            env=env,
        )
        assert self.proc.stdin and self.proc.stdout and self.proc.stderr
        self.next_id = 1
        self.sel = selectors.DefaultSelector()
        self.sel.register(self.proc.stdout, selectors.EVENT_READ, "stdout")
        self.sel.register(self.proc.stderr, selectors.EVENT_READ, "stderr")

    def close(self) -> None:
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                self.proc.kill()

    def _write_frame(self, msg: dict[str, Any]) -> None:
        # MCP stdio uses newline-delimited JSON-RPC messages (not LSP
        # Content-Length framing). mcp-grafana waits for a full line.
        data = (json.dumps(msg, separators=(",", ":")) + "\n").encode()
        if self.debug:
            print(">>>", json.dumps(msg), file=sys.stderr)
        self.proc.stdin.write(data)  # type: ignore[union-attr]
        self.proc.stdin.flush()  # type: ignore[union-attr]

    def notify(self, method: str, params: dict[str, Any] | None = None) -> None:
        msg: dict[str, Any] = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            msg["params"] = params
        self._write_frame(msg)

    def request(self, method: str, params: dict[str, Any] | None = None, timeout: float = 60) -> Any:
        req_id = self.next_id
        self.next_id += 1
        msg: dict[str, Any] = {"jsonrpc": "2.0", "id": req_id, "method": method}
        if params is not None:
            msg["params"] = params
        self._write_frame(msg)
        deadline = time.time() + timeout
        while time.time() < deadline:
            incoming = self._read_message(timeout=max(0.1, deadline - time.time()))
            if incoming is None:
                continue
            if self.debug:
                print("<<<", json.dumps(incoming)[:2000], file=sys.stderr)
            if incoming.get("id") == req_id:
                if "error" in incoming:
                    raise RuntimeError(json.dumps(incoming["error"], indent=2))
                return incoming.get("result")
        raise TimeoutError(f"Timed out waiting for {method} id={req_id}")

    def _read_message(self, timeout: float) -> dict[str, Any] | None:
        events = self.sel.select(timeout)
        if not events:
            return None
        for key, _ in events:
            if key.data == "stderr":
                chunk = os.read(self.proc.stderr.fileno(), 4096)  # type: ignore[union-attr]
                if chunk and self.debug:
                    print(chunk.decode(errors="replace"), file=sys.stderr, end="")
                continue
            return self._read_frame()
        return None

    def _read_frame(self) -> dict[str, Any]:
        stdout = self.proc.stdout  # type: ignore[assignment]
        while True:
            line = stdout.readline()
            if not line:
                raise EOFError("MCP stdout closed")
            line = line.strip()
            if not line:
                continue
            return json.loads(line.decode())


def content_text(result: Any) -> str:
    if isinstance(result, dict) and isinstance(result.get("content"), list):
        texts = [p.get("text") for p in result["content"] if isinstance(p, dict) and isinstance(p.get("text"), str)]
        return "\n".join(texts)
    return json.dumps(result, indent=2)


def call_tool(mcp: McpStdio, name: str, arguments: dict[str, Any]) -> Any:
    return mcp.request("tools/call", {"name": name, "arguments": arguments}, timeout=90)


def print_jsonish(label: str, value: Any, max_chars: int = 20000) -> None:
    print(f"\n=== {label} ===")
    text = content_text(value)
    try:
        print(json.dumps(json.loads(text), indent=2)[:max_chars])
    except Exception:
        print(text[:max_chars])


def summarize_panel(result: Any) -> None:
    data = json.loads(content_text(result))
    print(f"dashboardUid={data.get('dashboardUid')} range={data.get('timeRange')}")
    for pid, panel in data.get("results", {}).items():
        series = panel.get("results") or []
        values = [v for s in series for v in (s.get("values") or [])]
        nums = [float(v[1]) for v in values if isinstance(v, list) and len(v) >= 2]
        title = panel.get("panelTitle")
        if nums:
            print(f"panel {pid} {title}: n={len(nums)} min={min(nums):.3f} max={max(nums):.3f} first={nums[0]:.3f} last={nums[-1]:.3f}")
        else:
            print(f"panel {pid} {title}: NO DATA")


def default_mcp_bin() -> str | None:
    from_path = shutil.which("mcp-grafana")
    if from_path:
        return from_path
    try:
        gopath = subprocess.check_output(["go", "env", "GOPATH"], text=True).strip()
    except Exception:
        gopath = ""
    if gopath:
        candidate = os.path.join(gopath, "bin", "mcp-grafana")
        if os.path.exists(candidate) and os.access(candidate, os.X_OK):
            return candidate
    home_candidate = os.path.expanduser("~/go/bin/mcp-grafana")
    if os.path.exists(home_candidate) and os.access(home_candidate, os.X_OK):
        return home_candidate
    return None


def run(args: argparse.Namespace) -> None:
    mcp_bin = args.mcp_bin or default_mcp_bin()
    if not mcp_bin:
        raise SystemExit("mcp-grafana not found. Install v0.14.0 (`go install github.com/grafana/mcp-grafana/cmd/mcp-grafana@v0.14.0`) or pass --mcp-bin /path/to/mcp-grafana")

    env = os.environ.copy()
    env.update({
        "GRAFANA_URL": args.grafana_url,
        "GRAFANA_USERNAME": args.grafana_username,
        "GRAFANA_PASSWORD": args.grafana_password,
        "HOME": env.get("HOME", "/tmp"),
        "XDG_CACHE_HOME": env.get("XDG_CACHE_HOME", "/tmp/.cache"),
    })
    cmd = [mcp_bin, "-t", "stdio", "--enabled-tools", ENABLED_TOOLS]
    mcp = McpStdio(cmd, env=env, debug=args.verbose)
    try:
        mcp.request("initialize", {
            "protocolVersion": "2025-06-18",
            "capabilities": {},
            "clientInfo": {"name": "try-grafana-mcp", "version": "0.1.0"},
        })
        mcp.notify("notifications/initialized")

        if args.cmd == "tools":
            print(json.dumps(mcp.request("tools/list", {}), indent=2)[:30000])
            return

        if args.cmd in ("panel", "compare"):
            payload = {
                "dashboardUid": args.dashboard_uid,
                "panelIds": [1, 2, 3, 4],
                "queryIndex": 0,
                "start": args.start,
                "end": args.end,
                "datasourceUid": "prometheus",
                "datasourceType": "prometheus",
                "variables": {},
            }
            res = call_tool(mcp, "run_panel_query", payload)
            print_jsonish("run_panel_query raw", res)
            print("\n=== run_panel_query summary ===")
            summarize_panel(res)

        if args.cmd in ("prometheus", "compare"):
            for sensor, expr in SENSORS.items():
                payload = {
                    "datasourceUid": "prometheus",
                    "expr": expr,
                    "queryType": "range",
                    "startTime": args.start,
                    "endTime": args.end,
                    "stepSeconds": 60,
                }
                print_jsonish(f"query_prometheus {sensor}", call_tool(mcp, "query_prometheus", payload))
    finally:
        mcp.close()


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--mcp-bin", help="local mcp-grafana path")
    p.add_argument("--grafana-url", default="http://127.0.0.1:3000")
    p.add_argument("--grafana-username", default="admin")
    p.add_argument("--grafana-password", default="admin")
    p.add_argument("--verbose", "-v", action="store_true")
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("tools")
    for name in ["panel", "prometheus", "compare"]:
        sp = sub.add_parser(name)
        sp.add_argument("--start", required=True)
        sp.add_argument("--end", required=True)
        sp.add_argument("--dashboard-uid", default="agentium-demo-scada")
    run(p.parse_args())


if __name__ == "__main__":
    main()
