{{
  config(
    unique_key=['app_id', 'day', 'event_name'],
    partitioned_by=['month(day)']
  )
}}

SELECT
    app_id,
    received_day_utc AS day,
    event_name,
    COUNT(DISTINCT event_id) AS event_count
FROM {{ ref('stg_silver_events') }}
{% if is_incremental() %}
WHERE {{ incremental_received_window() }}
{% endif %}
GROUP BY app_id, received_day_utc, event_name
