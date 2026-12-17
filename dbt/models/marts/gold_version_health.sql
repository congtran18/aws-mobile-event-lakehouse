{{
  config(
    unique_key=['app_id', 'day', 'platform', 'app_version'],
    partitioned_by=['month(day)']
  )
}}

-- Daily app release health per platform and version. Tracks distinct active users,
-- distinct sessions, total deduplicated events, and error/crash volume to catch
-- regressions immediately after an app store rollout.

SELECT
    app_id,
    received_day_utc AS day,
    platform,
    app_version,
    COUNT(DISTINCT user_pseudo_id) AS active_users,
    COUNT(DISTINCT NULLIF(TRIM(session_id), '')) AS sessions,
    COUNT(DISTINCT event_id) AS total_events,
    COUNT(DISTINCT CASE WHEN event_name IN ('app_error', 'app_crash') THEN event_id END) AS error_events
FROM {{ ref('stg_silver_events') }}
{% if is_incremental() %}
WHERE {{ incremental_received_window() }}
{% endif %}
GROUP BY app_id, received_day_utc, platform, app_version
