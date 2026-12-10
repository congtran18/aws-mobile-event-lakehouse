# ADR 0006: Fixed metric catalog, clients do not send SQL

- **Status:** Accepted (default, not yet confirmed by the user)
- **Date:** 2026-12-09

## Context

analyst-api is exposed internally so people can query event data. If it accepted SQL from clients, a single request could scan the entire lake, read sensitive columns, or run up the Athena bill.

## Decision

- Each metric is an entry in `METRICS` in [queries.ts](../../services/analyst-api/src/queries.ts), with an `id`, `description`, `maxRows`, and a `sql` function.
- Clients only send `metricId`, `app_id`, and a date range. Values are bound through Athena's `ExecutionParameters`. Athena replaces each `?` with a SQL expression, so every string must be wrapped in single quotes, with any `'` inside doubled (`toAthenaParameter` in [athena.ts](../../services/analyst-api/src/athena.ts)). Before the 2026-12-10 patch, this step was missing, so every real query failed.
- Count columns (`numeric` in `METRICS`) are converted to numbers in the response. Clients do not have to parse strings. Only strings made entirely of digits become numbers. Empty or invalid cells become `null` (`toCount` in [app.ts](../../services/analyst-api/src/app.ts)), because `Number('')` and `Number(' ')` both return 0, which would falsely report that there are no users.
- Every `?` in the SQL must be compared against a string, because each bound value is sent as a single-quoted literal. A numeric placeholder would not match the type. This note lives in `MetricDefinition` in [queries.ts](../../services/analyst-api/src/queries.ts).
- Each Athena API call has its own deadline (`callTimeoutMs`, default 5 s), enforced through an `AbortSignal`. The query's overall timeout is only checked between polls, so without a per-call deadline a hung call could blow well past the budget. When a status poll errors or is aborted, the runner still calls `StopQueryExecution` before returning the error, because the query may still be running.
- Every metric route requires a bearer token ([ADR 0011](0011-analyst-api-bearer-token.md)).
- Every query filters on `app_id` and `dt` so Athena reads only the prefixes it needs.
- The date range is capped at 365 days, checked in [app.ts](../../services/analyst-api/src/app.ts).

## Options considered

| Option | Pros | Cons | Next Action |
|---|---|---|---|
| Clients send SQL | Most flexible | Risk of full-lake scans, SQL injection, exposed columns | Never |
| Query builder from JSON | Controlled flexibility | The builder itself must be written and tested. Easy to grow into half-baked SQL. | Not chosen at this stage |
| Fixed catalog (chosen) | Every SQL is reviewed in a PR. Cost is known in advance. | Adding a metric means changing code and deploying | Keep |

## Consequences

- Adding a new metric is a reviewed change. This is intentional.
- Natural-language querying (text-to-SQL with Bedrock) is not built yet. If it is built, it must go through the same catalog or through its own validation layer.
- Event count metrics use `COUNT(DISTINCT event_id)` to deduplicate at read time. This rule and the rest of the duplication risk are covered in [ADR 0008](0008-downstream-dedupe-and-partition-time.md).
