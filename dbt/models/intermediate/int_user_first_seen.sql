{{
  config(
    materialized='incremental',
    incremental_strategy='merge',
    unique_key=['app_id', 'user_pseudo_id'],
    table_type='iceberg',
    format='parquet',
    write_compression='zstd'
  )
}}

-- One row per user: the UTC receive day of the earliest event seen so far.
--
-- Each run takes the earliest day in its window and merges it into the existing row, keeping the
-- smaller cohort_day. A backfill that carries an older event therefore moves the user to the
-- earlier cohort. An append model with NOT EXISTS would skip that user and keep the wrong day.
--
-- Cost: the LEFT JOIN reads this table in full on each run. That is one row per user, far less
-- than rescanning Silver, but it grows with the total user count.

WITH batch AS (
    SELECT
        s.app_id,
        s.user_pseudo_id,
        MIN(s.received_day_utc) AS cohort_day
    FROM {{ ref('stg_silver_events') }} AS s
    {% if is_incremental() %}
    WHERE {{ incremental_received_window('s.received_at_ts') }}
    {% endif %}
    GROUP BY s.app_id, s.user_pseudo_id
)

{% if is_incremental() %}
-- Only new users and users whose cohort moved earlier are returned. Unchanged rows are left out,
-- so MERGE does not rewrite them. In a normal run the batch holds no earlier day, so this is
-- nearly insert-only. The share of updates has not been measured.
SELECT
    b.app_id,
    b.user_pseudo_id,
    b.cohort_day
FROM batch AS b
LEFT JOIN {{ this }} AS t
    ON t.app_id = b.app_id
    AND t.user_pseudo_id = b.user_pseudo_id
WHERE t.cohort_day IS NULL OR b.cohort_day < t.cohort_day
{% else %}
SELECT app_id, user_pseudo_id, cohort_day
FROM batch
{% endif %}
