"""Production Amazon MWAA / Apache Airflow DAG for Bronze -> Silver -> Gold lakehouse.

Designed for deterministic backfills (`data_interval_end` minus lookback),
single active run concurrency (`max_active_runs=1`), and automated failure alerts.
"""

from __future__ import annotations

import logging
import os
from datetime import datetime, timedelta
from typing import Any

from airflow import DAG
from airflow.models.param import Param
from airflow.operators.bash import BashOperator
from airflow.operators.python import PythonOperator, ShortCircuitOperator
from airflow.providers.amazon.aws.hooks.s3 import S3Hook
from airflow.providers.amazon.aws.operators.glue import GlueJobOperator

log = logging.getLogger(__name__)

STAGE = os.environ.get("MEL_STAGE", "prod")
BRONZE_BUCKET = os.environ.get("MEL_LAKE_BUCKET", f"mel-{STAGE}-lake")
CURATED_BUCKET = os.environ.get("MEL_CURATED_BUCKET", f"mel-{STAGE}-curated")
RESULTS_BUCKET = os.environ.get("MEL_RESULTS_BUCKET", f"mel-{STAGE}-results")
CURATED_DATABASE = os.environ.get("MEL_CURATED_DATABASE", f"mel_{STAGE}_curated")
ATHENA_WORKGROUP = os.environ.get("MEL_ATHENA_WORKGROUP", f"mel-{STAGE}-analytics")
GLUE_SILVER_JOB = os.environ.get("MEL_GLUE_SILVER_JOB", f"mel-{STAGE}-silver-etl")
AWS_REGION = os.environ.get("AWS_REGION", "ap-southeast-1")
LOOKBACK_DAYS = 3


def notify_failure(context: dict[str, Any]) -> None:
    """Emit a structured failure log (never secrets/payloads) for CloudWatch/SNS alerting."""
    ti = context.get("task_instance")
    dag_run = context.get("dag_run")
    log.error(
        "lakehouse_dag_failed dag=%s run_id=%s task=%s execution_date=%s",
        getattr(dag_run, "dag_id", "unknown"),
        getattr(dag_run, "run_id", "unknown"),
        getattr(ti, "task_id", "unknown"),
        context.get("ds"),
    )


def compute_window(**context: Any) -> dict[str, str]:
    """Compute an idempotent [window_start, window_end] covering late arrivals."""
    lookback = int(context["params"].get("lookback_days", LOOKBACK_DAYS))
    end_date = context["data_interval_end"].date()
    start_date = end_date - timedelta(days=lookback)
    run_id = context["run_id"].replace(":", "_").replace("+", "_").replace(".", "_")
    return {
        "window_start": start_date.isoformat(),
        "window_end": end_date.isoformat(),
        "run_id": run_id[:120],
    }


def bronze_has_data_in_window(**context: Any) -> bool:
    """Check app_id prefixes with S3 Delimiter='/' to avoid scanning millions of Bronze keys."""
    window = context["ti"].xcom_pull(task_ids="resolve_window")
    start = datetime.fromisoformat(window["window_start"]).date()
    end = datetime.fromisoformat(window["window_end"]).date()
    dates = [(start + timedelta(days=i)).isoformat() for i in range((end - start).days + 1)]

    hook = S3Hook()
    app_prefixes = hook.list_prefixes(bucket_name=BRONZE_BUCKET, prefix="events/", delimiter="/")
    for app_prefix in app_prefixes or []:
        for dt in dates:
            if hook.list_keys(
                bucket_name=BRONZE_BUCKET,
                prefix=f"{app_prefix}dt={dt}/",
                max_items=1,
            ):
                return True
    log.info("no bronze objects found in window %s..%s; skipping run", start, end)
    return False


default_args: dict[str, Any] = {
    "owner": "data-engineering",
    "depends_on_past": False,
    "retries": 2,
    "retry_delay": timedelta(minutes=5),
    "retry_exponential_backoff": True,
    "max_retry_delay": timedelta(minutes=30),
    "on_failure_callback": notify_failure,
}

with DAG(
    dag_id="mel_lakehouse_silver_gold",
    description="Bronze JSONL.GZ -> Silver Iceberg (quarantine + MERGE) -> Gold dbt -> Quality",
    default_args=default_args,
    schedule="0 1 * * *",
    start_date=datetime(2026, 1, 1),
    catchup=False,
    max_active_runs=1,
    sla_miss_callback=notify_failure,
    tags=["lakehouse", "iceberg", "dbt", STAGE],
    params={
        "lookback_days": Param(LOOKBACK_DAYS, type="integer", minimum=0, maximum=30),
    },
) as dag:
    resolve_window = PythonOperator(
        task_id="resolve_window",
        python_callable=compute_window,
    )

    # ignore_downstream_trigger_rules=False: when Bronze is empty, only silver_etl and dbt_gold
    # are skipped. dbt_freshness (trigger_rule all_done) still runs and reports the stale Silver
    # table. The default (True) would skip every downstream task, freshness included.
    check_bronze = ShortCircuitOperator(
        task_id="check_bronze_partition_ready",
        python_callable=bronze_has_data_in_window,
        ignore_downstream_trigger_rules=False,
    )

    silver_etl = GlueJobOperator(
        task_id="run_glue_silver_etl",
        job_name=GLUE_SILVER_JOB,
        region_name=AWS_REGION,
        wait_for_completion=True,
        script_args={
            "--database": CURATED_DATABASE,
            "--silver-table": "silver_events",
            "--quarantine-table": "quarantine_events",
            "--bronze-s3-uri": f"s3://{BRONZE_BUCKET}/events",
            "--curated-s3-uri": f"s3://{CURATED_BUCKET}/iceberg",
            "--window-start": "{{ ti.xcom_pull(task_ids='resolve_window')['window_start'] }}",
            "--window-end": "{{ ti.xcom_pull(task_ids='resolve_window')['window_end'] }}",
            "--run-id": "{{ ti.xcom_pull(task_ids='resolve_window')['run_id'] }}",
        },
        sla=timedelta(hours=2),
    )

    # dbt_packages must be vendored into the DAG bundle at build time. Running `dbt deps` here
    # would make every production run depend on the dbt Hub being reachable.
    # as_of_date comes from the window, so a backfill rebuilds the Gold window it names.
    # append_env=True keeps PATH, HOME, and the AWS credential and region variables. Without it,
    # env replaces the whole inherited environment.
    dbt_env = {
        "MEL_CURATED_DATABASE": CURATED_DATABASE,
        "MEL_CURATED_BUCKET": CURATED_BUCKET,
        "MEL_RESULTS_BUCKET": RESULTS_BUCKET,
        "MEL_ATHENA_WORKGROUP": ATHENA_WORKGROUP,
        "AWS_REGION": AWS_REGION,
    }

    dbt_gold = BashOperator(
        task_id="run_dbt_gold_marts",
        bash_command=(
            "cd /usr/local/airflow/dags/dbt && "
            f"dbt build --target {STAGE} --vars "
            '\'{"lookback_days": {{ params.lookback_days }}, '
            "\"as_of_date\": \"{{ ti.xcom_pull(task_ids='resolve_window')['window_end'] }}\"}'"
        ),
        env=dbt_env,
        append_env=True,
        sla=timedelta(hours=2),
    )

    # Freshness is observability, not a gate. It runs after Gold, so a quiet day (no events for
    # 24 h) fails this task and alerts without holding back the marts. Only silver_events is
    # checked. quarantine_events is usually empty, so it has no freshness to measure.
    dbt_freshness = BashOperator(
        task_id="dbt_source_freshness",
        trigger_rule="all_done",
        bash_command=(
            "cd /usr/local/airflow/dags/dbt && "
            f"dbt source freshness --target {STAGE} --select source:curated.silver_events"
        ),
        env=dbt_env,
        append_env=True,
        sla=timedelta(hours=2),
    )

    resolve_window >> check_bronze >> silver_etl >> dbt_gold >> dbt_freshness
