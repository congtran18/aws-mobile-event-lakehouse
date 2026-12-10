# Runbook: ingest returns 503 or 5xx rises

> **Status:** Expected procedure. Not yet rehearsed on AWS because the repo has not been deployed. The CloudWatch metric names below must be checked against the AWS documentation before real use.

## Symptoms

- The 503 rate from `POST /v1/events` is up compared with baseline.
- Or the API Gateway `5XXError` count is up.
- Or Lambda `Errors` and `Throttles` are up.

## Background: where the 503 comes from

| Status | Source | Meaning | What the client should do |
|---|---|---|---|
| 503 with `retry-after: 5` | Handler, when the sink fails | Firehose throttling or a transient error | Retry after 5 seconds |
| 5xx from API Gateway | Gateway or integration | Lambda error or timeout | Retry, but check the logs |
| 422, 413, 400 | Handler | Client-side error | Do not retry, fix the payload |

Only a 503 from the handler is an intentional signal. The other statuses mean Lambda or the gateway is failing.

For `POST /v1/events/batch` (up to 100 events in one request), the sink retries rejected records up to 3 times before it returns 503. When a 503 appears, the whole batch is not acknowledged. Records written in an earlier attempt may be written again when the client retries. Duplicates are removed at query time, as described in [ADR 0008](../adr/0008-downstream-dedupe-and-partition-time.md). See [ADR 0009](../adr/0009-batch-endpoint-and-record-packing.md).

## Configured alarms

The `ingest` stack creates four alarms and sends them to the SNS topic `<prefix>-ingest-alarms`. The topic is encrypted with its own key, `IngestAlarmKey` (a CMK, rotated yearly). Do not use `aws/sns`, because CloudWatch cannot deliver notifications to a topic encrypted with that key. The topic rejects requests that do not use TLS and only lets CloudWatch publish from this account. See [ADR 0013](../adr/0013-time-budgets-concurrency-waf-and-alarm-key.md).

After each deploy, send a test alarm (`aws cloudwatch set-alarm-state` to the ALARM state) and confirm that the subscriber receives the notification. This has not been verified on real AWS.

| Alarm | Threshold | Meaning |
|---|---|---|
| `LambdaErrorsAlarm` | 5 errors in 5 minutes | The ingest Lambda is failing |
| `LambdaThrottlesAlarm` | 1 throttle in 5 minutes | Reserved concurrency has been reached |
| `Api5xxAlarm` | 10 5xx errors in 5 minutes | The API is returning 5xx |
| `LakeDeliveryFailedAlarm` | Average `DeliveryToS3.Success` below 1 over 15 minutes | A delivery to S3 failed |

With no data, the alarm does not fire (`notBreaching`), because no traffic is not an incident.

**The topic has no recipients yet.** Add a subscriber after deploy, for example `aws sns subscribe --topic-arn <ARN> --protocol email --notification-endpoint <on-call address>`. Without a subscriber, the alarm changes state but nobody is notified.

## Response steps

1. **Identify the source.** Compare the API Gateway `5XXError` count with the number of 503s in the Lambda logs. If they match, the error is in the sink.
2. **Check the Lambda logs.** Logs are structured JSON with a `level` field. Filter on `message = "sink_write_failed"` to see Firehose write errors. That line has `requestId`, `events` (the number of events in the request), and `error` (the error name). It has no `event_id`, because a batch request holds many events. Only the `event_accepted` line has an `event_id`. Logs do not contain event payloads.
3. **Check Firehose.** Look at the throttle metric for the delivery stream `<prefix>-events`, and at the successful-delivery metric to S3.
4. **Check `errors/` on S3.** If there are new objects, Firehose cannot deliver some records. This data needs reprocessing. It is not lost.
5. **Decide.**
   - Short throttle: let the client retry. No action needed.
   - Configuration error after a new deploy: roll the CDK stack back to the previous commit, then deploy again.
   - IAM error: check the Lambda role and the Firehose role in `ingest-stack.ts` and `data-stack.ts`.

## Criteria for confirming the issue is resolved

- The 503 rate is back to baseline within 15 minutes.
- No new objects appear in `errors/` after the handling time.
- The S3 event count rises steadily each hour, with no gaps.

## Don't do

- Do not raise `maxAttempts` on the client to hide the errors. That only pushes more load onto Firehose.
- Do not turn off WAF or throttling to "unblock" traffic. These are security controls.
