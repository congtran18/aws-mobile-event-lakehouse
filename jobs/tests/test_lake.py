"""Tests for lake quality checks, DuckDB batch reads, and atomic ZSTD Parquet export."""

from __future__ import annotations

import gzip
import json
from datetime import date
from pathlib import Path

import duckdb
import pytest

from mel_jobs.lake import (
    LakeQualityError,
    check_required_fields,
    daily_distinct_counts,
    export_parquet,
)

EVENT_ID_A = "11111111-1111-4111-8111-111111111111"
EVENT_ID_B = "22222222-2222-4222-8222-222222222222"
EVENT_ID_C = "33333333-3333-4333-8333-333333333333"


def line(
    event_id: str,
    *,
    app_id: str = "app_one",
    received_at: str,
    occurred_at: str | None = None,
    properties: dict[str, object] | None = None,
) -> dict:
    return {
        "schema_version": 1,
        "event_id": event_id,
        "app_id": app_id,
        "event_name": "screen_view",
        "occurred_at": occurred_at or received_at,
        "user_pseudo_id": "user-1",
        "platform": "ios",
        "app_version": "1.2.0",
        "properties": properties if properties is not None else {"screen": "home"},
        "received_at": received_at,
        "ingest_version": "1",
    }


def write_lake(path: Path, rows: list[dict]) -> Path:
    path.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
    return path


def test_retried_copy_counts_once(tmp_path: Path) -> None:
    lake = write_lake(
        tmp_path / "lake.jsonl",
        [
            line(EVENT_ID_A, received_at="2026-12-09T10:00:00+00:00"),
            line(EVENT_ID_A, received_at="2026-12-09T10:00:05+00:00"),
            line(EVENT_ID_B, received_at="2026-12-09T11:00:00+00:00"),
        ],
    )

    counts = daily_distinct_counts(lake)

    assert [(c.app_id, c.dt, c.distinct_events) for c in counts] == [
        ("app_one", date(2026, 12, 9), 2),
    ]


def test_dt_is_the_utc_day_of_receipt_not_occurred_at(tmp_path: Path) -> None:
    lake = write_lake(
        tmp_path / "lake.jsonl",
        [
            line(
                EVENT_ID_A,
                received_at="2026-12-09T23:30:00-05:00",
                occurred_at="2026-12-09T23:30:00-05:00",
            ),
            line(
                EVENT_ID_B,
                received_at="2026-12-10T00:30:00+07:00",
                occurred_at="2026-12-10T00:30:00+07:00",
            ),
        ],
    )

    counts = {c.dt: c.distinct_events for c in daily_distinct_counts(lake)}

    assert counts == {date(2026, 12, 9): 1, date(2026, 12, 10): 1}


def test_late_event_lands_on_its_receipt_day(tmp_path: Path) -> None:
    lake = write_lake(
        tmp_path / "lake.jsonl",
        [
            line(
                EVENT_ID_A,
                received_at="2026-12-10T08:00:00+00:00",
                occurred_at="2026-12-08T20:00:00+00:00",
            ),
        ],
    )

    counts = daily_distinct_counts(lake)

    assert [(c.dt, c.distinct_events) for c in counts] == [(date(2026, 12, 10), 1)]


def test_missing_event_id_fails_the_quality_check(tmp_path: Path) -> None:
    broken = line(EVENT_ID_A, received_at="2026-12-09T10:00:00+00:00")
    broken["event_id"] = None
    lake = write_lake(
        tmp_path / "lake.jsonl",
        [broken, line(EVENT_ID_B, received_at="2026-12-09T10:00:00+00:00")],
    )

    with pytest.raises(LakeQualityError, match="1 of 2 rows miss a required field"):
        check_required_fields(lake)


def test_blank_required_field_and_bad_timestamp_fail_quality_check(tmp_path: Path) -> None:
    blank_app = write_lake(
        tmp_path / "blank.jsonl",
        [line(EVENT_ID_A, app_id="   ", received_at="2026-12-09T10:00:00+00:00")],
    )
    with pytest.raises(LakeQualityError, match="miss a required field"):
        check_required_fields(blank_app)

    bad_ts = write_lake(
        tmp_path / "bad_ts.jsonl",
        [line(EVENT_ID_B, received_at="not-a-timestamp")],
    )
    with pytest.raises(LakeQualityError, match="unparseable received_at"):
        check_required_fields(bad_ts)


def test_malformed_json_line_raises_quality_error(tmp_path: Path) -> None:
    lake = tmp_path / "lake.jsonl"
    lake.write_text('{"event_id": "x"\n', encoding="utf-8")

    with pytest.raises(LakeQualityError, match="could not read"):
        daily_distinct_counts(lake)


def test_missing_file_raises_quality_error(tmp_path: Path) -> None:
    with pytest.raises(LakeQualityError, match="not found"):
        daily_distinct_counts(tmp_path / "absent.jsonl")


def test_empty_file_returns_zero_counts_and_zero_exported_rows(tmp_path: Path) -> None:
    lake = tmp_path / "empty.jsonl"
    lake.write_text("", encoding="utf-8")
    out = tmp_path / "curated"

    assert daily_distinct_counts(lake) == []
    assert export_parquet(lake, out) == 0
    assert out.is_dir()


def test_export_partitions_by_app_and_day_and_casts_properties_to_map(tmp_path: Path) -> None:
    lake = write_lake(
        tmp_path / "lake.jsonl",
        [
            line(
                EVENT_ID_C,
                received_at="2026-12-09T23:50:00+00:00",
                properties={"screen": "home", "count": 3, "paid": True},
            ),
            line(EVENT_ID_C, received_at="2026-12-10T00:10:00+00:00"),
            line(EVENT_ID_A, received_at="2026-12-10T09:00:00+00:00"),
            line(EVENT_ID_B, app_id="app_two", received_at="2026-12-10T09:00:00+00:00"),
        ],
    )
    out = tmp_path / "curated"

    written = export_parquet(lake, out)

    assert written == 3
    assert (out / "app_id=app_one" / "dt=2026-12-09").is_dir()
    assert (out / "app_id=app_one" / "dt=2026-12-10").is_dir()
    assert (out / "app_id=app_two" / "dt=2026-12-10").is_dir()

    con = duckdb.connect()
    try:
        rows = con.execute(
            "SELECT app_id, CAST(dt AS VARCHAR), count(*) "
            "FROM read_parquet(?, hive_partitioning=true) "
            "GROUP BY ALL ORDER BY ALL",
            [str(out / "**" / "*.parquet")],
        ).fetchall()
        props_type, props_val = con.execute(
            "SELECT typeof(properties), properties FROM read_parquet(?, hive_partitioning=true) "
            "WHERE event_id = ?",
            [str(out / "**" / "*.parquet"), EVENT_ID_C],
        ).fetchone()
    finally:
        con.close()
    assert rows == [
        ("app_one", "2026-12-09", 1),
        ("app_one", "2026-12-10", 1),
        ("app_two", "2026-12-10", 1),
    ]
    assert props_type == "MAP(VARCHAR, VARCHAR)"
    assert props_val == {"screen": "home", "count": "3", "paid": "true"}


def test_reads_gzipped_firehose_directory(tmp_path: Path) -> None:
    bronze = tmp_path / "events" / "app_id=app_one" / "dt=2026-12-10"
    bronze.mkdir(parents=True)
    payload = json.dumps(line(EVENT_ID_A, received_at="2026-12-10T08:00:00+00:00")) + "\n"
    with gzip.open(bronze / "part-000.jsonl.gz", "wt", encoding="utf-8") as fh:
        fh.write(payload)

    counts = daily_distinct_counts(tmp_path / "events")
    assert [(c.app_id, c.dt, c.distinct_events) for c in counts] == [
        ("app_one", date(2026, 12, 10), 1)
    ]


def test_export_leaves_no_output_directory_when_validation_fails(tmp_path: Path) -> None:
    broken = line(EVENT_ID_A, received_at="invalid-date")
    lake = write_lake(tmp_path / "lake.jsonl", [broken])
    out = tmp_path / "curated"

    with pytest.raises(LakeQualityError):
        export_parquet(lake, out)

    assert not out.exists()


def test_export_refuses_a_non_empty_output_directory(tmp_path: Path) -> None:
    lake = write_lake(
        tmp_path / "lake.jsonl", [line(EVENT_ID_A, received_at="2026-12-09T10:00:00+00:00")]
    )
    out = tmp_path / "curated"
    out.mkdir()
    (out / "leftover.txt").write_text("old", encoding="utf-8")

    with pytest.raises(LakeQualityError, match="not empty"):
        export_parquet(lake, out)
