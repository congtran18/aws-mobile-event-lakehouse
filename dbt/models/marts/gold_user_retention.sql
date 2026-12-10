{{
  config(
    unique_key=['app_id', 'cohort_day', 'day_number'],
    partitioned_by=['month(cohort_day)']
  )
}}

WITH first_seen AS (
    -- Maintained incrementally in int_user_first_seen, so this does not rescan all of Silver.
    -- An incremental run only changes cohorts that can match activity in its window, so it reads
    -- cohorts from the floor onward. A backfill that moves a user into an older cohort needs
    -- --full-refresh of this model, because those older cohort rows are not recomputed.
    SELECT
        app_id,
        user_pseudo_id,
        cohort_day
    FROM {{ ref('int_user_first_seen') }}
    {% if is_incremental() %}
    WHERE cohort_day >= {{ incremental_cohort_floor() }}
    {% endif %}
),

activity AS (
    SELECT DISTINCT
        app_id,
        user_pseudo_id,
        received_day_utc
    FROM {{ ref('stg_silver_events') }}
    {% if is_incremental() %}
    WHERE {{ incremental_received_window() }}
    {% endif %}
),

cohort_sizes AS (
    SELECT
        app_id,
        cohort_day,
        COUNT(DISTINCT user_pseudo_id) AS cohort_users
    FROM first_seen
    GROUP BY app_id, cohort_day
)

SELECT
    f.app_id,
    f.cohort_day,
    date_diff('day', f.cohort_day, a.received_day_utc) AS day_number,
    c.cohort_users,
    COUNT(DISTINCT a.user_pseudo_id) AS retained_users,
    CAST(COUNT(DISTINCT a.user_pseudo_id) AS DOUBLE) / NULLIF(c.cohort_users, 0) AS retention_rate
FROM first_seen AS f
INNER JOIN activity AS a
    ON f.app_id = a.app_id
    AND f.user_pseudo_id = a.user_pseudo_id
    AND date_diff('day', f.cohort_day, a.received_day_utc) IN (0, 1, 7, 14, 30)
INNER JOIN cohort_sizes AS c
    ON f.app_id = c.app_id
    AND f.cohort_day = c.cohort_day
GROUP BY f.app_id, f.cohort_day, date_diff('day', f.cohort_day, a.received_day_utc), c.cohort_users
