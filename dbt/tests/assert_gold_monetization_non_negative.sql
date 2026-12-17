-- Business invariant: monetization metrics must never carry negative revenue totals.
SELECT
    app_id,
    day,
    ad_revenue_usd,
    iap_revenue_usd,
    total_revenue_usd
FROM {{ ref('gold_daily_monetization') }}
WHERE ad_revenue_usd < 0
   OR iap_revenue_usd < 0
   OR total_revenue_usd < 0
