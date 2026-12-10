{#
  Incremental window: the `lookback_days` UTC days up to and including `as_of_date`.

  It filters on received_at_ts, the column Silver is partitioned by (days(received_at_ts)), so
  Iceberg can prune partitions. Filtering on the derived day column does not prune.

  `as_of_date` comes from the DAG (the window end). Using current_date would make a backfill
  rebuild the wrong days. Without the var, the macro falls back to today's date for local runs.
#}
{% macro incremental_received_window(column='received_at_ts') -%}
  {%- set as_of = var('as_of_date', modules.datetime.date.today().isoformat()) -%}
  {{ column }} >= CAST(date_add('day', -{{ var('lookback_days') }}, DATE '{{ as_of }}') AS TIMESTAMP)
  AND {{ column }} < CAST(date_add('day', 1, DATE '{{ as_of }}') AS TIMESTAMP)
{%- endmacro %}

{#
  Lowest cohort_day an incremental run can still change. A retention row is (cohort, day_number)
  with day_number in {0, 1, 7, 14, 30}, so its activity day is at most 30 days after the cohort.
  Activity inside the window starts at as_of - lookback_days, so the cohort floor is
  as_of - lookback_days - 30. Cohorts below it cannot match any activity in the window.
#}
{% macro incremental_cohort_floor(extra_days=30) -%}
  {%- set as_of = var('as_of_date', modules.datetime.date.today().isoformat()) -%}
  date_add('day', -({{ var('lookback_days') }} + {{ extra_days }}), DATE '{{ as_of }}')
{%- endmacro %}
