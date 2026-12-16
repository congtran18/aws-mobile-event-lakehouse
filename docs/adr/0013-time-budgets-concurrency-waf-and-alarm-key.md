# ADR 0013: Time budgets, concurrency limits, WAF body counting, and the alarm KMS key

- **Status:** Accepted
- **Date:** 2026-12-10

## Context

Four operational risks exist on the ingest path and the analyst API if left unguarded:

1. **Alarms can fail silently.** An alarm SNS topic encrypted with the AWS-managed `alias/aws/sns` key cannot receive notifications from CloudWatch, so alarms change state without alerting anyone.
2. **Nested retries can exceed the Lambda timeout.** The SDK retries up to 3 times, the sink retries up to 3 times, and Lambda has only 15 s. Without an overall wall-clock budget, a slow Firehose call can hit the function timeout partway through.
3. **WAF body rules can block valid event batches.** `SizeRestrictions_BODY` and the three other body rules in the Common Rule Set (`CrossSiteScripting_BODY`, `GenericLFI_BODY`, `GenericRFI_BODY`) match common strings in JSON payloads such as `<`, `../`, and URLs.
4. **analyst-api needs a hard bound on concurrent Athena queries.** Athena has a DML quota shared across the account. CPU-based HPA alone does not reflect query concurrency, since the service mostly waits on Athena I/O.

## Decision

**The alarms get their own key.** `IngestAlarmKey` is a CMK with annual key rotation. The key policy lets only `cloudwatch.amazonaws.com` use `kms:Decrypt` and `kms:GenerateDataKey*`, conditioned on `aws:SourceAccount` being this account. The topic policy allows that same principal `sns:Publish`, also conditioned on `aws:SourceAccount`. Prod retains the key (`RETAIN`), while sandbox and dev delete it on destroy. Details in [ingest-stack.ts](../../infra/lib/stacks/ingest-stack.ts).

**Time budgets by layer:**

| Layer | Limit | Where |
|---|---|---|
| One `writeRecords` call | 10 s, shared across all chunks | `timeBudgetMs` in [sink.ts](../../services/ingest/src/sink.ts) |
| One `PutRecordBatch` call | The time remaining, enforced via `AbortSignal.timeout` | sink.ts |
| Pause between retry attempts | Cut to the time remaining. When the budget runs out, no retry. | sink.ts |
| One HTTP request to Firehose | `requestTimeout` 3 s, `connectionTimeout` 1 s, `maxAttempts` 3, `retryMode` adaptive | [index.ts](../../services/ingest/src/index.ts) |
| Lambda | 15 s, higher than the 10 s budget to leave room for initialization and the response | [ingest-stack.ts](../../infra/lib/stacks/ingest-stack.ts) |
| One Athena query | `ATHENA_TIMEOUT_MS` (30 s) for the whole query. Each API call has `callTimeoutMs` 5 s. | [athena.ts](../../services/analyst-api/src/athena.ts) |

The two retry layers are kept on purpose. The SDK retries network-level errors and throttling. The sink retries the records rejected in `FailedPutCount`, which are errors the SDK never sees. The budget caps the total time, even though the number of calls may be higher than with a single layer.

**WAF:** the four body rules in `AWSManagedRulesCommonRuleSet` (`SizeRestrictions_BODY`, `CrossSiteScripting_BODY`, `GenericLFI_BODY`, `GenericRFI_BODY`) are configured as `count`. Lambda is the real enforcement point, through the Zod schema and `MAX_BATCH_BODY_BYTES`. `AWSManagedRulesSQLiRuleSet` (`SQLi_BODY`) is attached separately in count mode ([ADR 0014](0014-client-sdk-reconciliation-and-waf-hardening.md)).

**Concurrency limit in analyst-api:** each pod has a `ConcurrencyLimit` ([limiter.ts](../../services/analyst-api/src/limiter.ts)), default 2 (`ATHENA_MAX_CONCURRENCY`, range 1 to 16). A request over the limit gets `503 {"error":"busy"}` and `retry-after: 1`, and is not queued. Invalid requests do not take a slot.

**S3 lifecycle:** `events/` moves to Intelligent-Tiering after 30 days, not to STANDARD_IA. See [ADR 0005](0005-json-lake-before-iceberg.md).

**Sandbox:** `systemNodeMin` goes from 1 to 2, so one failed or upgrading node does not take down Argo CD and all the system pods.

## Alternatives considered

| Item | Option | Pros | Cons | Next Action |
|---|---|---|---|---|
| Alarm key | `alias/aws/sns` (old) | No key to create | CloudWatch cannot deliver, alarms are invisible | Remove |
| Alarm key | Dedicated CMK (chosen) | Alarms work, explicit key policy | One more KMS key, which incurs a fee | Keep |
| Retry | Turn off SDK retry, sink retry only | Fewer layers | Loses retry for network and throttling errors | Not chosen |
| Retry | Keep both and set a budget (chosen) | Covers both kinds of error | Maximum call count is harder to predict | Keep, verify with budget tests |
| Concurrency | Queue requests | Clients get no error | Requests hold connections while the quota is full. The pod looks healthy while every caller waits. | Not chosen |
| Concurrency | Reject with 503 (chosen) | Fast response, clients retry on their own | Clients must handle 503 | Keep |
| WAF body | Block all four rules | Blocks attacks early | Blocks valid events | Not chosen |
| WAF body | Count the four Common Rule Set rules (chosen) | No valid events lost | Requests that match the patterns still reach Lambda | Read the count metrics after two weeks, then decide on blocking |
| S3 | STANDARD_IA | Lower storage price | 128 KB minimum billing per small object | Not chosen |
| S3 | Intelligent-Tiering (chosen) | No minimum object size | Per-object monitoring fee | Check against the price list, see risks below |

## Consequences and remaining risks

- **Align concurrency with the account's Athena DML quota.** Depending on account tier and region (`ap-southeast-1`), the Athena DML quota may be between 20 and 100. With `maxReplicas: 10` and `maxConcurrency: 2`, `analyst-api` can use up to 20 slots; check Service Quotas in the target account and adjust `maxConcurrency` or `maxReplicas` so ETL jobs and console queries retain headroom.
- **Count-only WAF means matched payloads still reach Lambda.** The risk is mitigated because nothing renders HTML and Lambda strictly validates the Zod schema. Review `CountedRequests` metrics after traffic onboarding before switching any rule to `block`.
- **SQLi rule in count mode.** Because Lambda validates the schema and never interpolates values into SQL, there is no SQL injection path from ingest into Athena; monitor the `AWSManagedRulesSQLiRuleSet` count metrics before enabling blocking.
- **SNS CMK alarm delivery.** Validate end-to-end alarm delivery with a test `set-alarm-state` call after confirming the SNS email subscription.
- **Intelligent-Tiering per-object monitoring fee.** Monitor daily object counts in `events/` against current S3 pricing, as small Firehose objects under 128 KB stay in the frequent-access tier without monitoring fees while larger objects incur per-object monitoring.
- **CPU-based HPA is a coarse signal for an I/O-bound service.** Track the rate of `503 busy` responses and introduce a custom Athena-concurrency metric if overload responses become frequent.
- **Time budget tests.** Unit tests validate the 10 s sink budget and 5 s Athena call timeout with deterministic fake clocks.
