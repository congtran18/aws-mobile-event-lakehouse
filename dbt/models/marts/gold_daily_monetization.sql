{{
  config(
    unique_key=['app_id', 'day'],
    partitioned_by=['month(day)']
  )
}}

-- Daily Ad & IAP monetization mart per app. Revenue strings in `properties['revenue_usd']`
-- are safely parsed with TRY_CAST and clamped to non-negative values so malformed client
-- payloads cannot corrupt financial totals.

WITH events AS (
    SELECT
        app_id,
        received_day_utc AS day,
        event_id,
        event_name,
        user_pseudo_id,
        CASE
            WHEN TRY_CAST(properties['revenue_usd'] AS DOUBLE) >= 0
            THEN TRY_CAST(properties['revenue_usd'] AS DOUBLE)
            ELSE 0.0
        END AS revenue_usd
    FROM {{ ref('stg_silver_events') }}
    {% if is_incremental() %}
    WHERE {{ incremental_received_window() }}
    {% endif %}
),

deduped AS (
    SELECT
        app_id,
        day,
        event_id,
        MAX(event_name) AS event_name,
        MAX(user_pseudo_id) AS user_pseudo_id,
        MAX(revenue_usd) AS revenue_usd
    FROM events
    GROUP BY app_id, day, event_id
)

SELECT
    app_id,
    day,
    COUNT(CASE WHEN event_name = 'ad_impression' THEN 1 END) AS ad_impressions,
    COUNT(CASE WHEN event_name = 'ad_click' THEN 1 END) AS ad_clicks,
    COALESCE(SUM(CASE WHEN event_name = 'ad_impression' THEN revenue_usd ELSE 0.0 END), 0.0) AS ad_revenue_usd,
    COUNT(CASE WHEN event_name = 'purchase' THEN 1 END) AS iap_transactions,
    COALESCE(SUM(CASE WHEN event_name = 'purchase' THEN revenue_usd ELSE 0.0 END), 0.0) AS iap_revenue_usd,
    COUNT(DISTINCT CASE WHEN event_name = 'purchase' AND revenue_usd > 0 THEN user_pseudo_id END) AS paying_users,
    COALESCE(
        SUM(CASE WHEN event_name IN ('ad_impression', 'purchase') THEN revenue_usd ELSE 0.0 END),
        0.0
    ) AS total_revenue_usd
FROM deduped
GROUP BY app_id, day
