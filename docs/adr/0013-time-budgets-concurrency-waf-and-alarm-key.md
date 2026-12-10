# ADR 0013: Time budgets, concurrency limits, WAF body counting, and the alarm KMS key

- **Status:** Accepted (proposed by the author of this code, not yet confirmed by the user)
- **Date:** 2026-12-10

## Context

An external review in the second round raised four risks in the ingest path and the analyst API:

1. **Alarms never reach anyone.** The alarm SNS topic uses the `alias/aws/sns` key. CloudWatch cannot deliver notifications to a topic encrypted with this AWS-managed key, so alarms change state but nothing gets sent. The review rated this the highest severity.
2. **Nested retries can exceed the Lambda timeout.** The SDK retries up to 3 times, the sink retries up to 3 times, and Lambda has only 15 s. Without an overall limit, a slow Firehose can stop the function partway through.
3. **WAF body rules block valid events.** `SizeRestrictions_BODY` was switched to count in the previous round. The three other body rules in the Common Rule Set (`CrossSiteScripting_BODY`, `GenericLFI_BODY`, `GenericRFI_BODY`) still block, and they match common strings in JSON such as `<`, `../`, and URLs.
4. **analyst-api has no limit on concurrent queries.** Athena has a DML quota shared across the account. HPA on CPU does not reflect the real load, since the service mostly waits on Athena. CPU stays low while queries pile up on top of each other.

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

**WAF:** the four body rules in `AWSManagedRulesCommonRuleSet` (`SizeRestrictions_BODY`, `CrossSiteScripting_BODY`, `GenericLFI_BODY`, `GenericRFI_BODY`) are switched to `count`. Lambda is the real enforcement point, through the Zod schema and `MAX_BATCH_BODY_BYTES`.

Correction to the draft: the earlier ADR said `SQLi_BODY` still blocked. That was wrong. `SQLi_BODY` belongs to `AWSManagedRulesSQLiRuleSet`, not the Common Rule Set, and that group was not attached to the WebACL when this ADR was written. As of [ADR 0014](0014-prod-gaps-closed-without-deploy.md), the group is attached in count mode. No SQLi rule blocks any request yet.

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

- **The Athena quota is not confirmed.** I found that the DML quota for ap-southeast-1 is 100 in the AWS documentation. The review says 20. If it is 20, then 10 pods × 2 = 20 would consume the whole quota, and other users (ETL, console) would be rejected. **Next Action:** read the value in Service Quotas for the prod account before deploying, and adjust `maxConcurrency` or `maxReplicas` to match.
- **Count-only WAF means malicious payloads still reach Lambda.** The risk is lower for analytics because nothing renders HTML and Lambda validates the schema. But this is a change in security policy. **Next Action:** enable the count metric, check `CountedRequests` per rule over two weeks of real traffic, then decide whether to switch to block.
- **No SQL injection rule blocks at the edge yet.** The SQLi rule has been attached in count mode since [ADR 0014](0014-prod-gaps-closed-without-deploy.md). Lambda validates the schema and never concatenates values into SQL, so there is no SQL injection path from ingest into Athena. The remaining risk is SQL payloads entering the lake as ordinary data. **Next Action:** read the count metrics for both groups over two weeks, then decide on blocking.
- **The alarm path through the CMK is not verified on AWS.** This is the documented behavior of CloudWatch and SNS. Confirm it only with a real deploy and a test alarm that reaches a subscriber.
- **The Intelligent-Tiering monitoring fee is charged per object.** Each partition in a 5-minute window can create many small files. The fee has not been checked against the current price list. **Next Action:** count objects per day on the lake, compare with the price list, then reconfirm this choice.
- **CPU-based HPA is still a weak signal.** It is kept because it already exists. A better signal is the number of `busy` responses or running queries, which would need a custom metric. **Next Action:** add it once there is data on how often 503 busy responses occur.
- **No end-to-end test covers the time budgets.** The tests use a fake clock to check the logic. Real Firehose and Lambda timings have not been measured.
