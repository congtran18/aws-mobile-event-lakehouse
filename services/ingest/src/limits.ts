import { MAX_BATCH_EVENTS, MAX_EVENT_BYTES } from '@mel/event-contract';

/**
 * Limits that come from AWS or from our own budget. Each one names its source,
 * so a change to a quota is traceable to a document, not to a guess.
 */

const KIB = 1024;
const MIB = 1024 * KIB;

/** Firehose accepts at most 1000 KiB per record. Keep headroom for the newline and a safety margin. */
export const FIREHOSE_RECORD_LIMIT_BYTES = 1000 * KIB;
export const RECORD_TARGET_BYTES = 900 * KIB;

/** PutRecordBatch accepts at most 500 records and 4 MiB per call. */
export const PUT_BATCH_MAX_RECORDS = 500;
export const PUT_BATCH_MAX_BYTES = 4 * MIB;

/**
 * Body cap for `POST /v1/events/batch`. It must admit the largest valid batch:
 * MAX_BATCH_EVENTS events at the per-event cap, plus 64 KiB for separators and
 * whitespace. Derived from the contract so the two cannot drift apart. API
 * Gateway allows 10 MiB, so this stays far below that.
 */
export const MAX_BATCH_BODY_BYTES = MAX_BATCH_EVENTS * MAX_EVENT_BYTES + 64 * KIB;
