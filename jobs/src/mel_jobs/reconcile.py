"""Data reconciliation between accepted ingest counts and curated lake counts.

Python port of packages/event-contract/src/reconcile.ts so batch pipelines can
detect silent event loss without crossing into Node.js.
"""

from __future__ import annotations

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
