"""Unit tests for Glue PySpark Iceberg SQL builders, maintenance SQL, and circuit breakers."""

from __future__ import annotations

import re
from datetime import UTC, date, datetime
from typing import Any

import pytest

from mel_jobs.contract import load_lake_schema
from mel_jobs.glue_silver import (
    APP_ID_IN_PATH,
    DT_IN_PATH,
    CircuitBreakerError,
    SilverJobConfig,
    build_quarantine_table_ddl,
    build_silver_merge_sql,
    build_silver_table_ddl,
    discover_bronze_paths,
    evaluate_quarantine_budget,
    run_glue_silver_job,
    window_partition_dates,
)
from mel_jobs.iceberg_maintenance import MaintenanceConfig, build_maintenance_sql


class _FakeS3:
    """In-memory stand-in for list_objects_v2 with Prefix, Delimiter, and paging."""

    def __init__(self, keys: list[str], page_size: int = 1000) -> None:
        self._keys = sorted(keys)
        self._page_size = page_size

    def list_objects_v2(self, **kwargs: Any) -> dict[str, Any]:
        prefix = kwargs.get("Prefix", "")
        delimiter = kwargs.get("Delimiter")
        matched = [k for k in self._keys if k.startswith(prefix)]
        if delimiter == "/":
            tail = {
                k[len(prefix) :].split("/", 1)[0] + "/" for k in matched if "/" in k[len(prefix) :]
            }
            items = [prefix + name for name in sorted(tail)]
        else:
            items = matched
        start = int(kwargs.get("ContinuationToken", 0))
        page = items[start : start + self._page_size]
        truncated = start + self._page_size < len(items)
        response: dict[str, Any] = {"KeyCount": len(page), "IsTruncated": truncated}
        if truncated:
            response["NextContinuationToken"] = str(start + self._page_size)
        if delimiter == "/":
            response["CommonPrefixes"] = [{"Prefix": p} for p in page]
        else:
            response["Contents"] = [{"Key": k} for k in page]
        return response


class _FakeConf:
    def __init__(self) -> None:
        self.values: dict[str, str] = {}

    def set(self, key: str, value: str) -> None:
        self.values[key] = value


class _FakeSpark:
    """Records SQL and conf calls. Any attempt to read Bronze raises AttributeError."""

    def __init__(self) -> None:
        self.conf = _FakeConf()
        self.sql_calls: list[str] = []

    def sql(self, text: str) -> None:
        self.sql_calls.append(text)


_BRONZE_URI = "s3://mel-prod-lake/events"
_BRONZE_KEYS = [
    "events/app_id=a/dt=2026-12-07/part-0.json.gz",
    "events/app_id=a/dt=2026-12-09/part-0.json.gz",
    "events/app_id=b/dt=2026-12-09/part-1.json.gz",
    "events/app_id=b/dt=2026-12-10/part-0.json.gz",
]
_WINDOW = ("2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10")


def test_discover_bronze_paths_drops_partitions_with_no_objects() -> None:
    # 2026-12-08 has no objects for any app. A glob for it would fail the whole Spark read.
    paths = discover_bronze_paths(_FakeS3(_BRONZE_KEYS, page_size=1), _BRONZE_URI, _WINDOW)

    assert paths == [
        "s3://mel-prod-lake/events/app_id=a/dt=2026-12-07/*",
        "s3://mel-prod-lake/events/app_id=a/dt=2026-12-09/*",
        "s3://mel-prod-lake/events/app_id=b/dt=2026-12-09/*",
        "s3://mel-prod-lake/events/app_id=b/dt=2026-12-10/*",
    ]


def test_discover_bronze_paths_is_empty_when_the_window_has_no_objects() -> None:
    assert discover_bronze_paths(_FakeS3([]), _BRONZE_URI, _WINDOW) == []


def test_empty_window_returns_skipped_without_reading_bronze(
    capsys: pytest.CaptureFixture[str],
) -> None:
    spark = _FakeSpark()

    report = run_glue_silver_job(spark, _config(), s3_client=_FakeS3([]))  # type: ignore[arg-type]

    assert report.outcome == "skipped_empty_window"
    assert report.total_rows == 0
    assert spark.conf.values["spark.sql.session.timeZone"] == "UTC"
    assert not any("MERGE" in call for call in spark.sql_calls)
    assert '"outcome": "skipped_empty_window"' in capsys.readouterr().out


def test_object_path_regexes_recover_app_id_and_dt_for_corrupt_rows() -> None:
    # A corrupt JSON line has no app_id, so the quarantine row takes both keys from the path.
    source = "s3://mel-prod-lake/events/app_id=abc-1/dt=2026-12-09/part-0.json.gz"

    app_match = re.search(APP_ID_IN_PATH, source)
    dt_match = re.search(DT_IN_PATH, source)

    assert app_match is not None and app_match.group(1) == "abc-1"
    assert dt_match is not None and dt_match.group(1) == "2026-12-09"


def _config(**overrides: object) -> SilverJobConfig:
    defaults: dict[str, object] = {
        "catalog": "glue_catalog",
        "database": "mel_prod_curated",
        "silver_table": "silver_events",
        "quarantine_table": "quarantine_events",
        "bronze_s3_uri": "s3://mel-prod-lake/events",
        "curated_s3_uri": "s3://mel-prod-curated/iceberg",
        "window_start": date(2026, 12, 8),
        "window_end": date(2026, 12, 10),
        "run_id": "20261210_01",
    }
    defaults.update(overrides)
    return SilverJobConfig(**defaults)  # type: ignore[arg-type]


def test_window_partition_dates_covers_inclusive_lookback_range() -> None:
    assert window_partition_dates(date(2026, 12, 8), date(2026, 12, 10)) == (
        "2026-12-08",
        "2026-12-09",
        "2026-12-10",
    )


def test_config_rejects_unsafe_identifiers_and_reversed_windows() -> None:
    with pytest.raises(ValueError, match="invalid SQL identifier"):
        _config(database="bad; DROP TABLE x")
    with pytest.raises(ValueError, match="invalid run_id"):
        _config(run_id="bad/branch")
    with pytest.raises(ValueError, match="window_start"):
        _config(window_start=date(2026, 12, 11), window_end=date(2026, 12, 10))


def test_circuit_breaker_trips_only_above_error_budget() -> None:
    ok = evaluate_quarantine_budget(total_rows=1000, quarantined_rows=1, max_ratio=0.001)
    assert ok.clean_rows == 999
    assert ok.quarantine_ratio == 0.001

    empty = evaluate_quarantine_budget(total_rows=0, quarantined_rows=0, max_ratio=0.001)
    assert empty.quarantine_ratio == 0.0

    with pytest.raises(CircuitBreakerError, match="exceeded budget"):
        evaluate_quarantine_budget(total_rows=1000, quarantined_rows=2, max_ratio=0.001)


def test_silver_ddl_derives_every_contract_column_with_iceberg_v2_zstd() -> None:
    contract = load_lake_schema()
    ddl = build_silver_table_ddl(_config(), contract)

    for col in contract.bronze_json_columns:
        assert col.name in ddl
    assert "properties MAP<STRING, STRING>" in ddl
    assert "USING iceberg" in ddl
    assert "PARTITIONED BY (days(received_at_ts))" in ddl
    assert "'write.parquet.compression-codec' = 'zstd'" in ddl
    assert "'commit.retry.num-retries' = '10'" in ddl
    assert "'write.metadata.delete-after-commit.enabled' = 'true'" in ddl
    assert "wap" not in ddl.lower()


def test_quarantine_ddl_and_silver_merge_sql() -> None:
    cfg = _config()
    q_ddl = build_quarantine_table_ddl(cfg)
    assert "quarantine_events" in q_ddl
    assert "PARTITIONED BY (days(quarantined_at))" in q_ddl

    merge_sql = build_silver_merge_sql(cfg, "clean_bronze_batch")
    assert merge_sql.startswith("MERGE INTO glue_catalog.mel_prod_curated.silver_events AS target")
    assert "branch" not in merge_sql
    assert "target.event_id = source.event_id" in merge_sql
    assert "TIMESTAMP '2026-12-08 00:00:00'" in merge_sql
    assert "WHEN NOT MATCHED THEN INSERT *" in merge_sql


def test_maintenance_sql_compacts_expires_and_removes_orphans() -> None:
    cfg = MaintenanceConfig(
        catalog="glue_catalog",
        database="mel_prod_curated",
        table="silver_events",
    )
    stmts = build_maintenance_sql(cfg, now_utc=datetime(2026, 12, 10, 2, 0, 0, tzinfo=UTC))
    assert len(stmts) == 3
    assert "rewrite_data_files" in stmts[0]
    assert "strategy => 'sort'" in stmts[0]
    assert "expire_snapshots" in stmts[1]
    assert "TIMESTAMP '2026-12-03 02:00:00'" in stmts[1]
    assert "remove_orphan_files" in stmts[2]
    assert "TIMESTAMP '2026-12-07 02:00:00'" in stmts[2]
