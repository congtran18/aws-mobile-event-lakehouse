{{
  config(
    unique_key=['app_id', 'day'],
    partitioned_by=['month(day)']
  )
}}

SELECT
    app_id,
    received_day_utc AS day,
    COUNT(DISTINCT user_pseudo_id) AS active_users,
    COUNT(DISTINCT event_id) AS total_events
FROM {{ ref('stg_silver_events') }}
{% if is_incremental() %}
WHERE {{ incremental_received_window() }}
{% endif %}
GROUP BY app_id, received_day_utc
