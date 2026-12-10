-- Business invariant: distinct active users can never exceed distinct events on the same day.
SELECT
    app_id,
    day,
    active_users,
    total_events
FROM {{ ref('gold_daily_active_users') }}
WHERE active_users > total_events
