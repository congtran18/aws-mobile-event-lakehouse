"""AWS Glue 5.0 (PySpark + Apache Iceberg) Bronze-to-Silver ETL, orchestrated by Airflow.

1. Schema-enforced Bronze JSONL.GZ ingestion driven by packages/event-contract.
2. Quarantine table + circuit breaker when malformed rows exceed the error budget.
3. Idempotent MERGE INTO on the Iceberg Silver table, deduplicated on `event_id`
   (earliest `received_at` wins, deterministic tie-breakers).

There is no staging branch. A bad run is caught by dbt tests on the Gold marts
right after it lands, and Iceberg snapshots let the table roll back.
"""

from __future__ import annotations

import argparse
import json
import re
from dataclasses import asdict, dataclass
from datetime import UTC, date, datetime, timedelta
from typing import Any

from mel_jobs.contract import LakeSchemaContract, load_lake_schema

DEFAULT_TARGET_FILE_SIZE_BYTES = 128 * 1024 * 1024
DEFAULT_MAX_QUARANTINE_RATIO = 0.001
_SAFE_IDENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")
_SAFE_RUN_ID = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
# Firehose writes .../app_id=<id>/dt=<YYYY-MM-DD>/<file>. These patterns recover both keys from
# the object path, which still names them when the JSON line itself cannot be parsed.
APP_ID_IN_PATH = r"app_id=([^/]+)/"
DT_IN_PATH = r"dt=(\d{4}-\d{2}-\d{2})/"
_SOURCE_PATH_COLUMNS = ("src_app_id", "src_dt")


class CircuitBreakerError(RuntimeError):
    """Quarantined rows exceeded the allowed error budget; Silver write aborted."""


@dataclass(frozen=True)
class SilverJobConfig:
    catalog: str
    database: str
    silver_table: str
    quarantine_table: str
    bronze_s3_uri: str
    curated_s3_uri: str
    window_start: date
    window_end: date
    run_id: str
    max_quarantine_ratio: float = DEFAULT_MAX_QUARANTINE_RATIO
    target_file_size_bytes: int = DEFAULT_TARGET_FILE_SIZE_BYTES

    def __post_init__(self) -> None:
        for name, val in (
            ("catalog", self.catalog),
            ("database", self.database),
            ("silver_table", self.silver_table),
            ("quarantine_table", self.quarantine_table),
        ):
            if not _SAFE_IDENT.match(val):
                raise ValueError(f"invalid SQL identifier for {name}: {val!r}")
        if not _SAFE_RUN_ID.match(self.run_id):
            raise ValueError(f"invalid run_id: {self.run_id!r}")
        if self.window_start > self.window_end:
            raise ValueError("window_start must be on or before window_end")
        if not (0.0 <= self.max_quarantine_ratio <= 1.0):
            raise ValueError("max_quarantine_ratio must be between 0 and 1")
        if self.target_file_size_bytes < 1024 * 1024:
            raise ValueError("target_file_size_bytes must be at least 1 MiB")

    @property
    def silver_fqn(self) -> str:
        return f"{self.catalog}.{self.database}.{self.silver_table}"

    @property
    def quarantine_fqn(self) -> str:
        return f"{self.catalog}.{self.database}.{self.quarantine_table}"


@dataclass(frozen=True)
class QuarantineDecision:
    total_rows: int
    clean_rows: int
    quarantined_rows: int
    quarantine_ratio: float


@dataclass(frozen=True)
class SilverRunReport:
    run_id: str
    window_start: str
    window_end: str
    total_rows: int
    clean_rows: int
    quarantined_rows: int
    quarantine_ratio: float
    outcome: str
    status: str


def window_partition_dates(window_start: date, window_end: date) -> tuple[str, ...]:
    """Return every UTC partition date in [window_start, window_end] inclusive."""
    if window_start > window_end:
        raise ValueError("window_start must be on or before window_end")
    days = (window_end - window_start).days + 1
    return tuple((window_start + timedelta(days=offset)).isoformat() for offset in range(days))


def _split_s3_uri(uri: str) -> tuple[str, str]:
    bucket, _, prefix = uri.removeprefix("s3://").partition("/")
    return bucket, prefix.strip("/")


def _list_all_pages(s3_client: Any, **kwargs: Any) -> list[dict[str, Any]]:
    """Return every page of a list_objects_v2 call, following continuation tokens."""
    pages: list[dict[str, Any]] = []
    token: str | None = None
    while True:
        response = s3_client.list_objects_v2(
            **kwargs, **({"ContinuationToken": token} if token else {})
        )
        pages.append(response)
        token = response.get("NextContinuationToken")
        if not response.get("IsTruncated") or not token:
            return pages


def discover_bronze_paths(s3_client: Any, bronze_s3_uri: str, dates: tuple[str, ...]) -> list[str]:
    """Return Spark input globs for each (app_id, dt) partition that holds at least one object.

    Spark raises "Path does not exist" when any glob matches nothing. A quiet day, a day before
    the first event, or a holiday would then fail the whole run. Checking first avoids that.
    """
    bucket, prefix = _split_s3_uri(bronze_s3_uri)
    app_prefixes: list[str] = []
    for page in _list_all_pages(s3_client, Bucket=bucket, Prefix=f"{prefix}/", Delimiter="/"):
        app_prefixes.extend(entry["Prefix"] for entry in page.get("CommonPrefixes", []))

    paths: list[str] = []
    for app_prefix in sorted(app_prefixes):
        for dt in dates:
            partition = f"{app_prefix}dt={dt}/"
            head = s3_client.list_objects_v2(Bucket=bucket, Prefix=partition, MaxKeys=1)
            if head.get("KeyCount", 0) > 0:
                paths.append(f"s3://{bucket}/{partition}*")
    return paths


def evaluate_quarantine_budget(
    total_rows: int, quarantined_rows: int, max_ratio: float
) -> QuarantineDecision:
    """Enforce the error budget circuit breaker before touching Silver."""
    if total_rows < 0 or quarantined_rows < 0 or quarantined_rows > total_rows:
        raise ValueError("invalid row counts for quarantine evaluation")
    ratio = (quarantined_rows / total_rows) if total_rows > 0 else 0.0
    if ratio > max_ratio:
        raise CircuitBreakerError(
            f"quarantine ratio {ratio:.4%} ({quarantined_rows}/{total_rows}) "
            f"exceeded budget {max_ratio:.4%}"
        )
    return QuarantineDecision(
        total_rows=total_rows,
        clean_rows=total_rows - quarantined_rows,
        quarantined_rows=quarantined_rows,
        quarantine_ratio=ratio,
    )


def _iceberg_column_type(lake_type: str) -> str:
    mapping = {
        "int": "INT",
        "string": "STRING",
        "map<string,string>": "MAP<STRING, STRING>",
    }
    return mapping[lake_type]


def build_silver_table_ddl(
    config: SilverJobConfig, contract: LakeSchemaContract | None = None
) -> str:
    """Generate the Apache Iceberg v2 DDL for the Silver events table."""
    schema = contract if contract is not None else load_lake_schema()
    col_defs = [
        f"  {col.name} {_iceberg_column_type(col.lake_type)}" for col in schema.bronze_json_columns
    ]
    col_defs.extend(
        [
            "  occurred_at_ts TIMESTAMP",
            "  received_at_ts TIMESTAMP",
            "  dt DATE",
            "  ingest_run_id STRING",
        ]
    )
    location = f"{config.curated_s3_uri.rstrip('/')}/{config.silver_table}"
    columns_sql = ",\n".join(col_defs)
    return (
        f"CREATE TABLE IF NOT EXISTS {config.silver_fqn} (\n"
        f"{columns_sql}\n"
        ")\n"
        "USING iceberg\n"
        "PARTITIONED BY (days(received_at_ts))\n"
        f"LOCATION '{location}'\n"
        "TBLPROPERTIES (\n"
        "  'format-version' = '2',\n"
        "  'write.format.default' = 'parquet',\n"
        "  'write.parquet.compression-codec' = 'zstd',\n"
        f"  'write.target-file-size-bytes' = '{config.target_file_size_bytes}',\n"
        "  'write.distribution-mode' = 'range',\n"
        "  'write.merge.mode' = 'merge-on-read',\n"
        "  'write.delete.mode' = 'merge-on-read',\n"
        "  'write.update.mode' = 'merge-on-read',\n"
        "  'history.expire.max-snapshot-age-ms' = '604800000',\n"
        "  'commit.retry.num-retries' = '10',\n"
        "  'write.metadata.delete-after-commit.enabled' = 'true',\n"
        "  'write.metadata.previous-versions-max' = '10'\n"
        ")"
    )


def build_quarantine_table_ddl(config: SilverJobConfig) -> str:
    """Generate the Apache Iceberg v2 DDL for quarantined malformed Bronze rows."""
    location = f"{config.curated_s3_uri.rstrip('/')}/{config.quarantine_table}"
    return (
        f"CREATE TABLE IF NOT EXISTS {config.quarantine_fqn} (\n"
        "  run_id STRING,\n"
        "  quarantined_at TIMESTAMP,\n"
        "  error_reason STRING,\n"
        "  raw_payload STRING,\n"
        "  source_dt STRING,\n"
        "  app_id STRING\n"
        ")\n"
        "USING iceberg\n"
        "PARTITIONED BY (days(quarantined_at))\n"
        f"LOCATION '{location}'\n"
        "TBLPROPERTIES (\n"
        "  'format-version' = '2',\n"
        "  'write.format.default' = 'parquet',\n"
        "  'write.parquet.compression-codec' = 'zstd'\n"
        ")"
    )


def build_silver_merge_sql(config: SilverJobConfig, source_view: str) -> str:
    """Build an idempotent MERGE INTO statement against the Silver table."""
    if not _SAFE_IDENT.match(source_view):
        raise ValueError(f"invalid source view name: {source_view!r}")
    # Scope the target scan to the incoming window's received_at_ts range for partition pruning.
    min_ts = f"{config.window_start.isoformat()} 00:00:00"
    return (
        f"MERGE INTO {config.silver_fqn} AS target\n"
        f"USING {source_view} AS source\n"
        f"ON target.event_id = source.event_id "
        f"AND target.received_at_ts >= TIMESTAMP '{min_ts}'\n"
        "WHEN NOT MATCHED THEN INSERT *"
    )


def _bronze_spark_schema(contract: LakeSchemaContract) -> Any:
    from pyspark.sql.types import IntegerType, MapType, StringType, StructField, StructType

    spark_types = {
        "int": IntegerType(),
        "string": StringType(),
        "map<string,string>": MapType(StringType(), StringType()),
    }
    fields = [
        StructField(col.name, spark_types[col.lake_type], nullable=True)
        for col in contract.bronze_json_columns
    ]
    fields.append(StructField("_corrupt_record", StringType(), nullable=True))
    return StructType(fields)


def _build_report(
    config: SilverJobConfig, decision: QuarantineDecision, outcome: str
) -> SilverRunReport:
    return SilverRunReport(
        run_id=config.run_id,
        window_start=config.window_start.isoformat(),
        window_end=config.window_end.isoformat(),
        total_rows=decision.total_rows,
        clean_rows=decision.clean_rows,
        quarantined_rows=decision.quarantined_rows,
        quarantine_ratio=decision.quarantine_ratio,
        outcome=outcome,
        status="succeeded",
    )


def run_glue_silver_job(
    spark: Any,
    config: SilverJobConfig,
    contract: LakeSchemaContract | None = None,
    s3_client: Any | None = None,
) -> SilverRunReport:
    """Execute Bronze -> Silver (Quarantine + MERGE INTO) in an active SparkSession."""
    # to_date, date_format, and from_utc_timestamp follow the session zone. Pin it to UTC so
    # dt and source_dt match ADR 0008 on any cluster, not only on a UTC host.
    spark.conf.set("spark.sql.session.timeZone", "UTC")
    schema = contract if contract is not None else load_lake_schema()
    spark.sql(f"CREATE DATABASE IF NOT EXISTS {config.catalog}.{config.database}")
    spark.sql(build_silver_table_ddl(config, schema))
    spark.sql(build_quarantine_table_ddl(config))

    dates = window_partition_dates(config.window_start, config.window_end)
    if s3_client is None:
        import boto3

        s3_client = boto3.client("s3")
    bronze_paths = discover_bronze_paths(s3_client, config.bronze_s3_uri, dates)
    if not bronze_paths:
        # Nothing landed in this window. Spark would fail on an empty path list, so stop here.
        empty = QuarantineDecision(
            total_rows=0, clean_rows=0, quarantined_rows=0, quarantine_ratio=0.0
        )
        report = _build_report(config, empty, "skipped_empty_window")
        print(json.dumps(asdict(report)))
        return report

    from pyspark import StorageLevel
    from pyspark.sql import Window
    from pyspark.sql import functions as F

    raw_df = (
        spark.read.schema(_bronze_spark_schema(schema))
        .option("mode", "PERMISSIVE")
        .option("columnNameOfCorruptRecord", "_corrupt_record")
        .json(bronze_paths)
    )

    # Persist once. The count, quarantine, and MERGE actions below all read this DataFrame, and
    # without the cache each action would re-read and re-parse the gzipped Bronze files from S3.
    source_path = F.col("_metadata.file_path")
    parsed_df = (
        raw_df.withColumn("src_app_id", F.regexp_extract(source_path, APP_ID_IN_PATH, 1))
        .withColumn("src_dt", F.regexp_extract(source_path, DT_IN_PATH, 1))
        .withColumn("occurred_at_ts", F.to_timestamp(F.col("occurred_at")))
        .withColumn("received_at_ts", F.to_timestamp(F.col("received_at")))
        .persist(StorageLevel.MEMORY_AND_DISK)
    )

    try:
        missing_expr = F.lit(False)
        for field in schema.required_fields:
            missing_expr = missing_expr | F.col(field).isNull() | (F.trim(F.col(field)) == "")

        bad_expr = (
            F.col("_corrupt_record").isNotNull()
            | missing_expr
            | F.col("occurred_at_ts").isNull()
            | F.col("received_at_ts").isNull()
        )

        total_rows = parsed_df.count()
        quarantine_df = parsed_df.filter(bad_expr)
        quarantined_rows = quarantine_df.count()

        if quarantined_rows > 0:
            reason_col = (
                F.when(F.col("_corrupt_record").isNotNull(), F.lit("malformed_json"))
                .when(F.col("received_at_ts").isNull(), F.lit("invalid_received_at"))
                .when(F.col("occurred_at_ts").isNull(), F.lit("invalid_occurred_at"))
                .otherwise(F.lit("missing_required_field"))
            )
            # A corrupt line has no parsed app_id or received_at. The object path still names
            # both, so the row can be traced to its source partition without reopening S3.
            # coalesce only skips NULL, so a JSON value of "" or "   " must be normalized to NULL
            # first. Otherwise the blank value wins and the path fallback never runs.
            json_app_id = F.nullif(F.trim(F.col("app_id")), F.lit(""))
            path_app_id = F.when(F.col("src_app_id") != "", F.col("src_app_id"))
            path_dt = F.when(F.col("src_dt") != "", F.col("src_dt"))
            payload_cols = [c for c in parsed_df.columns if c not in _SOURCE_PATH_COLUMNS]
            quarantine_out = quarantine_df.select(
                F.lit(config.run_id).alias("run_id"),
                F.current_timestamp().alias("quarantined_at"),
                reason_col.alias("error_reason"),
                F.coalesce(F.col("_corrupt_record"), F.to_json(F.struct(*payload_cols))).alias(
                    "raw_payload"
                ),
                F.coalesce(F.date_format(F.col("received_at_ts"), "yyyy-MM-dd"), path_dt).alias(
                    "source_dt"
                ),
                F.coalesce(json_app_id, path_app_id).alias("app_id"),
            )
            quarantine_out.writeTo(config.quarantine_fqn).append()

        # The breaker runs before any Silver write, so a bad batch never reaches the table.
        decision = evaluate_quarantine_budget(
            total_rows, quarantined_rows, config.max_quarantine_ratio
        )

        if decision.clean_rows > 0:
            dedup_window = Window.partitionBy("event_id").orderBy(
                F.col("received_at_ts").asc(),
                F.col("occurred_at_ts").asc(),
                F.col("app_id").asc(),
            )
            clean_df = (
                parsed_df.filter(~bad_expr)
                .drop("_corrupt_record", *_SOURCE_PATH_COLUMNS)
                .withColumn("_rn", F.row_number().over(dedup_window))
                .filter(F.col("_rn") == 1)
                .drop("_rn")
                .withColumn("dt", F.to_date(F.from_utc_timestamp(F.col("received_at_ts"), "UTC")))
                .withColumn("ingest_run_id", F.lit(config.run_id))
                .sortWithinPartitions("app_id", "event_name", "user_pseudo_id")
            )
            clean_df.createOrReplaceTempView("clean_bronze_batch")
            spark.sql(build_silver_merge_sql(config, "clean_bronze_batch"))
            outcome = "merged"
        else:
            outcome = "skipped_empty_window"
    finally:
        # Runs on a failed breaker or MERGE too, so the cached partitions are not left behind.
        parsed_df.unpersist()

    report = _build_report(config, decision, outcome)
    print(json.dumps(asdict(report)))
    return report


def _parse_utc_date(raw: str) -> date:
    """Accept YYYY-MM-DD or an ISO-8601 timestamp in UTC."""
    if len(raw) == 10:
        return date.fromisoformat(raw)
    normalized = raw[:-1] + "+00:00" if raw.endswith("Z") else raw
    return datetime.fromisoformat(normalized).astimezone(UTC).date()


def glue_entrypoint(argv: list[str] | None = None) -> int:
    """CLI/AWS Glue entrypoint configuring Spark for GlueCatalog + Iceberg."""
    parser = argparse.ArgumentParser(description="Run Bronze -> Silver Iceberg ETL")
    parser.add_argument("--catalog", default="glue_catalog")
    parser.add_argument("--database", required=True)
    parser.add_argument("--silver-table", default="silver_events")
    parser.add_argument("--quarantine-table", default="quarantine_events")
    parser.add_argument("--bronze-s3-uri", required=True)
    parser.add_argument("--curated-s3-uri", required=True)
    parser.add_argument("--window-end", required=True, type=_parse_utc_date)
    parser.add_argument("--window-start", type=_parse_utc_date, default=None)
    parser.add_argument("--lookback-days", type=int, default=3)
    parser.add_argument(
        "--run-id",
        default=datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ"),
    )
    parser.add_argument("--max-quarantine-ratio", type=float, default=DEFAULT_MAX_QUARANTINE_RATIO)
    args = parser.parse_args(argv)

    window_start = (
        args.window_start
        if args.window_start is not None
        else args.window_end - timedelta(days=args.lookback_days)
    )

    from pyspark.sql import SparkSession

    config = SilverJobConfig(
        catalog=args.catalog,
        database=args.database,
        silver_table=args.silver_table,
        quarantine_table=args.quarantine_table,
        bronze_s3_uri=args.bronze_s3_uri,
        curated_s3_uri=args.curated_s3_uri,
        window_start=window_start,
        window_end=args.window_end,
        run_id=args.run_id,
        max_quarantine_ratio=args.max_quarantine_ratio,
    )

    spark = (
        SparkSession.builder.appName(f"mel-silver-{config.run_id}")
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
        .config("spark.sql.session.timeZone", "UTC")
        .config("spark.sql.adaptive.enabled", "true")
        .config("spark.sql.iceberg.handle-timestamp-without-timezone", "true")
        .config(f"spark.sql.catalog.{config.catalog}.warehouse", config.curated_s3_uri)
        .getOrCreate()
    )
    try:
        run_glue_silver_job(spark, config)
    finally:
        spark.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(glue_entrypoint())
