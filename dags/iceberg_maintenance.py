"""Production Amazon MWAA / Apache Airflow DAG for Iceberg table maintenance.

Runs compaction (`rewrite_data_files`), snapshot expiration, and orphan cleanup
separately from the main ingestion DAG so maintenance never delays SLAs.
"""

from __future__ import annotations

import os
from datetime import datetime, timedelta

from airflow import DAG
from airflow.providers.amazon.aws.operators.glue import GlueJobOperator

STAGE = os.environ.get("MEL_STAGE", "prod")
CURATED_BUCKET = os.environ.get("MEL_CURATED_BUCKET", f"mel-{STAGE}-curated")
CURATED_DATABASE = os.environ.get("MEL_CURATED_DATABASE", f"mel_{STAGE}_curated")
GLUE_MAINT_JOB = os.environ.get("MEL_GLUE_MAINT_JOB", f"mel-{STAGE}-iceberg-maintenance")
AWS_REGION = os.environ.get("AWS_REGION", "ap-southeast-1")

with DAG(
    dag_id="mel_iceberg_maintenance",
    description="Compact Silver Iceberg files, expire old snapshots, and remove orphans",
    schedule="0 3 * * *",
    start_date=datetime(2026, 1, 1),
    catchup=False,
    max_active_runs=1,
    default_args={
        "owner": "data-engineering",
        "retries": 1,
        "retry_delay": timedelta(minutes=10),
    },
    tags=["lakehouse", "iceberg", "maintenance", STAGE],
) as dag:
    compact_silver = GlueJobOperator(
        task_id="compact_and_expire_silver_events",
        job_name=GLUE_MAINT_JOB,
        region_name=AWS_REGION,
        wait_for_completion=True,
        script_args={
            "--database": CURATED_DATABASE,
            "--table": "silver_events",
            "--warehouse": f"s3://{CURATED_BUCKET}/iceberg",
        },
    )

    # Quarantine needs its own sort order (no event_name or user_pseudo_id columns) and its own
    # retention DELETE. S3 lifecycle rules must not expire iceberg/ objects.
    compact_quarantine = GlueJobOperator(
        task_id="compact_and_expire_quarantine_events",
        job_name=GLUE_MAINT_JOB,
        region_name=AWS_REGION,
        wait_for_completion=True,
        script_args={
            "--database": CURATED_DATABASE,
            "--table": "quarantine_events",
            "--warehouse": f"s3://{CURATED_BUCKET}/iceberg",
            "--sort-order": "app_id ASC NULLS LAST",
            "--quarantine-retention-days": "90",
        },
    )

    # Both tasks share GLUE_MAINT_JOB (maxConcurrentRuns=1 in PipelineStack), so serialize them.
    compact_silver >> compact_quarantine
