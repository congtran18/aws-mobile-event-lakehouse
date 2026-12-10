"""Maintenance for quarantine_events: retention DELETE, its own sort order, and input validation."""

from __future__ import annotations

from datetime import UTC, datetime

import pytest

from mel_jobs.iceberg_maintenance import (
    DEFAULT_SORT_ORDER,
    MaintenanceConfig,
    build_maintenance_sql,
    build_quarantine_retention_sql,
)

NOW = datetime(2026, 12, 10, 2, 0, 0, tzinfo=UTC)


def _quarantine_config(**overrides: object) -> MaintenanceConfig:
    defaults: dict[str, object] = {
        "catalog": "glue_catalog",
        "database": "mel_prod_curated",
        "table": "quarantine_events",
        "sort_order": "app_id ASC NULLS LAST",
        "quarantine_retention_days": 90,
    }
    defaults.update(overrides)
    return MaintenanceConfig(**defaults)  # type: ignore[arg-type]


def test_retention_is_a_row_level_delete_with_a_90_day_cutoff() -> None:
    sql = build_quarantine_retention_sql(_quarantine_config(), now_utc=NOW)

    assert sql == (
        "DELETE FROM glue_catalog.mel_prod_curated.quarantine_events "
        "WHERE quarantined_at < TIMESTAMP '2026-09-11 02:00:00'"
    )


def test_retention_requires_a_configured_window() -> None:
    cfg = _quarantine_config(quarantine_retention_days=None)

    with pytest.raises(ValueError, match="quarantine_retention_days is not set"):
        build_quarantine_retention_sql(cfg, now_utc=NOW)


def test_quarantine_compaction_uses_its_own_sort_order_not_silver_columns() -> None:
    stmts = build_maintenance_sql(_quarantine_config(), now_utc=NOW)

    assert "sort_order => 'app_id ASC NULLS LAST'" in stmts[0]
    # Quarantine has no event_name or user_pseudo_id, so Silver's sort order must not leak in.
    assert "event_name" not in stmts[0]
    assert "user_pseudo_id" not in stmts[0]


def test_silver_default_sort_order_is_unchanged() -> None:
    cfg = MaintenanceConfig(
        catalog="glue_catalog", database="mel_prod_curated", table="silver_events"
    )
    stmts = build_maintenance_sql(cfg, now_utc=NOW)

    assert f"sort_order => '{DEFAULT_SORT_ORDER}'" in stmts[0]


def test_unsafe_sort_order_is_rejected() -> None:
    with pytest.raises(ValueError, match="unsafe sort_order"):
        _quarantine_config(sort_order="app_id; DROP TABLE x")


def test_retention_days_must_be_positive() -> None:
    with pytest.raises(ValueError, match="quarantine_retention_days must be at least 1"):
        _quarantine_config(quarantine_retention_days=0)
