"""Apache Iceberg table maintenance procedures for AWS Glue / Spark.

Keeps query performance predictable and S3 storage bounded by running:
1. Sorted binpack compaction (`rewrite_data_files`) to cure Firehose small files.
2. Snapshot expiration (`expire_snapshots`) so old time-travel state expires.
3. Orphan file cleanup (`remove_orphan_files`) after failed/aborted jobs.
"""

from __future__ import annotations

import argparse
import re
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

_SAFE_IDENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")
_SAFE_SORT_ORDER = re.compile(r"^[A-Za-z0-9_ ,]{1,256}$")

# Silver's sort order. Quarantine has no event_name or user_pseudo_id, so it passes its own.
DEFAULT_SORT_ORDER = (
    "app_id ASC NULLS LAST, event_name ASC NULLS LAST, user_pseudo_id ASC NULLS LAST"
)


@dataclass(frozen=True)
class MaintenanceConfig:
    catalog: str
    database: str
    table: str
    target_file_size_bytes: int = 128 * 1024 * 1024
    min_input_files: int = 5
    snapshot_retention_days: int = 7
    retain_last_snapshots: int = 5
    orphan_retention_days: int = 3
    sort_order: str = DEFAULT_SORT_ORDER
    # Set for quarantine_events only: rows older than this are deleted before maintenance.
    quarantine_retention_days: int | None = None

    def __post_init__(self) -> None:
        for name, val in (
            ("catalog", self.catalog),
            ("database", self.database),
            ("table", self.table),
        ):
            if not _SAFE_IDENT.match(val):
                raise ValueError(f"invalid SQL identifier for {name}: {val!r}")
        if not _SAFE_SORT_ORDER.match(self.sort_order):
            raise ValueError(f"unsafe sort_order: {self.sort_order!r}")
        if self.snapshot_retention_days < 1 or self.orphan_retention_days < 1:
            raise ValueError("retention days must be at least 1")
        if self.retain_last_snapshots < 1:
            raise ValueError("retain_last_snapshots must be at least 1")
        if self.quarantine_retention_days is not None and self.quarantine_retention_days < 1:
            raise ValueError("quarantine_retention_days must be at least 1")


def build_maintenance_sql(config: MaintenanceConfig, now_utc: datetime | None = None) -> list[str]:
    """Build deterministic Iceberg maintenance CALL statements."""
    ref = now_utc.astimezone(UTC) if now_utc is not None else datetime.now(UTC)
    snapshot_cutoff = (ref - timedelta(days=config.snapshot_retention_days)).strftime(
        "%Y-%m-%d %H:%M:%S"
    )
    orphan_cutoff = (ref - timedelta(days=config.orphan_retention_days)).strftime(
        "%Y-%m-%d %H:%M:%S"
    )
    table_ref = f"{config.database}.{config.table}"

    return [
        (
            f"CALL {config.catalog}.system.rewrite_data_files("
            f"table => '{table_ref}', "
            "strategy => 'sort', "
            "sort_order => "
            f"'{config.sort_order}', "
            f"options => map('target-file-size-bytes', '{config.target_file_size_bytes}', "
            f"'min-input-files', '{config.min_input_files}')"
            ")"
        ),
        (
            f"CALL {config.catalog}.system.expire_snapshots("
            f"table => '{table_ref}', "
            f"older_than => TIMESTAMP '{snapshot_cutoff}', "
            f"retain_last => {config.retain_last_snapshots}"
            ")"
        ),
        (
            f"CALL {config.catalog}.system.remove_orphan_files("
            f"table => '{table_ref}', "
            f"older_than => TIMESTAMP '{orphan_cutoff}'"
            ")"
        ),
    ]


def build_quarantine_retention_sql(
    config: MaintenanceConfig, now_utc: datetime | None = None
) -> str:
    """Delete quarantined rows past their retention, as an Iceberg row-level DELETE.

    The rows are removed from the table, and expire_snapshots then drops the files that only
    old snapshots referenced. S3 lifecycle rules must not do this, because they delete files
    the table still uses.
    """
    if config.quarantine_retention_days is None:
        raise ValueError("quarantine_retention_days is not set")
    ref = now_utc.astimezone(UTC) if now_utc is not None else datetime.now(UTC)
    cutoff = (ref - timedelta(days=config.quarantine_retention_days)).strftime("%Y-%m-%d %H:%M:%S")
    return (
        f"DELETE FROM {config.catalog}.{config.database}.{config.table} "
        f"WHERE quarantined_at < TIMESTAMP '{cutoff}'"
    )


def run_maintenance(spark: Any, config: MaintenanceConfig) -> None:
    if config.quarantine_retention_days is not None:
        spark.sql(build_quarantine_retention_sql(config))
    for statement in build_maintenance_sql(config):
        spark.sql(statement)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run Iceberg compaction and cleanup")
    parser.add_argument("--catalog", default="glue_catalog")
    parser.add_argument("--database", required=True)
    parser.add_argument("--table", default="silver_events")
    parser.add_argument("--warehouse", required=True)
    parser.add_argument("--sort-order", default=DEFAULT_SORT_ORDER)
    parser.add_argument("--quarantine-retention-days", type=int, default=None)
    args = parser.parse_args(argv)

    from pyspark.sql import SparkSession

    config = MaintenanceConfig(
        catalog=args.catalog,
        database=args.database,
        table=args.table,
        sort_order=args.sort_order,
        quarantine_retention_days=args.quarantine_retention_days,
    )
    spark = (
        SparkSession.builder.appName(f"mel-iceberg-maint-{config.table}")
        # quarantined_at is written in session time, and the retention DELETE compares it to a UTC
        # cutoff. Pin the zone so both sides mean the same instant.
        .config("spark.sql.session.timeZone", "UTC")
        .config(
            "spark.sql.extensions",
            "org.apache.iceberg.spark.extensions.IcebergSparkSessionExtensions",
        )
        .config(f"spark.sql.catalog.{config.catalog}", "org.apache.iceberg.spark.SparkCatalog")
        .config(
            f"spark.sql.catalog.{config.catalog}.catalog-impl",
            "org.apache.iceberg.aws.glue.GlueCatalog",
        )
        .config(
            f"spark.sql.catalog.{config.catalog}.io-impl",
            "org.apache.iceberg.aws.s3.S3FileIO",
        )
        .config(f"spark.sql.catalog.{config.catalog}.warehouse", args.warehouse)
        .getOrCreate()
    )
    try:
        run_maintenance(spark, config)
    finally:
        spark.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
