#!/usr/bin/env python3
"""Predictive-maintenance episode grader.

Reads e2e artifacts produced by scripts/run-e2e.sh and compares injector
ledger truth with runner conversation/provenance. No LLM judge.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

ROOT_ALIASES = {
    "coolant_flow_lpm": ["coolant_flow_lpm", "scada_coolant_flow_lpm", "coolant flow", "coolant-flow", "coolant"],
    "temperature_celsius": ["temperature_celsius", "scada_chamber_temperature_celsius", "temperature", "chamber temperature"],
    "vibration_mm_s": ["vibration_mm_s", "scada_vibration_velocity_mm_s", "vibration"],
    "pressure_kpa": ["pressure_kpa", "scada_chamber_pressure_kpa", "pressure", "chamber pressure"],
}


def load_json(path: Path, default: Any = None) -> Any:
    if not path.exists() or path.stat().st_size == 0:
        return default
    try:
        return json.loads(path.read_text())
    except Exception:
        return default


def flatten_strings(value: Any) -> list[str]:
    out: list[str] = []
    if isinstance(value, str):
        out.append(value)
    elif isinstance(value, dict):
        for v in value.values():
            out.extend(flatten_strings(v))
    elif isinstance(value, list):
        for v in value:
            out.extend(flatten_strings(v))
    return out


def extract_ledger_row(ledger: Any) -> dict[str, Any]:
    if isinstance(ledger, dict):
        if "ground_truth" in ledger:
            return ledger
        items = ledger.get("items")
        if isinstance(items, list) and items:
            return extract_ledger_row(items[0])
    if isinstance(ledger, list) and ledger:
        return extract_ledger_row(ledger[0])
    return {}


def aliases(metric: str) -> list[str]:
    metric = (metric or "").lower()
    return ROOT_ALIASES.get(metric, [metric, metric.replace("_", " ")])


def contains_alias(text: str, metric: str) -> bool:
    low = text.lower()
    return any(a and a.lower() in low for a in aliases(metric))


def find_root_section(report: str) -> str:
    low = report.lower()
    idx = low.find("likely root cause")
    if idx >= 0:
        return report[idx : idx + 600]
    idx = low.find("root cause")
    if idx >= 0:
        return report[idx : idx + 600]
    # Fallback: table row with role ROOT/root.
    for line in report.splitlines():
        if re.search(r"\broot\b", line, re.I):
            return line
    return report[:1000]


def metric_lines(report: str, metric: str) -> list[str]:
    out: list[str] = []
    for line in report.splitlines():
        if contains_alias(line, metric):
            out.append(line)
    return out


def numbers(text: str) -> list[float]:
    vals = []
    for m in re.finditer(r"(?<![A-Za-z0-9_])-?\d+(?:\.\d+)?", text):
        try:
            vals.append(float(m.group(0)))
        except ValueError:
            pass
    return vals


def check_band(report: str, metric: str, band: dict[str, Any]) -> tuple[bool, str]:
    lines = metric_lines(report, metric)
    vals = numbers("\n".join(lines))
    if not vals:
        return False, f"no numeric values found for {metric}"

    baseline = band.get("baseline")
    if isinstance(baseline, list) and len(baseline) == 2:
        lo, hi = float(baseline[0]), float(baseline[1])
        if not any(lo <= v <= hi for v in vals):
            return False, f"no {metric} baseline value in [{lo}, {hi}] (seen {vals})"

    if band.get("peak_min") is not None:
        peak_min = float(band["peak_min"])
        if not any(v >= peak_min for v in vals):
            return False, f"no {metric} peak >= {peak_min} (seen {vals})"

    if band.get("trough_max") is not None:
        trough_max = float(band["trough_max"])
        if not any(v <= trough_max for v in vals):
            return False, f"no {metric} trough <= {trough_max} (seen {vals})"

    return True, f"{metric} values plausible (seen {vals})"


def add(results: list[dict[str, str]], tier: str, status: str, detail: str) -> None:
    results.append({"tier": tier, "status": status, "detail": detail})


def grade(artifacts: Path, strict_bands: bool) -> tuple[list[dict[str, str]], int]:
    results: list[dict[str, str]] = []

    ledger = load_json(artifacts / "ledger.json", {})
    row = extract_ledger_row(ledger)
    truth = row.get("ground_truth") or load_json(artifacts / "ground-truth.json", {}) or {}
    meta = load_json(artifacts / "run-meta.json", {}) or {}

    conversation = load_json(artifacts / "conversation-history.json", {})
    tool_calls = load_json(artifacts / "tool-calls.json", {})
    llm_calls = load_json(artifacts / "llm-calls.json", {})

    conversation_text = "\n".join(flatten_strings(conversation))
    report_text = "\n".join([conversation_text, "\n".join(flatten_strings(llm_calls))])
    tool_text = "\n".join(flatten_strings(tool_calls))
    tool_raw = json.dumps(tool_calls, sort_keys=True, default=str)

    context_id = ""
    ctx_file = artifacts / "context_id.txt"
    if ctx_file.exists():
        context_id = ctx_file.read_text().strip()
    context_id = context_id or str(meta.get("context_id") or "")
    context_join = load_json(artifacts / "context-join.json", {}) or {}

    incident_id = str(truth.get("incident_id") or row.get("incident_id") or meta.get("incident_id") or "")
    root_metric = str(truth.get("root_metric") or "")
    alerting_metric = str(truth.get("alerting_metric") or "")

    # 1. Pipeline liveness.
    if context_id and conversation_text.strip():
        add(results, "liveness.context_report", "PASS", f"context_id={context_id}; conversation-history present")
    else:
        add(results, "liveness.context_report", "FAIL", "missing context_id or conversation-history")

    if isinstance(context_join, dict) and context_join.get("context_id") == context_id:
        add(results, "join.context_id", "PASS", f"joined via {context_join.get('reason', 'unknown')}")
    elif context_join:
        add(results, "join.context_id", "FAIL", "context-join.json disagrees with context_id.txt")
    else:
        add(results, "join.context_id", "WARN", "context-join.json missing; older artifacts or manual run")

    if incident_id and incident_id in report_text:
        add(results, "join.incident_id_echo", "PASS", f"report/provenance echoes incident_id={incident_id}")
    elif incident_id:
        add(results, "join.incident_id_echo", "WARN", f"incident_id={incident_id} not found in report/provenance; time-overlap join used")

    if re.search(r"slack|slack_notify|slack-notify", tool_text + "\n" + report_text, re.I):
        add(results, "liveness.slack", "PASS", "Slack notify evidence found")
    else:
        add(results, "liveness.slack", "WARN", "Slack notify evidence not found in artifacts")

    # 2. Root-cause correctness.
    if not root_metric or not alerting_metric:
        add(results, "root_cause.truth", "FAIL", "ledger ground_truth missing root_metric/alerting_metric")
    else:
        root_section = find_root_section(report_text)
        has_root = contains_alias(root_section, root_metric) or contains_alias(report_text, root_metric)
        root_section_has_alert = contains_alias(root_section, alerting_metric)
        root_section_has_root = contains_alias(root_section, root_metric)
        if has_root and (root_section_has_root or not root_section_has_alert):
            add(results, "root_cause.correct", "PASS", f"report names root_metric={root_metric}; alerting_metric={alerting_metric}")
        elif has_root:
            add(results, "root_cause.correct", "FAIL", f"root metric appears only outside root-cause section; root section may name symptom={alerting_metric}")
        else:
            add(results, "root_cause.correct", "FAIL", f"report does not name expected root_metric={root_metric}")

    # 3. Evidence grounding: required queries in provenance.
    required_queries = truth.get("required_queries") or []
    if not required_queries:
        add(results, "evidence.required_queries", "FAIL", "ledger ground_truth.required_queries missing")
    else:
        for i, req in enumerate(required_queries):
            regex = str(req.get("regex") or "")
            labels = req.get("labels") or {}
            ok_regex = bool(regex) and re.search(regex, tool_raw + "\n" + tool_text, re.I) is not None
            missing_labels = [f"{k}={v}" for k, v in labels.items() if str(k) not in tool_raw or str(v) not in tool_raw]
            if ok_regex and not missing_labels:
                add(results, f"evidence.required_query[{i}]", "PASS", f"matched {regex}")
            else:
                detail = []
                if not ok_regex:
                    detail.append(f"regex not found: {regex}")
                if missing_labels:
                    detail.append(f"labels not found: {', '.join(missing_labels)}")
                add(results, f"evidence.required_query[{i}]", "FAIL", "; ".join(detail))

    # 4. Metric values in band.
    bands = truth.get("expected_bands") or {}
    if not bands:
        add(results, "metric_bands", "WARN", "no expected_bands in ledger")
    else:
        for metric, band in bands.items():
            ok, detail = check_band(report_text, metric, band if isinstance(band, dict) else {})
            status = "PASS" if ok else ("FAIL" if strict_bands else "WARN")
            add(results, f"metric_bands.{metric}", status, detail)

    # 5. Recommended action keywords.
    keywords = [str(k).lower() for k in (truth.get("expected_action_keywords") or [])]
    missing = [k for k in keywords if k not in report_text.lower()]
    if keywords and not missing:
        add(results, "actions.keywords", "PASS", f"found {', '.join(keywords)}")
    elif keywords:
        add(results, "actions.keywords", "FAIL", f"missing keywords: {', '.join(missing)}")
    else:
        add(results, "actions.keywords", "WARN", "no expected_action_keywords in ledger")

    # 6. Predictive section.
    if re.search(r"predictive|time to|time-to|threshold|risk", report_text, re.I):
        add(results, "predictive.section", "PASS", "predictive/risk wording found")
    else:
        add(results, "predictive.section", "FAIL", "predictive assessment missing")

    failed = any(r["status"] == "FAIL" for r in results)
    return results, 1 if failed else 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Grade predictive-maintenance e2e artifacts")
    parser.add_argument("artifacts", nargs="?", default=None, help="Artifact dir from run-e2e.sh")
    parser.add_argument("--artifacts", dest="artifacts_flag", help="Artifact dir from run-e2e.sh")
    parser.add_argument("--json", action="store_true", help="Emit JSON result")
    parser.add_argument("--strict-bands", action="store_true", help="Fail when report metric bands cannot be parsed or are out of band")
    args = parser.parse_args()

    artifacts = Path(args.artifacts_flag or args.artifacts or ".").resolve()
    results, code = grade(artifacts, args.strict_bands)

    if args.json:
        print(json.dumps({"artifacts": str(artifacts), "status": "FAIL" if code else "PASS", "results": results}, indent=2))
    else:
        print(f"[grade] artifacts={artifacts}")
        for r in results:
            print(f"[{r['status']}] {r['tier']}: {r['detail']}")
        print(f"[grade] {'FAIL' if code else 'PASS'}")
    return code


if __name__ == "__main__":
    sys.exit(main())
