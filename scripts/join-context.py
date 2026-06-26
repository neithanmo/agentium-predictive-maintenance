#!/usr/bin/env python3
"""Join fault-injector incident_id to runner context_id.

Primary: incident_id appears in context list item (id-via-annotation/report metadata).
Fallback: new context whose timestamp overlaps injector ledger overlap_window.
Last resort: newest context not in baseline.
"""
from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

TIME_KEYS = (
    "createdAt",
    "created_at",
    "startedAt",
    "started_at",
    "updatedAt",
    "updated_at",
    "lastActivityAt",
    "last_activity_at",
    "lastMessageAt",
    "last_message_at",
)


def load(path: Path) -> Any:
    try:
        return json.loads(path.read_text())
    except Exception:
        return {}


def items(obj: Any) -> list[dict[str, Any]]:
    if isinstance(obj, dict):
        raw = obj.get("items") or obj.get("contexts") or obj.get("data") or []
    elif isinstance(obj, list):
        raw = obj
    else:
        raw = []
    return [x for x in raw if isinstance(x, dict)]


def ctx_id(item: dict[str, Any]) -> str:
    for key in ("contextId", "context_id", "id"):
        val = item.get(key)
        if isinstance(val, str) and val:
            return val
    return ""


def parse_time(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    text = value.replace("Z", "+00:00")
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def item_time(item: dict[str, Any]) -> datetime | None:
    for key in TIME_KEYS:
        dt = parse_time(item.get(key))
        if dt is not None:
            return dt
    # Some APIs nest metadata.
    for nested_key in ("metadata", "summary", "context"):
        nested = item.get(nested_key)
        if isinstance(nested, dict):
            dt = item_time(nested)
            if dt is not None:
                return dt
    return None


def ledger_row(ledger: Any, incident_id: str) -> dict[str, Any]:
    candidates: list[dict[str, Any]] = []
    if isinstance(ledger, dict):
        if "incident_id" in ledger or "ground_truth" in ledger:
            candidates.append(ledger)
        for key in ("items", "rows", "data"):
            val = ledger.get(key)
            if isinstance(val, list):
                candidates.extend(x for x in val if isinstance(x, dict))
    elif isinstance(ledger, list):
        candidates.extend(x for x in ledger if isinstance(x, dict))

    if incident_id:
        for row in candidates:
            gt = row.get("ground_truth") if isinstance(row.get("ground_truth"), dict) else {}
            if row.get("incident_id") == incident_id or gt.get("incident_id") == incident_id:
                return row
    return candidates[0] if candidates else {}


def overlap(row: dict[str, Any]) -> tuple[datetime | None, datetime | None]:
    ow = row.get("overlap_window") if isinstance(row.get("overlap_window"), dict) else {}
    start = parse_time(ow.get("starts_at") or row.get("started_at"))
    end = parse_time(ow.get("ends_at") or row.get("ended_at"))
    return start, end


def score(item: dict[str, Any], incident_id: str, start: datetime | None, end: datetime | None) -> tuple[int, str]:
    s = 0
    reasons: list[str] = []
    raw = json.dumps(item, sort_keys=True, default=str)
    if incident_id and incident_id in raw:
        s += 100
        reasons.append("incident_id")

    dt = item_time(item)
    if dt is not None:
        # New firing context should begin during ledger overlap. If ledger end is
        # still null while fault active, start-only match is enough.
        if start is not None and (end is None and dt >= start or end is not None and start <= dt <= end):
            s += 30
            reasons.append("time_overlap")
        # Tie-breaker: newer contexts score slightly higher.
        s += min(int(dt.timestamp()), 4_000_000_000) // 1_000_000
    return s, "+".join(reasons) or "fallback"


def main() -> int:
    ap = argparse.ArgumentParser(description="Pick runner context matching injector incident")
    ap.add_argument("--baseline", required=True, help="contexts snapshot before injection")
    ap.add_argument("--latest", required=True, help="latest contexts snapshot after injection")
    ap.add_argument("--ledger", required=True, help="fault-injector ledger JSON")
    ap.add_argument("--incident-id", required=True)
    ap.add_argument("--explain", action="store_true")
    args = ap.parse_args()

    baseline_ids = {ctx_id(x) for x in items(load(Path(args.baseline)))}
    latest_items = items(load(Path(args.latest)))
    new_items = [x for x in latest_items if ctx_id(x) and ctx_id(x) not in baseline_ids]
    if not new_items:
        return 1

    row = ledger_row(load(Path(args.ledger)), args.incident_id)
    start, end = overlap(row)
    ranked = sorted(
        ((score(x, args.incident_id, start, end), ctx_id(x), x) for x in new_items),
        key=lambda t: (t[0][0], t[1]),
        reverse=True,
    )
    best_score, best_id, _ = ranked[0]
    if args.explain:
        print(json.dumps({
            "context_id": best_id,
            "score": best_score[0],
            "reason": best_score[1],
            "candidates": [
                {"context_id": cid, "score": sc[0], "reason": sc[1]}
                for sc, cid, _ in ranked
            ],
        }, indent=2))
    else:
        print(best_id)
    return 0


if __name__ == "__main__":
    sys.exit(main())
