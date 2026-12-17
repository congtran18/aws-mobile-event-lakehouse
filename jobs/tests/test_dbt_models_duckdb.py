"""DuckDB execution tests for the dbt SQL models in dbt/models/ and dbt/tests/."""

from __future__ import annotations

import re
from datetime import date
from pathlib import Path

import duckdb

REPO_ROOT = Path(__file__).resolve().parents[2]
DBT_ROOT = REPO_ROOT / "dbt"


def _render_full_refresh(path: Path, replacements: dict[str, str]) -> str:
    """Strip dbt config/incremental blocks from a model file so DuckDB can run the full SQL."""
    sql = path.read_text(encoding="utf-8")
    sql = re.sub(r"\{\{\s*config\([\s\S]*?\)\s*\}\}", "", sql)
    no_tag = r"(?:(?!\{%).)*"
    if_inc = r"\{%\s*if is_incremental\(\)\s*%\}"
    endif = r"\{%\s*endif\s*%\}"
    sql = re.sub(
        rf"{if_inc}{no_tag}\{{%\s*else\s*%\}}({no_tag}){endif}",
        r"\1",
        sql,
        flags=re.DOTALL,
    )
    sql = re.sub(
        rf"{if_inc}{no_tag}{endif}",
        "",
        sql,
        flags=re.DOTALL,
    )
    for target, table_name in replacements.items():
        sql = re.sub(rf"\{{\{{\s*{re.escape(target)}\s*\}}\}}", table_name, sql)
    return sql.strip()


def _seed_silver(con: duckdb.DuckDBPyConnection) -> None:
    con.execute(
        """
        CREATE TABLE silver_events (
            event_id VARCHAR,
            app_id VARCHAR,
            event_name VARCHAR,
            user_pseudo_id VARCHAR,
            session_id VARCHAR,
            platform VARCHAR,
            app_version VARCHAR,
            properties MAP(VARCHAR, VARCHAR),
            occurred_at_ts TIMESTAMPTZ,
            received_at_ts TIMESTAMPTZ,
            dt DATE,
            ingest_version VARCHAR,
            ingest_run_id VARCHAR
        );
        INSERT INTO silver_events VALUES
            ('e1', 'ios_shop', 'app_open', 'u1', 's1', 'ios', '1.0.0', MAP([], []),
             TIMESTAMPTZ '2026-12-01 10:00:00+00',
             TIMESTAMPTZ '2026-12-01 10:00:01+00', DATE '2026-12-01', '1.0.0', 'r1'),
            ('e2', 'ios_shop', 'purchase', 'u1', 's1', 'ios', '1.0.0',
             MAP(['revenue_usd'], ['9.99']),
             TIMESTAMPTZ '2026-12-01 10:05:00+00',
             TIMESTAMPTZ '2026-12-01 10:05:01+00', DATE '2026-12-01', '1.0.0', 'r1'),
            ('e3', 'ios_shop', 'ad_impression', 'u2', 's2', 'ios', '1.0.0',
             MAP(['revenue_usd'], ['0.25']),
             TIMESTAMPTZ '2026-12-01 12:00:00+00',
             TIMESTAMPTZ '2026-12-01 12:00:01+00', DATE '2026-12-01', '1.0.0', 'r1'),
            -- Malformed/negative revenue_usd is safely clamped to 0.0.
            ('e6', 'ios_shop', 'ad_impression', 'u2', 's2', 'ios', '1.0.0',
             MAP(['revenue_usd'], ['-5.00']),
             TIMESTAMPTZ '2026-12-01 12:01:00+00',
             TIMESTAMPTZ '2026-12-01 12:01:01+00', DATE '2026-12-01', '1.0.0', 'r1'),
            -- Same event_id retried on day 2 should still count once in distinct metrics.
            ('e1', 'ios_shop', 'app_open', 'u1', 's1', 'ios', '1.0.0', MAP([], []),
             TIMESTAMPTZ '2026-12-01 10:00:00+00',
             TIMESTAMPTZ '2026-12-01 10:00:01+00', DATE '2026-12-01', '1.0.0', 'r1'),
            -- u1 returns on day+1 (2026-12-02) and day+7 (2026-12-08); u2 does not.
            ('e4', 'ios_shop', 'app_open', 'u1', 's3', 'ios', '1.0.0', MAP([], []),
             TIMESTAMPTZ '2026-12-02 09:00:00+00',
             TIMESTAMPTZ '2026-12-02 09:00:01+00', DATE '2026-12-02', '1.0.0', 'r2'),
            ('e5', 'ios_shop', 'app_error', 'u1', 's4', 'ios', '1.1.0', MAP([], []),
             TIMESTAMPTZ '2026-12-08 09:00:00+00',
             TIMESTAMPTZ '2026-12-08 09:00:01+00', DATE '2026-12-08', '1.0.0', 'r3');
        """
    )


def test_dbt_staging_and_gold_marts_execute_cleanly_in_duckdb() -> None:
    con = duckdb.connect()
    try:
        _seed_silver(con)

        stg_sql = _render_full_refresh(
            DBT_ROOT / "models" / "staging" / "stg_silver_events.sql",
            {"source('curated', 'silver_events')": "silver_events"},
        )
        con.execute(f"CREATE VIEW stg_silver_events AS {stg_sql}")

        first_seen_sql = _render_full_refresh(
            DBT_ROOT / "models" / "intermediate" / "int_user_first_seen.sql",
            {"ref('stg_silver_events')": "stg_silver_events"},
        )
        con.execute(f"CREATE TABLE int_user_first_seen AS {first_seen_sql}")

        dau_sql = _render_full_refresh(
            DBT_ROOT / "models" / "marts" / "gold_daily_active_users.sql",
            {"ref('stg_silver_events')": "stg_silver_events"},
        )
        con.execute(f"CREATE TABLE gold_daily_active_users AS {dau_sql}")

        counts_sql = _render_full_refresh(
            DBT_ROOT / "models" / "marts" / "gold_event_counts.sql",
            {"ref('stg_silver_events')": "stg_silver_events"},
        )
        con.execute(f"CREATE TABLE gold_event_counts AS {counts_sql}")

        retention_sql = _render_full_refresh(
            DBT_ROOT / "models" / "marts" / "gold_user_retention.sql",
            {
                "ref('int_user_first_seen')": "int_user_first_seen",
                "ref('stg_silver_events')": "stg_silver_events",
            },
        )
        con.execute(f"CREATE TABLE gold_user_retention AS {retention_sql}")

        dau_rows = con.execute(
            "SELECT day, active_users, total_events FROM gold_daily_active_users ORDER BY day"
        ).fetchall()
        assert dau_rows == [
            (date(2026, 12, 1), 2, 4),
            (date(2026, 12, 2), 1, 1),
            (date(2026, 12, 8), 1, 1),
        ]

        event_rows = con.execute(
            "SELECT event_name, SUM(event_count) AS c "
            "FROM gold_event_counts GROUP BY event_name ORDER BY c DESC, event_name ASC"
        ).fetchall()
        assert event_rows == [
            ("ad_impression", 2),
            ("app_open", 2),
            ("app_error", 1),
            ("purchase", 1),
        ]

        monetization_sql = _render_full_refresh(
            DBT_ROOT / "models" / "marts" / "gold_daily_monetization.sql",
            {"ref('stg_silver_events')": "stg_silver_events"},
        )
        con.execute(f"CREATE TABLE gold_daily_monetization AS {monetization_sql}")
        mon_rows = con.execute(
            "SELECT day, ad_impressions, ad_revenue_usd, iap_transactions, "
            "iap_revenue_usd, paying_users, total_revenue_usd "
            "FROM gold_daily_monetization WHERE day = DATE '2026-12-01'"
        ).fetchall()
        assert mon_rows == [(date(2026, 12, 1), 2, 0.25, 1, 9.99, 1, 10.24)]

        version_sql = _render_full_refresh(
            DBT_ROOT / "models" / "marts" / "gold_version_health.sql",
            {"ref('stg_silver_events')": "stg_silver_events"},
        )
        con.execute(f"CREATE TABLE gold_version_health AS {version_sql}")
        ver_rows = con.execute(
            "SELECT day, app_version, active_users, sessions, total_events, error_events "
            "FROM gold_version_health ORDER BY day"
        ).fetchall()
        assert ver_rows == [
            (date(2026, 12, 1), "1.0.0", 2, 2, 4, 0),
            (date(2026, 12, 2), "1.0.0", 1, 1, 1, 0),
            (date(2026, 12, 8), "1.1.0", 1, 1, 1, 1),
        ]

        mon_invariant_sql = _render_full_refresh(
            DBT_ROOT / "tests" / "assert_gold_monetization_non_negative.sql",
            {"ref('gold_daily_monetization')": "gold_daily_monetization"},
        )
        assert con.execute(mon_invariant_sql).fetchall() == []

        retention_rows = con.execute(
            "SELECT cohort_day, day_number, cohort_users, retained_users, retention_rate "
            "FROM gold_user_retention ORDER BY cohort_day, day_number"
        ).fetchall()
        assert retention_rows == [
            (date(2026, 12, 1), 0, 2, 2, 1.0),
            (date(2026, 12, 1), 1, 2, 1, 0.5),
            (date(2026, 12, 1), 7, 2, 1, 0.5),
        ]

        invariant_sql = _render_full_refresh(
            DBT_ROOT / "tests" / "assert_gold_dau_not_above_distinct_events.sql",
            {"ref('gold_daily_active_users')": "gold_daily_active_users"},
        )
        assert con.execute(invariant_sql).fetchall() == []
    finally:
        con.close()


def test_int_user_first_seen_incremental_moves_user_to_earlier_cohort_on_backfill() -> None:
    con = duckdb.connect()
    try:
        con.execute(
            """
            CREATE TABLE int_user_first_seen (
                app_id VARCHAR,
                user_pseudo_id VARCHAR,
                cohort_day DATE
            );
            INSERT INTO int_user_first_seen VALUES ('ios_shop', 'u1', DATE '2026-12-05');

            CREATE TABLE stg_silver_events (
                app_id VARCHAR,
                user_pseudo_id VARCHAR,
                received_day_utc DATE,
                received_at_ts TIMESTAMPTZ
            );
            INSERT INTO stg_silver_events VALUES
                -- Earlier event discovered in a backfill moves u1 from Dec 5 -> Dec 1.
                ('ios_shop', 'u1', DATE '2026-12-01', TIMESTAMPTZ '2026-12-01 08:00:00+00'),
                -- Later event for u1 does not move cohort forward.
                ('ios_shop', 'u1', DATE '2026-12-06', TIMESTAMPTZ '2026-12-06 08:00:00+00'),
                -- New user u2 is inserted.
                ('ios_shop', 'u2', DATE '2026-12-06', TIMESTAMPTZ '2026-12-06 09:00:00+00');
            """
        )

        # Mirrors incremental selection in dbt/models/intermediate/int_user_first_seen.sql.
        updates = con.execute(
            """
            WITH batch AS (
                SELECT app_id, user_pseudo_id, MIN(received_day_utc) AS cohort_day
                FROM stg_silver_events
                GROUP BY app_id, user_pseudo_id
            )
            SELECT b.app_id, b.user_pseudo_id, b.cohort_day
            FROM batch AS b
            LEFT JOIN int_user_first_seen AS t
                ON t.app_id = b.app_id
                AND t.user_pseudo_id = b.user_pseudo_id
            WHERE t.cohort_day IS NULL OR b.cohort_day < t.cohort_day
            ORDER BY b.user_pseudo_id
            """
        ).fetchall()

        assert updates == [
            ("ios_shop", "u1", date(2026, 12, 1)),
            ("ios_shop", "u2", date(2026, 12, 6)),
        ]
    finally:
        con.close()
