"""Batch reads and curated Parquet exports over local Bronze JSON lines.

Partitioning follows ADR 0008: `dt` is the UTC day the event was received, not
`occurred_at`. Firehose writes files by receive time, so counts on this day
match what Athena reports for the same window.

Duplicates are kept in the raw lake. The curated Parquet export keeps one row
per `event_id`, the earliest received copy, so a retry that crossed midnight
is not counted twice.
"""

from __future__ import annotations

import shutil
import tempfile
from dataclasses import dataclass
from datetime import date
from pathlib import Path

import duckdb

from mel_jobs.contract import LakeSchemaContract, load_lake_schema

_DUCKDB_TYPE_MAP: dict[str, str] = {
    "int": "INTEGER",
    "string": "VARCHAR",
    # Read properties as JSON first, then cast to MAP(VARCHAR, VARCHAR) for Parquet/Athena.
    "map<string,string>": "JSON",
}

# Reads `received_at` as an instant, then takes its UTC calendar day.
# AT TIME ZONE 'UTC' gives the UTC wall clock regardless of the session time zone.
RECEIVED_UTC_DAY = "CAST(CAST(received_at AS TIMESTAMPTZ) AT TIME ZONE 'UTC' AS DATE)"


class LakeQualityError(ValueError):
    """The lake input cannot be parsed, or rows fail required field/timestamp checks."""


@dataclass(frozen=True)
class DailyCount:
    app_id: str
    dt: date
    distinct_events: int


def _duckdb_columns(contract: LakeSchemaContract) -> dict[str, str]:
    return {col.name: _DUCKDB_TYPE_MAP[col.lake_type] for col in contract.bronze_json_columns}


LAKE_JSON_COLUMNS: dict[str, str] = _duckdb_columns(load_lake_schema())


def _resolve_input_pattern(path: Path) -> str:
    if path.is_file():
        return str(path)
    if path.is_dir():
        matches = sorted(
            p
            for p in path.rglob("*")
            if p.is_file() and p.name.endswith((".jsonl", ".jsonl.gz", ".gz"))
        )
        if not matches:
            raise LakeQualityError(f"no JSON lines files found under directory: {path}")
        # Read directory recursively when files exist.
        return str(path / "**" / "*")
    raise LakeQualityError(f"lake path not found: {path}")


def _source_sql(path: Path, contract: LakeSchemaContract) -> str:
    columns = ", ".join(f"'{name}': '{kind}'" for name, kind in _duckdb_columns(contract).items())
    escaped = _resolve_input_pattern(path).replace("'", "''")
    return (
        f"read_json('{escaped}', format='newline_delimited', columns={{{columns}}}, "
        "hive_partitioning=false, maximum_object_size=1048576)"
    )


def _missing_predicate(contract: LakeSchemaContract) -> str:
    return " OR ".join(
        f"NULLIF(TRIM(CAST({field} AS VARCHAR)), '') IS NULL" for field in contract.required_fields
    )


def _is_empty_file(path: Path) -> bool:
    return path.is_file() and path.stat().st_size == 0


def _run(path: Path, sql: str, contract: LakeSchemaContract) -> list[tuple]:
    """Run SQL against the input and turn parser errors into LakeQualityError."""
    source = _source_sql(path, contract)
    try:
        con = duckdb.connect()
        try:
            return con.execute(sql.format(source=source)).fetchall()
        finally:
            con.close()
    except duckdb.Error as exc:
        raise LakeQualityError(f"could not read {path}: {exc}") from exc


def check_required_fields(path: Path, contract: LakeSchemaContract | None = None) -> int:
    """Return the row count, or raise if any row misses a required field or valid timestamp."""
    if _is_empty_file(path):
        return 0
    schema = contract if contract is not None else load_lake_schema()
    missing = _missing_predicate(schema)
    bad_missing, bad_received, bad_occurred, total = _run(
        path,
        "SELECT "
        f"count(*) FILTER (WHERE {missing}), "
        "count(*) FILTER (WHERE TRY_CAST(received_at AS TIMESTAMPTZ) IS NULL), "
        "count(*) FILTER (WHERE TRY_CAST(occurred_at AS TIMESTAMPTZ) IS NULL), "
        "count(*) FROM {source}",
        schema,
    )[0]
    if bad_missing:
        raise LakeQualityError(f"{bad_missing} of {total} rows miss a required field in {path}")
    if bad_received:
        raise LakeQualityError(
            f"{bad_received} of {total} rows have unparseable received_at in {path}"
        )
    if bad_occurred:
        raise LakeQualityError(
            f"{bad_occurred} of {total} rows have unparseable occurred_at in {path}"
        )
    return int(total)


def daily_distinct_counts(
    path: Path, contract: LakeSchemaContract | None = None
) -> list[DailyCount]:
    """Count distinct event_id per app and UTC receive day."""
    schema = contract if contract is not None else load_lake_schema()
    total = check_required_fields(path, schema)
    if total == 0:
        return []
    rows = _run(
        path,
        f"""
        SELECT app_id, {RECEIVED_UTC_DAY} AS dt, COUNT(DISTINCT event_id) AS distinct_events
        FROM {{source}}
        GROUP BY app_id, dt
        ORDER BY app_id, dt
        """,
        schema,
    )
    return [DailyCount(app_id, dt, n) for app_id, dt, n in rows]


def _projection_sql(contract: LakeSchemaContract) -> str:
    cols: list[str] = []
    for col in contract.bronze_json_columns:
        if col.name == "properties":
            cols.append(
                "COALESCE(CAST(properties AS MAP(VARCHAR, VARCHAR)), MAP([], [])) AS properties"
            )
        else:
            cols.append(col.name)
    cols.append(f"{RECEIVED_UTC_DAY} AS dt")
    return ", ".join(cols)


def export_parquet(path: Path, out_dir: Path, contract: LakeSchemaContract | None = None) -> int:
    """Atomically write one ZSTD Parquet row per event_id, partitioned by app_id and dt.

    Rows with the same event_id keep the copy with the earliest received_at
    (with deterministic tie-breakers). Output is written to a staging directory on
    the same filesystem and moved into ``out_dir`` only on success.
    """
    schema = contract if contract is not None else load_lake_schema()
    total = check_required_fields(path, schema)
    if out_dir.exists() and any(out_dir.iterdir()):
        raise LakeQualityError(f"output directory is not empty: {out_dir}")
    if total == 0:
        out_dir.mkdir(parents=True, exist_ok=True)
        return 0

    out_dir.parent.mkdir(parents=True, exist_ok=True)
    projection = _projection_sql(schema)
    curated = f"""
        SELECT {projection}
        FROM (
            SELECT *, CAST(received_at AS TIMESTAMPTZ) AS received_at_utc
            FROM {{source}}
        )
        QUALIFY row_number() OVER (
            PARTITION BY event_id
            ORDER BY received_at_utc ASC, occurred_at ASC, app_id ASC,
                     event_name ASC, user_pseudo_id ASC, CAST(properties AS VARCHAR) ASC
        ) = 1
    """
    source = _source_sql(path, schema)
    with tempfile.TemporaryDirectory(dir=out_dir.parent, prefix=".mel-export-") as tmp:
        stage_dir = Path(tmp) / "staged"
        stage_dir.mkdir()
        escaped_stage = str(stage_dir).replace("'", "''")
        con = duckdb.connect()
        try:
            con.execute(
                f"COPY ({curated.format(source=source)}) TO '{escaped_stage}' "
                "(FORMAT parquet, COMPRESSION zstd, PARTITION_BY (app_id, dt), "
                "OVERWRITE_OR_IGNORE true)"
            )
            (written,) = con.execute(
                f"SELECT count(*) FROM read_parquet('{escaped_stage}/**/*.parquet', "
                "hive_partitioning=true)"
            ).fetchone()
        except duckdb.Error as exc:
            raise LakeQualityError(f"export failed for {path}: {exc}") from exc
        finally:
            con.close()

        if out_dir.exists():
            out_dir.rmdir()
        shutil.move(str(stage_dir), str(out_dir))
    return int(written)
