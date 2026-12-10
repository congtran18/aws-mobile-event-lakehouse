# ADR 0005: JSON lines lake first, no Iceberg or Parquet yet

- **Status:** Accepted (default, not yet confirmed by the user)
- **Date:** 2026-12-09

## Context

Firehose writes data as soon as it arrives. The event schema is still changing. We need a simple lake to validate the pipeline first, and only then optimize the format.

## Decision

- Firehose writes JSON lines, compressed with GZIP and encrypted with SSE-KMS.
- The Glue table uses the OpenX `org.openx.data.jsonserde.JsonSerDe` (declared in `data-stack.ts`). The column list comes from `LAKE_COLUMNS` in [lake.ts](../../packages/event-contract/src/lake.ts). Analyst-api declares metric columns with the type `LakeColumnName`, taken from the same source, and [queries.test.ts](../../services/analyst-api/test/queries.test.ts) checks that both sides match. (It was previously `events-table.ts`, which has been deleted.)
- Partitions are `app_id` and `dt`, using partition projection.
- No Iceberg yet, and no compaction job to Parquet yet.

## Options considered

| Option | Pros | Cons | Next Action |
|---|---|---|---|
| JSON lines (chosen) | Written directly by Firehose, easy to read when debugging, no job needed | Athena scans more bytes. There is no strict data type for `properties` yet. | Keep for the early phase |
| Parquet via Firehose record format conversion | Scans fewer bytes, lower Athena cost | A fixed schema is required up front. Schema changes are harder. | Switch once the schema is stable |
| Iceberg | Schema evolution, time travel, compaction | Adds many operational components. Not needed at the current scale. | Consider later |

## Consequences

- The `properties` column is declared as `map<string,string>`. Not yet verified on real Athena that the SerDe correctly reads numeric values that were coerced to strings. This is one of the unverified items.
- Athena cost scales with bytes scanned. Partition projection reduces the number of prefixes scanned, but does not reduce the size of each JSON file.
- **Patch dated 2026-12-10: Firehose must split records first.** Ingest packs multiple JSON lines into one record ([ADR 0009](0009-batch-endpoint-and-record-packing.md)). According to the AWS documentation, such a record must have `RecordDeAggregation` enabled (SubRecordType `JSON`), otherwise the whole record becomes one unreadable line. The processor order is `RecordDeAggregation`, then `MetadataExtraction` (JQ extracts `app_id`), then `AppendDelimiterToRecord` so each event sits on its own line. `AppendDelimiterToRecord` takes no parameters: the AWS documentation states this explicitly.
- **Same-day patch:** Glue sets `ignore.malformed.json = true`, so a broken line becomes NULL instead of failing the whole query. The lake bucket moves `events/` to Intelligent-Tiering after 30 days (STANDARD_IA is not used because it bills a 128 KB minimum for each small object that Firehose creates), and deletes `errors/` after 30 days. The lake never deletes events on its own.
