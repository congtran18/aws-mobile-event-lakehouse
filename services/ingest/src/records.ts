import type { AppEvent } from '@mel/event-contract';
import {
  FIREHOSE_RECORD_LIMIT_BYTES,
  PUT_BATCH_MAX_BYTES,
  PUT_BATCH_MAX_RECORDS,
  RECORD_TARGET_BYTES,
} from './limits.js';

export const INGEST_VERSION = '1.0.0';

/**
 * One lake line: the validated event plus the two fields the server adds.
 * The client never sets received_at, so it cannot lie about it.
 */
export function toLine(event: AppEvent, receivedAt: Date): string {
  return JSON.stringify({
    ...event,
    received_at: receivedAt.toISOString(),
    ingest_version: INGEST_VERSION,
  });
}

const byteLength = (text: string) => Buffer.byteLength(text, 'utf8');

/**
 * Packs JSON lines into Firehose records. Each record holds as many whole lines
 * as fit under `targetBytes`, joined by newlines, and ends with a newline.
 *
 * Why this matters: Firehose bills each record rounded up to 5 KB, so one event
 * per record wastes most of what it is charged for. Packing many events into one
 * record is the main cost lever on the ingest path. Order is preserved.
 */
export function packRecords(
  lines: readonly string[],
  targetBytes: number = RECORD_TARGET_BYTES,
): string[] {
  const records: string[] = [];
  let current: string[] = [];
  let currentBytes = 0;

  for (const line of lines) {
    const lineBytes = byteLength(line) + 1; // +1 for the newline that ends the line
    if (lineBytes > FIREHOSE_RECORD_LIMIT_BYTES) {
      throw new RangeError('a single line exceeds the Firehose record limit');
    }
    if (current.length > 0 && currentBytes + lineBytes > targetBytes) {
      records.push(`${current.join('\n')}\n`);
      current = [];
      currentBytes = 0;
    }
    current.push(line);
    currentBytes += lineBytes;
  }

  if (current.length > 0) {
    records.push(`${current.join('\n')}\n`);
  }
  return records;
}

/**
 * Splits records into groups that each fit one PutRecordBatch call: at most
 * 500 records and 4 MiB. Usually one group. The split guards the limits when a
 * request is large.
 */
export function chunkForPutBatch(records: readonly string[]): string[][] {
  const groups: string[][] = [];
  let current: string[] = [];
  let currentBytes = 0;

  for (const record of records) {
    const bytes = byteLength(record);
    const full =
      current.length === PUT_BATCH_MAX_RECORDS || currentBytes + bytes > PUT_BATCH_MAX_BYTES;
    if (current.length > 0 && full) {
      groups.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(record);
    currentBytes += bytes;
  }

  if (current.length > 0) {
    groups.push(current);
  }
  return groups;
}
