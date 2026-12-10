SELECT
    event_id,
    app_id,
    event_name,
    user_pseudo_id,
    session_id,
    platform,
    app_version,
    properties,
    occurred_at_ts,
    received_at_ts,
    CAST(date_trunc('day', occurred_at_ts AT TIME ZONE 'UTC') AS DATE) AS occurred_day_utc,
    dt AS received_day_utc,
    ingest_version,
    ingest_run_id
FROM {{ source('curated', 'silver_events') }}
