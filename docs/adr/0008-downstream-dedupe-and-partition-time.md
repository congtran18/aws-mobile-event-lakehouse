# ADR 0008: Deduplicate at query time and partition by receive time

- **Status:** Accepted. The user delegated the final call to the architecture reviewer (2026-12-09). Already applied in code.
- **Date:** 2026-12-09

## Context

Two problems sit in the lake design:

1. **Duplicates.** Firehose has at-least-once delivery semantics. A client that retries after a 503 may resend the same `event_id`. The lake does not remove duplicates on write.
2. **Partitioning by receive time.** `dt` comes from Firehose's `!{timestamp:yyyy-MM-dd}`, which is the write time, not the event's `occurred_at`. Events that happen near midnight, or arrive late because of network delays, land in a different day.

## Decision

1. **Deduplicate at query time.** `event_counts` uses `COUNT(DISTINCT event_id)` instead of `COUNT(*)`. See [queries.ts](../../services/analyst-api/src/queries.ts) and [queries.test.ts](../../services/analyst-api/test/queries.test.ts). This rule is part of the metric catalog: any new metric that counts events must use `DISTINCT event_id`.
2. **Keep `dt` as the UTC day of receipt.** Firehose's `!{timestamp:...}` namespace uses UTC and takes the timestamp of the oldest record in the object (checked against AWS documentation, 2026-12-09). Switching to `occurred_at` would require a JQ step in the write pipeline to parse the timestamp, and late events would still need a partition to land in.
3. **The metric description states this explicitly.** The `daily_active_users` description says: "dt is the day the event reached the lake, not occurred_at."

## Deduplication options

| Option | Pros | Cons | Next Action |
|---|---|---|---|
| A. `COUNT(DISTINCT event_id)` in the query (chosen) | One line of SQL, no new components | Slower than `COUNT(*)`. Must be applied to every metric that counts events. Not yet measured on real Athena. | Measure once real data is available |
| B. Periodic Athena CTAS job, `ROW_NUMBER()` by `event_id` | Clean table for every query | Adds a job, a table, cost, and latency | Consider when data volume is large |
| C. Deduplicate at ingest (DynamoDB conditional write) | Blocks duplicates from the client | Adds latency and cost per request. Cannot stop duplicates caused by Firehose. | Not chosen |

## Partitioning options

| Option | Pros | Cons | Next Action |
|---|---|---|---|
| Keep `dt` by receive time (chosen) | No timestamp parsing needed, late events have a clear place to land | Daily metrics drift from when users actually act | Already documented in the metric description |
| `dt` by the UTC day of `occurred_at` | Metrics match when users act | JQ has to parse `occurred_at`. Malformed events need their own handling path. Late events still land in old partitions. | Switch when a metric by action time is requested |

## Consequences

- Duplicates stay in the lake. They are removed only at read time, so every new query must account for this.
- A batch retry resends the whole batch on a 503, so one retry can create more duplicate events than a single-event retry. See [ADR 0009](0009-batch-endpoint-and-record-packing.md).
- Daily numbers mean "the day the event reached the lake." During a backfill or a long ingest outage, those counts pile up on the arrival day, not the day the events happened.
- If a CTAS job (option B) is added later, the query-time dedupe decision may be replaced. Update this ADR at that point.
