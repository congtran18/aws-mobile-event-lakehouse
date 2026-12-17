"""Data reconciliation between accepted ingest counts and curated lake counts.

Python port of packages/event-contract/src/reconcile.ts so batch pipelines can
detect silent event loss without crossing into Node.js.
"""

from __future__ import annotations

import json
from collections.abc import Iterable
from dataclasses import dataclass

DEFAULT_MAX_LOSS_RATIO = 0.001


@dataclass(frozen=True)
class ReconcileCount:
    app_id: str
    dt: str
    count: int


@dataclass(frozen=True)
class LossFinding:
    app_id: str
    dt: str
    accepted: int
    landed: int
    lost: int
    loss_ratio: float


def _index_counts(rows: list[ReconcileCount], side: str) -> dict[tuple[str, str], int]:
    index: dict[tuple[str, str], int] = {}
    for row in rows:
        if isinstance(row.count, bool) or not isinstance(row.count, int) or row.count < 0:
            raise ValueError(
                f"{side} count must be a non-negative integer for {row.app_id} {row.dt}"
            )
        key = (row.app_id, row.dt)
        if key in index:
            raise ValueError(f"{side} has two rows for {row.app_id} {row.dt}")
        index[key] = row.count
    return index


def find_loss(
    accepted: list[ReconcileCount],
    landed: list[ReconcileCount],
    max_loss_ratio: float = DEFAULT_MAX_LOSS_RATIO,
) -> list[LossFinding]:
    """Compare ingest accepted counts against distinct event_id counts in the lake.

    Callers must pass ``landed`` as COUNT(DISTINCT event_id) per app and day, never
    a raw row count that could mask missing events behind retry duplicates.
    """
    if not (0.0 <= max_loss_ratio <= 1.0):
        raise ValueError("max_loss_ratio must be between 0 and 1")

    accepted_index = _index_counts(accepted, "accepted")
    landed_index = _index_counts(landed, "landed")

    findings: list[LossFinding] = []
    for (app_id, dt), accepted_count in accepted_index.items():
        landed_count = landed_index.get((app_id, dt), 0)
        lost = accepted_count - landed_count
        if lost <= 0 or accepted_count == 0:
            continue
        loss_ratio = lost / accepted_count
        if loss_ratio > max_loss_ratio:
            findings.append(
                LossFinding(
                    app_id=app_id,
                    dt=dt,
                    accepted=accepted_count,
                    landed=landed_count,
                    lost=lost,
                    loss_ratio=loss_ratio,
                )
            )
    findings.sort(key=lambda item: (item.app_id, item.dt))
    return findings


def build_accepted_logs_insights_query() -> str:
    """Return the CloudWatch Logs Insights query selecting accepted ingest log records."""
    return (
        "fields message, dt, app_id, app_counts\n"
        "| filter message in ['event_accepted', 'batch_accepted']"
    )


def aggregate_ingest_log_counts(
    log_lines: Iterable[str | dict[str, object]],
) -> list[ReconcileCount]:
    """Aggregate structured `event_accepted` and `batch_accepted` logs into ReconcileCount rows."""
    totals: dict[tuple[str, str], int] = {}
    for entry in log_lines:
        record = json.loads(entry) if isinstance(entry, str) else entry
        if not isinstance(record, dict):
            continue
        msg = record.get("message")
        dt = record.get("dt")
        if not isinstance(dt, str) or not dt:
            continue
        if msg == "event_accepted":
            app_id = record.get("app_id")
            if isinstance(app_id, str) and app_id:
                totals[(app_id, dt)] = totals.get((app_id, dt), 0) + 1
        elif msg == "batch_accepted":
            app_counts = record.get("app_counts")
            if isinstance(app_counts, dict):
                for app_id, raw_count in app_counts.items():
                    if isinstance(app_id, str) and isinstance(raw_count, int) and raw_count > 0:
                        totals[(app_id, dt)] = totals.get((app_id, dt), 0) + raw_count

    return [
        ReconcileCount(app_id=app_id, dt=dt, count=count)
        for (app_id, dt), count in sorted(totals.items())
    ]
