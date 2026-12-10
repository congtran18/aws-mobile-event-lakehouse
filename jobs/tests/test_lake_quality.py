"""Quality gates and export guarantees: blank fields, bad receive times, atomic output, types."""

from __future__ import annotations

import json
from pathlib import Path

import duckdb
import pytest

from mel_jobs.lake import LakeQualityError, daily_distinct_counts, export_parquet

EVENT_ID_A = "11111111-1111-4111-8111-111111111111"
EVENT_ID_B = "22222222-2222-4222-8222-222222222222"


def base_line(**overrides: object) -> dict:
    row: dict = {
        "schema_version": 1,
        "event_id": EVENT_ID_A,
        "app_id": "app_one",
        "event_name": "purchase",
        "occurred_at": "2026-12-10T09:00:00+00:00",
        "user_pseudo_id": "user-1",
        "platform": "ios",
        "app_version": "1.2.0",
        "properties": {"amount": 4.99, "ok": True, "screen": "home"},
        "received_at": "2026-12-10T09:00:01+00:00",
        "ingest_version": "1",
    }
    row.update(overrides)
    return row


def write_lake(path: Path, rows: list[dict]) -> Path:
    path.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
    return path


def test_blank_event_id_is_rejected_and_nothing_is_written(tmp_path: Path) -> None:
    lake = write_lake(tmp_path / "lake.jsonl", [base_line(), base_line(event_id="")])
    out = tmp_path / "curated"

    with pytest.raises(LakeQualityError, match="1 of 2 rows miss a required field"):
        export_parquet(lake, out)
    assert not out.exists()


def test_whitespace_app_id_is_rejected(tmp_path: Path) -> None:
    lake = write_lake(tmp_path / "lake.jsonl", [base_line(app_id="   ")])

    with pytest.raises(LakeQualityError, match="miss a required field"):
        daily_distinct_counts(lake)


def test_unparseable_received_at_fails_and_leaves_no_partial_output(tmp_path: Path) -> None:
    lake = write_lake(
        tmp_path / "lake.jsonl",
        [base_line(), base_line(event_id=EVENT_ID_B, received_at="not-a-date")],
    )
    out = tmp_path / "curated"

    with pytest.raises(LakeQualityError, match="unparseable received_at"):
        export_parquet(lake, out)
    # The only entry in the parent directory is the input file: no output, no staging leftovers.
    assert sorted(p.name for p in tmp_path.iterdir()) == ["lake.jsonl"]


def test_empty_file_exports_zero_rows_and_an_empty_directory(tmp_path: Path) -> None:
    lake = tmp_path / "lake.jsonl"
    lake.write_text("", encoding="utf-8")
    out = tmp_path / "curated"

    assert export_parquet(lake, out) == 0
    assert out.is_dir() and not any(out.iterdir())
    assert daily_distinct_counts(lake) == []


def test_properties_are_written_as_a_string_map(tmp_path: Path) -> None:
    lake = write_lake(tmp_path / "lake.jsonl", [base_line()])
    out = tmp_path / "curated"
    export_parquet(lake, out)

    con = duckdb.connect()
    try:
        (col_type, amount, flag) = con.execute(
            "SELECT typeof(properties), properties['amount'], properties['ok'] "
            "FROM read_parquet(?, hive_partitioning=true)",
            [str(out / "**" / "*.parquet")],
        ).fetchone()
    finally:
        con.close()
    assert col_type == "MAP(VARCHAR, VARCHAR)"
    assert amount == "4.99"
    assert flag == "true"


def test_export_uses_zstd_compression(tmp_path: Path) -> None:
    lake = write_lake(tmp_path / "lake.jsonl", [base_line()])
    out = tmp_path / "curated"
    export_parquet(lake, out)

    con = duckdb.connect()
    try:
        codecs = con.execute(
            "SELECT DISTINCT compression FROM parquet_metadata(?)",
            [str(out / "**" / "*.parquet")],
        ).fetchall()
    finally:
        con.close()
    assert codecs == [("ZSTD",)]


def test_duplicate_tie_break_does_not_depend_on_line_order(tmp_path: Path) -> None:
    # Same event_id and same received_at, but different content. The chosen copy must not
    # change when the lines are reversed.
    copy_a = base_line(event_name="purchase_a")
    copy_b = base_line(event_name="purchase_b")
    forward = write_lake(tmp_path / "forward.jsonl", [copy_a, copy_b])
    reverse = write_lake(tmp_path / "reverse.jsonl", [copy_b, copy_a])

    chosen = []
    for name, source in (("forward", forward), ("reverse", reverse)):
        out = tmp_path / f"curated_{name}"
        export_parquet(source, out)
        con = duckdb.connect()
        try:
            (event_name,) = con.execute(
                "SELECT event_name FROM read_parquet(?, hive_partitioning=true)",
                [str(out / "**" / "*.parquet")],
            ).fetchone()
        finally:
            con.close()
        chosen.append(event_name)

    assert chosen[0] == chosen[1]
