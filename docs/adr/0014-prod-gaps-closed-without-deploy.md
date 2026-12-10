# ADR 0014: Close the gaps with prod without deploying

- **Status:** Accepted (proposed by the author of this code, not yet confirmed by the user)
- **Date:** 2026-12-10

## Context

The user is not deploying to AWS. The requirement is to add only what is truly needed to make the repo resemble a production system, and to verify it locally through tests or synth. The three biggest gaps raised earlier were: no client SDK, no data reconciliation, and no SQL injection rule actually running in the WebACL.

## Decision

**1. The WAF gets a SQL injection rule, in count mode.** Add `AWSManagedRulesSQLiRuleSet` to the WebACL with `overrideAction: count` and priority 2. The group name and the 200 WCU figure were checked against AWS documentation. `SQLi_BODY` lives in this group, not in the Common Rule Set as the draft of ADR 0013 wrongly said. Switching to block happens only after the count metrics have been read. Details in [ingest-stack.ts](../../infra/lib/stacks/ingest-stack.ts).

**2. Rate limiting returns 429, not 403.** The action of `RateLimitPerIp` is block with a `customResponse` of status 429. The WAF default is 403. The client SDK retries 429 but drops every other 4xx, so with a 403 the client would discard events exactly when it is being rate-limited. The threshold of 2000 requests per 5 minutes per IP has not been measured on mobile traffic. Carrier-grade NAT can put many phones behind one IP.

**3. The alarm email is optional configuration.** `StageConfig.ingest.alarmEmail` has no default. When it is set, the stack creates an SNS email subscription. The repo does not set any address itself, because a default address would send alarms to the wrong place. The recipient must click the confirmation link AWS sends, otherwise alarms still will not arrive.

**4. A reference client SDK in `packages/client-sdk`.** The SDK does the work a real client has to do:
- Validates events with the schema from `@mel/event-contract` and the 16 KiB UTF-8 limit (`serializedEventBytes`, measured the same way the server measures it) before queuing. Invalid events are reported and do not break the batch.
- Keeps `event_id` unchanged across every retry, so the lake can deduplicate.
- Retries on 408, 429, 5xx, network errors, and timeouts, with jittered backoff. If the server sends `Retry-After`, it waits at least that long. When attempts run out, the event **stays in the queue** and is sent on the next flush. A transient error is not counted as data loss.
- On 413 (batch too large) or 422 (one event failed validation): splits the batch in half to isolate the bad event. Only an event that is rejected while alone is dropped. If the left half hits a transient error, the right half is not sent and stays in the queue. The cost is about two extra requests per bad event, bounded by the batch size.
- On other 4xx (400, 403, 404, and similar): drops the whole batch and reports the number of dropped events with reason `rejected`. These codes describe the request, not one event, so splitting would only multiply the request count. For example, if a wrong route returns 404 for a batch of 100 events, splitting would cost nearly 200 requests and still drop everything.
- The queue has a `maxQueued` limit (default 10,000). When it is full, only the oldest waiting event is dropped, never one that is being sent. If the entire queue is in flight, the new event is rejected. Every drop is reported as `queue_full`.
- Each request has a timeout. A timeout is handled like a transient error.
- Only one flush runs at a time. Calling `flush()` while one is running gets the same promise, not an early 0.
- Sent events are removed by object reference, not by `event_id`. An id generator that produces duplicates cannot cause the wrong event to be removed.
- An error-reporting callback that throws does not corrupt the queue.

The reported reasons are `invalid`, `queue_full`, and `rejected`. `retries_exhausted` no longer exists, because events are not dropped when retry attempts run out.

**5. Reconciliation is a pure function, `findLoss`.** It compares the number of events accepted with the number in the lake, per app and per day. Only shortfalls above 0.1% are reported. A surplus in the lake, caused by at-least-once retry duplicates, is not counted as loss, because queries deduplicate per [ADR 0008](0008-downstream-dedupe-and-partition-time.md). The caller must pass `landed` as `COUNT(DISTINCT event_id)` per app and day, not the raw row count. Raw rows include retry duplicates, and duplicates can make up for missing events, so a real loss would show up as 0. The test "hides a loss behind retry duplicates" in [reconcile.test.ts](../../packages/event-contract/test/reconcile.test.ts) proves this. Details in [reconcile.ts](../../packages/event-contract/src/reconcile.ts).

**6. Final review of analyst-api.**
- `StartQueryExecution` sends a `ClientRequestToken` that is a new UUID for each run. The SDK retries a throttled call with the same body and the same token. The SDK docs confirm the token is an idempotency key, so Athena returns the same execution instead of creating a second one. The docs do not specify a token length, and the 36-character length has not been verified against real AWS.
- `ConcurrencyLimit.release()` throws a `RangeError` when there is no matching acquire, instead of clamping to 0. A clamp would hide a double release. The `active` count would then be lower than the number of queries actually running, and the pod would exceed its cap without anyone knowing.

## Alternatives considered and not implemented

| Item | Reason not implemented | Next Action |
|---|---|---|
| Per-client tokens or OIDC | ADR 0011 set the trigger as multiple calling teams. Today there is one team. | Do it when the trigger fires |
| Trivy image scanning in CI | Needs the action pinned to a verified SHA. Could not verify it yet. | Pin the SHA, then add it to CI |
| Daily reconciliation job | Needs ingest to emit accepted counts per app and day, and needs AWS to verify. Only the pure function exists today. | Add an accepted-events metric per app, then write the scheduled job |
| Durable on-device queue | Depends on the app's platform (SQLite, Core Data, and so on). The SDK currently keeps the queue in memory only. | Decide during real app integration |
| Blocking SQL injection at the edge | Needs the count metrics read first. Early blocking could drop valid events. | Read the metrics for two weeks, then switch to block |

## Consequences and remaining risks

- **The client SDK is not integrated into a real app.** Tests use a fake `fetch`. The queue lives only in memory, so if the app closes with unsent events, those events are lost. **Next Action:** integrate it into one real app and decide on durable queue storage.
- **The queue holds events for a long time during a prolonged server failure.** The in-memory queue fills to `maxQueued`, then starts dropping the oldest waiting events and reports `queue_full`. The 10,000-event limit was chosen as a default and has not been sized against real event volume per app. **Next Action:** set `maxQueued` based on how many events one session generates while offline.
- **Reconciliation is not wired in anywhere.** The function has tests, but there is no source of accepted counts per app and day, and no job runs it. **Next Action:** follow the table above.
- **The SQLi rule in count mode** means matching payloads still reach Lambda. Lambda validates the schema, and there is no SQL injection path from ingest into Athena. The remaining risk is SQL payloads entering the lake as ordinary data.
- **The rate limit threshold of 2000 per 5 minutes per IP has not been measured.** NAT or carrier networks may put several legitimate users behind one IP, and they will get 429. **Next Action:** after deploy, count the 429 responses in the WAF metrics and tune the threshold based on those numbers.
- **No alarm email address is set.** When one is configured, the recipient must confirm the AWS link first.
- **Branch coverage of `queue.ts` is 100% after the rewrite.** The lines 71, 101, and 156 in the earlier notes belonged to the old version of the file, so they no longer apply.
- **Not verified on AWS:** the SQLi rule, the email subscription, WAF's 429 response, and the `ClientRequestToken` length were only checked through synth, templates, or SDK documentation. No deploy has confirmed the actual behavior.
