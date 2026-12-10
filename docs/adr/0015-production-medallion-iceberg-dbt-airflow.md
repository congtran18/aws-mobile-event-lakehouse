# ADR 0015: Production Medallion Lakehouse with Iceberg, Glue 5.0, dbt, and Airflow

- **Status:** Accepted (2026-12-10), partly superseded by [ADR 0016](0016-single-orchestrator-and-direct-merge.md): the Step Functions schedule and the WAP branch flow are removed. Implemented in code; AWS execution unverified (reference repo does not deploy).
- **Date:** 2026-12-10

## Context

Earlier phases intentionally kept the event lake as append-only JSON Lines in S3 ([ADR 0005](0005-json-lake-before-iceberg.md)) with query-time `COUNT(DISTINCT event_id)` deduplication ([ADR 0008](0008-downstream-dedupe-and-partition-time.md)). That leaves four production gaps for Data Engineering workloads:

1. No curated ACID Silver table (small Firehose files and retry duplicates remain on every Athena scan).
2. No isolation for malformed Bronze records (a single bad line either becomes NULL or aborts batch checks).
3. No Gold analytics layer or cohort modeling with automated SQL data tests.
4. No scheduled orchestration or automated Iceberg compaction/snapshot cleanup.

## Decision

Adopt a full production AWS **Medallion (Bronze → Silver → Gold)** architecture while keeping `packages/event-contract` as the cross-language single source of truth:

1. **Cross-language schema contract ([lake-schema.json](../../packages/event-contract/lake-schema.json)):**
   - Synchronized with `LAKE_COLUMNS` and `LAKE_PARTITION_KEYS` via Vitest (`packages/event-contract/test/lake.test.ts`) and `pytest` (`jobs/tests/test_contract.py`).
   - Python jobs load this contract via [contract.py](../../jobs/src/mel_jobs/contract.py) rather than duplicating column definitions.

2. **Bronze → Silver with AWS Glue 5.0 PySpark + Apache Iceberg ([glue_silver.py](../../jobs/src/mel_jobs/glue_silver.py)):**
   - Reads an explicit UTC lookback window (`[window_start, window_end]`, default 3 days) so late-arriving mobile events and backfills are idempotent.
   - **Quarantine + Circuit Breaker:** Malformed JSON, missing required fields, and invalid timestamps route to `quarantine_events` (Iceberg). If `quarantined / total > 0.1%`, `CircuitBreakerError` aborts before modifying Silver.
   - **Write–Audit–Publish (WAP):** Writes deduplicated (`MERGE INTO` on `event_id`, earliest `received_at` wins) and sorted (`app_id, event_name, user_pseudo_id`) ZSTD Parquet files (~128 MB target) into an Iceberg WAP branch (`audit_<run_id>`), runs SQL audit checks, and fast-forwards `main` only if every check passes.

3. **Iceberg Maintenance ([iceberg_maintenance.py](../../jobs/src/mel_jobs/iceberg_maintenance.py)):**
   - Runs sorted `rewrite_data_files` compaction, `expire_snapshots` (7 days, retain last 5), and `remove_orphan_files` (3 days).

4. **Gold Marts with dbt Core (`dbt-athena`) ([dbt/](../../dbt/)):**
   - Incremental Iceberg `merge` models (`gold_daily_active_users`, `gold_event_counts`, `gold_user_retention`) with a configurable `lookback_days` window, schema tests (`unique_combination_of_columns`, `not_null`, `accepted_values`), and singular business invariant tests.

5. **Orchestration & Infrastructure ([pipeline-stack.ts](../../infra/lib/stacks/pipeline-stack.ts), [dags/](../../dags/)):**
   - `DataStack` adds a KMS-encrypted `CuratedBucket` and `CuratedDatabase` (`mel_<stage>_curated`).
   - `PipelineStack` provisions least-privilege Glue 5.0 jobs, a KMS-encrypted Glue `SecurityConfiguration`, Step Functions + EventBridge daily schedule (with CloudWatch Logs and X-Ray), and read grants for `analyst-api`.
   - `dags/` provides production Amazon MWAA / Apache Airflow DAGs (`mel_lakehouse_silver_gold` and `mel_iceberg_maintenance`) using `ShortCircuitOperator` over `S3Hook.list_prefixes` to avoid expensive wildcard listings.

6. **Lightweight DuckDB Batch CLI ([lake.py](../../jobs/src/mel_jobs/lake.py), [reconcile.py](../../jobs/src/mel_jobs/reconcile.py)):**
   - Hardened with blank-string & timestamp validation, atomic staged writes, ZSTD Parquet compression, deterministic duplicate tie-breaking, `MAP(VARCHAR, VARCHAR)` output for `properties`, and Python `find_loss` reconciliation.

## Consequences

- `jobs/tests/` verifies DuckDB batch quality, SQL/DDL builders, WAP audits, circuit breakers, maintenance SQL, reconciliation, and contract synchronization without needing a live AWS account or JVM.
- End-to-end execution of PySpark on AWS Glue 5.0, Iceberg `fast_forward`, `dbt-athena`, Step Functions, and MWAA Airflow DAGs remains unverified against live AWS services until a deployment is authorized.
