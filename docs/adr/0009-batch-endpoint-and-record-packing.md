# ADR 0009: Batch endpoint and packing multiple events into one Firehose record

- **Status:** Accepted (2026-12-09). Already applied in code.
- **Date:** 2026-12-09

## Context

Firehose bills per record, and each record is rounded up to a multiple of 5 KB when written via Direct PUT or Kinesis Data Streams. `PutRecordBatch` still bills each record individually, with no consolidation (checked against the AWS Firehose pricing page and FAQ, 2026-12-09).

A typical JSON event is only a few hundred bytes. If each event is its own record, most of the billed bytes are padding. This is the largest cost lever for ingest, but the savings have not been measured with real data.

Limits to respect: a record can be at most 1000 KiB, and `PutRecordBatch` accepts at most 500 records and 4 MiB per call.

## Decision

1. **Add `POST /v1/events/batch`** that accepts up to 100 events (`MAX_BATCH_EVENTS`), with a body of at most 2 MiB. This cap equals `MAX_BATCH_EVENTS × MAX_EVENT_BYTES` plus 64 KiB of headroom. It is derived from the contract so the two numbers cannot drift apart. The `POST /v1/events` route stays as it is, for a single event.
2. **Greedy packing** in [records.ts](../../services/ingest/src/records.ts): JSON lines are appended to a record until it is close to `RECORD_TARGET_BYTES` (900 KiB, leaving room below the 1000 KiB limit). A single line that exceeds the record limit throws a `RangeError`.
3. **Chunking for `PutRecordBatch`**: each call carries no more than 500 records and 4 MiB ([limits.ts](../../services/ingest/src/limits.ts)).
4. **Validation is all-or-nothing.** One event with a bad schema makes the whole batch return 422, with `events.<i>.<field>` so the client can tell which event failed.

## Alternatives considered

| Option | Pros | Cons | Next Action |
|---|---|---|---|
| A. One `PutRecord` per event | Simple, failures isolated per event | 5 KB padding for every small event | Keep for the single-event route |
| B. Batch endpoint and packing (chosen) | Fewer billed records when clients send batches | One failed record makes the whole batch retry. The packing logic needs thorough tests. | Encourage clients to send batches |
| C. Kinesis Data Streams buffering in front of Firehose | Better write batching, replay possible | Adds a component and shard cost. Not needed at the current scale. | Not chosen |

## Consequences

- **Retries cause duplicates.** `PutRecordBatch` can partially succeed. The sink resends only the rejected records, up to 3 times. When the attempts run out, the code throws `SinkWriteError`, the handler returns 503 for the whole batch, and the client retries the whole batch. Records already written earlier get written again. These duplicates are handled at query time per [ADR 0008](0008-downstream-dedupe-and-partition-time.md).
- **No partial writes from the API side.** A batch is either fully accepted or fully rejected. Clients do not have to split out failures themselves.
- **Cost savings are not measured yet.** The figure depends on real event sizes, and there is no production data. Measure the padding byte ratio before and after clients switch to batches.
- **The single-event route still costs 5 KB per request.** This is the price of simplicity. Client docs should recommend batching when several events are sent at once.
- **Lambda must hold the whole batch in memory.** A full batch is about 1.6 MiB of body. Memory is 256 MB. Actual run time has not been measured.
- **Whitespace in the JSON counts toward the body cap.** The 413 limit applies to the raw body, while the 16 KiB limit applies to the serialized event. A client that sends JSON with a lot of whitespace can get a 413 even though every event is valid. Clients should send compact JSON.
- **This patch.** The cap used to be 1 MiB, so a valid batch of 100 events at about 1.5 MB got a 413. The test `accepts a full batch of MAX_BATCH_EVENTS events near the per-event cap` covers this case.
- **Patch dated 2026-12-10.** The sink used to have no internal retry: a partial rejection threw immediately. Now only the rejected records are resent. The batch route still never writes partially from the client's point of view.
- **WAF does not block batch bodies.** The `SizeRestrictions_BODY` rule in the managed rule set blocks bodies over 8 KB, so a 100-event batch was blocked before it reached Lambda. This rule is now count-only. The three other body rules (`CrossSiteScripting_BODY`, `GenericLFI_BODY`, `GenericRFI_BODY`) are count-only too. The `AWSManagedRulesSQLiRuleSet` group (which contains `SQLi_BODY`) was attached in count mode as part of [ADR 0014](0014-prod-gaps-closed-without-deploy.md). The effective cap is `MAX_BATCH_BODY_BYTES` in Lambda plus the API Gateway limit. See [ADR 0013](0013-time-budgets-concurrency-waf-and-alarm-key.md) for the remaining risk.
