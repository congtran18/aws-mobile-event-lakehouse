"""Tests for Python reconciliation logic and CLI commands."""

from __future__ import annotations

import json
import math
from pathlib import Path

import pytest

from mel_jobs.cli import main
from mel_jobs.reconcile import (
    LossFinding,
    ReconcileCount,
    aggregate_ingest_log_counts,
    build_accepted_logs_insights_query,
    find_loss,
)

EVENT_ID_A = "11111111-1111-4111-8111-111111111111"


def test_find_loss_ignores_retry_surplus_and_flags_real_shortfalls() -> None:
    accepted = [
        ReconcileCount("app_a", "2026-12-09", 10_000),
        ReconcileCount("app_b", "2026-12-09", 1_000),
    ]
    landed = [
        # Surplus from at-least-once retries is never a loss.
        ReconcileCount("app_a", "2026-12-09", 10_050),
        # 5 missing out of 1000 = 0.5% > 0.1% threshold.
        ReconcileCount("app_b", "2026-12-09", 995),
    ]

    assert find_loss(accepted, landed) == [
        LossFinding(
            app_id="app_b",
            dt="2026-12-09",
            accepted=1_000,
            landed=995,
            lost=5,
            loss_ratio=0.005,
        )
    ]


def test_find_loss_validates_inputs() -> None:
    with pytest.raises(ValueError, match="non-negative integer"):
        find_loss([ReconcileCount("a", "2026-12-09", -1)], [])
    with pytest.raises(ValueError, match="two rows"):
        find_loss(
            [ReconcileCount("a", "2026-12-09", 1), ReconcileCount("a", "2026-12-09", 2)],
            [],
        )
    with pytest.raises(ValueError, match="max_loss_ratio"):
        find_loss([], [], max_loss_ratio=math.nan)


def test_cli_counts_export_and_reconcile(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    row = {
        "schema_version": 1,
        "event_id": EVENT_ID_A,
        "app_id": "app_one",
        "event_name": "screen_view",
        "occurred_at": "2026-12-10T08:00:00+00:00",
        "user_pseudo_id": "user-1",
        "platform": "ios",
        "app_version": "1.2.0",
        "properties": {"screen": "home"},
        "received_at": "2026-12-10T08:00:00+00:00",
        "ingest_version": "1",
    }
    lake = tmp_path / "lake.jsonl"
    lake.write_text(json.dumps(row) + "\n", encoding="utf-8")

    assert main(["counts", str(lake)]) == 0
    assert "app_one\t2026-12-10\t1" in capsys.readouterr().out

    out_dir = tmp_path / "parquet"
    assert main(["export", str(lake), str(out_dir)]) == 0
    assert "wrote 1 rows" in capsys.readouterr().out

    accepted = tmp_path / "accepted.json"
    landed = tmp_path / "landed.json"
    accepted.write_text(
        json.dumps([{"app_id": "app_one", "dt": "2026-12-10", "count": 1000}]),
        encoding="utf-8",
    )
    landed.write_text(
        json.dumps([{"app_id": "app_one", "dt": "2026-12-10", "count": 990}]),
        encoding="utf-8",
    )
    assert main(["reconcile", str(accepted), str(landed)]) == 2
    assert "lost=10" in capsys.readouterr().err

    assert main(["counts", str(tmp_path / "missing.jsonl")]) == 1


def test_aggregate_ingest_log_counts_reads_single_and_batch_logs() -> None:
    query = build_accepted_logs_insights_query()
    assert "event_accepted" in query
    assert "batch_accepted" in query

    logs = [
        json.dumps(
            {
                "level": "info",
                "message": "event_accepted",
                "dt": "2026-12-10",
                "app_id": "ios_shop",
            }
        ),
        json.dumps(
            {
                "level": "info",
                "message": "batch_accepted",
                "dt": "2026-12-10",
                "app_counts": {"ios_shop": 3, "android_shop": 2},
            }
        ),
        json.dumps({"level": "error", "message": "sink_write_failed"}),
    ]
    assert aggregate_ingest_log_counts(logs) == [
        ReconcileCount(app_id="android_shop", dt="2026-12-10", count=2),
        ReconcileCount(app_id="ios_shop", dt="2026-12-10", count=4),
    ]
