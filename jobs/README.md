# Batch & Lakehouse Jobs (`mel-jobs`)

Python data engineering jobs for the event lakehouse:

1. **AWS Glue 5.0 PySpark + Apache Iceberg (`glue_silver.py`)**:
   - Reads Bronze JSONL.GZ files over an idempotent UTC lookback window (`[window_start, window_end]`). Only `app_id`/`dt` partitions that hold objects are read, so a quiet day does not fail the run.
   - Isolates corrupt/invalid rows into `quarantine_events` with a circuit breaker (`max_quarantine_ratio`).
   - Deduplicates by `event_id` (earliest `received_at` wins) and `MERGE INTO`s the Iceberg Silver table directly. There is no staging branch. dbt tests on the Gold marts catch bad data after the write, and Iceberg snapshots allow rollback. See [ADR 0016](../docs/adr/0016-single-orchestrator-and-direct-merge.md).
2. **Iceberg Maintenance (`iceberg_maintenance.py`)**:
   - Sorted binpack compaction (`rewrite_data_files`), snapshot expiration (`expire_snapshots`), and orphan cleanup (`remove_orphan_files`).
3. **DuckDB Local Batch & Reconciliation CLI (`lake.py`, `reconcile.py`, `cli.py`)**:
   - Schema loaded directly from `packages/event-contract/lake-schema.json` (`contract.py`).
   - Validates blank fields and timestamps, writes atomic ZSTD Parquet with `MAP(VARCHAR, VARCHAR)` for `properties`, and runs `find_loss` reconciliation.

## Run locally

```bash
cd jobs
uv sync --python 3.12
uv run mel-jobs counts path/to/lake_or_dir
uv run mel-jobs export path/to/lake_or_dir path/to/empty-dir
uv run mel-jobs reconcile accepted.json landed.json
uv run pytest -v
uv run ruff check . ../dags && uv run ruff format --check . ../dags
```
