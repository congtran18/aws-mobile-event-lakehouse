# ADR 0016: Airflow as the only scheduler, and direct MERGE into Silver without a WAP branch

- **Status:** Accepted (2026-12-10). Code changed to match. AWS execution unverified (reference repo does not deploy).
- **Date:** 2026-12-10
- **Supersedes:** parts of [ADR 0015](0015-production-medallion-iceberg-dbt-airflow.md): the Step Functions and EventBridge schedule (Decision item 5) and the Write-Audit-Publish branch flow (Decision item 2).

## Context

ADR 0015 shipped two schedulers and one staging pattern:

1. Step Functions with an EventBridge rule ran Silver and maintenance every day at 01:00 UTC.
2. Airflow DAGs in `dags/` ran the same Glue jobs and dbt, with their own schedule and retries.

Both can start the same job. Keeping both means two places decide whether a run happens, how it retries, and what to alert on.

ADR 0015 also used an Iceberg WAP branch: write to `audit_<run_id>`, run SQL audit checks, then fast-forward `main`. That protects readers from a bad run. For a product analytics table it adds a branch per run, a `fast_forward` call, and extra failure modes to debug. Most of what the audits check (duplicate `event_id`, null required fields) is already enforced before the write: the quarantine step removes bad rows, and the `MERGE` deduplicates on `event_id`.

## Decision

1. **Airflow is the only scheduler.** `dags/lakehouse_silver_gold.py` owns the daily run, retries, and SLA. `PipelineStack` keeps the Glue jobs, the KMS key, and the Glue security configuration. It creates no state machine and no EventBridge rule. A test asserts both counts stay at zero.

2. **Silver is written by `MERGE INTO` directly.** No branch, no audit step, no `fast_forward`. The `glue_silver.py` table DDL no longer sets `write.wap.enabled`.

3. **Protection comes from three places, in order:**
   - The circuit breaker runs before any write. If quarantined rows exceed 0.1% of the window, the run stops with no Silver change.
   - `MERGE INTO` deduplicates on `event_id`, so a retry cannot double-count.
   - `dbt build` runs after the Silver write in the same DAG. Its tests on the Gold marts fail the DAG when data is wrong.

4. **Rollback uses Iceberg snapshots.** A bad run can be undone by rolling the table back to the snapshot before it. This is a manual step. A runbook for it does not exist yet.

5. **DuckDB stays local.** The DuckDB CLI in `jobs/` is for checks on a laptop. The `export` command overlaps with what Glue writes to Silver, and it is not on the production path. Removing it is still open, because the code is changing in parallel.

## Alternatives considered

| Option | Why not chosen |
|---|---|
| Step Functions only | AWS-specific and less common in job postings. Airflow is also portable. |
| Keep both schedulers | Two sources of truth for schedule and retries. |
| Keep WAP branches | Extra complexity for a product analytics table. Worth revisiting for a table where readers must never see a bad run, such as billing. |

## Consequences

- **Known risk:** between the MERGE and the dbt test, bad rows can be visible in Silver. Anyone reading Silver directly sees them until the DAG fails and someone rolls back. Gold marts are protected because they are built after the test gate.
- **Operational cost avoided:** no MWAA environment is needed to learn Airflow locally, and no Step Functions state machine has to be run in parallel with the DAGs.
- **Tests:** `jobs/tests/test_glue_silver.py` checks the MERGE statement has no branch reference and the DDL has no WAP property. `infra/test/pipeline.test.ts` checks the stack has no Step Functions or EventBridge resources.
- **Not verified:** the MERGE and the dbt gate on real Glue 5.0 and Athena, and the MWAA DAG run. These stay unverified until a deployment is authorized.
- **Config left over:** removed in the follow-up below, along with the retention setting that only the state machine used.

## Follow-up review fixes (2026-12-10)

- **Quarantine retention moved out of S3 lifecycle.** The 90-day expiration on `iceberg/quarantine_events/` is removed. S3 would delete files the table still references. The maintenance job now runs an Iceberg `DELETE` for rows older than 90 days, then `expire_snapshots` and `remove_orphan_files`. Quarantine uses its own sort order, because Silver's sort columns do not exist there.
- **Glue logging IAM.** `CreateLogStream` and `PutLogEvents` need the `:log-stream:*` ARN suffix. Metrics go through `cloudwatch:PutMetricData`, narrowed by the `Glue` namespace condition.
- **Silver read once.** The parsed DataFrame is persisted, so the count, quarantine, and MERGE actions do not re-read the gzipped Bronze files.
- **Airflow `BashOperator`.** `append_env=True` keeps `PATH`, `HOME`, and the AWS variables. Without it, `env` replaces the inherited environment. The DAG no longer runs `dbt deps`, so `dbt_packages` must be vendored at build time.
- **Backfills.** The Gold models filter on `received_at_ts` with `as_of_date` from the window end, not `current_date`. This lets Iceberg prune partitions, and a backfill rebuilds the window it names.
- **Retention cohorts.** `int_user_first_seen` is a merge model keyed on `(app_id, user_pseudo_id)`. Each run keeps the smaller `cohort_day`, so a backfill can move a user to an earlier cohort. The earlier append model used `NOT EXISTS`, which skipped those users. `gold_user_retention` reads only cohorts from `as_of_date - lookback_days - 30` in incremental runs. A backfill that moves users into older cohorts needs `dbt build --full-refresh` on the retention model.
- **Missing partitions.** Spark fails the whole read when any input glob matches nothing, which happens on quiet days and holidays. The Silver job lists `app_id` and `dt` partitions with `ListObjectsV2` and reads only the ones that hold objects. An empty window ends as `skipped_empty_window` without a Spark read.
- **Session timezone pinned to UTC.** `to_date` and `date_format` follow the Spark session zone. The Silver and maintenance jobs set it to UTC, so `dt`, `source_dt`, and the quarantine retention cutoff do not depend on the cluster.
- **Quarantine keeps its source.** A corrupt line has no parsed `app_id` or `received_at`. Those rows take `app_id` and `source_dt` from the object path, so an operator can trace them without opening S3.
- **Left open on purpose.** `analyst-api` still reads Bronze, reconciliation has no accepted-count input, and the lookback is fixed. These are README gaps 20 to 22.
- **MERGE upper bound rejected.** A review asked for `target.received_at_ts < window_end + 1 day`, to stop backfills from scanning later partitions. It would break the match. A backfill of an old window whose target row was written by a later run would no longer match that row, so the MERGE would insert the same `event_id` again. The scan cost is the trade-off, and it is covered by the open issue below.
- **dbt packages.** `dbt/packages.yml` takes the version range as a list. The string form `">=1.3.0,<2.0.0"` fails `dbt deps`, which this review found was still in the file.

### Open issue: MERGE and late retries

The Silver `MERGE` only matches target rows at or after `window_start`. A retry that arrives after the lookback window does not match its original row, so `MERGE` inserts it again. Silver can then hold two rows for one `event_id`.

Gold is not affected, because it counts `COUNT(DISTINCT event_id)`. Silver is. Two fixes are possible, and each has a cost:

| Option | Effect | Cost |
|---|---|---|
| Match on full history | Exact dedupe | The `MERGE` scans all of Silver each run |
| Keep the window, dedupe in a staging view | Silver is still not exact | A staging step, and duplicates are still stored |

This is recorded as gap 17 in the README and is not changed in this follow-up. The decision needs real retry-delay data.
