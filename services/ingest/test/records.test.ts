import { AppEventSchema } from '@mel/event-contract';
import { describe, expect, it } from 'vitest';
import { FIREHOSE_RECORD_LIMIT_BYTES, PUT_BATCH_MAX_BYTES } from '../src/limits.js';
import { chunkForPutBatch, packRecords, toLine } from '../src/records.js';
import { eventAt, RECEIVED_AT, validEvent } from './support.js';

/** Runs an input through the real schema, so tests use the same typed shape production does. */
const asEvent = (input: unknown) => AppEventSchema.parse(input);

describe('toLine', () => {
  it('adds received_at and ingest_version to the event, and nothing else', () => {
    const line = JSON.parse(toLine(asEvent(validEvent), RECEIVED_AT)) as Record<string, unknown>;

    expect(line).toEqual({
      ...validEvent,
      // The schema fills in the default for properties before the line is built.
      properties: {},
      received_at: '2026-06-01T03:00:00.000Z',
      ingest_version: '1.0.0',
    });
  });

  it('writes a single line with no embedded newline', () => {
    const line = toLine(asEvent(validEvent), RECEIVED_AT);
    expect(line.includes('\n')).toBe(false);
  });
});

describe('packRecords', () => {
  const line = (size: number) => 'x'.repeat(size);

  it('packs small lines into one record, newline-terminated', () => {
    const records = packRecords(['{"a":1}', '{"b":2}']);

    expect(records).toEqual(['{"a":1}\n{"b":2}\n']);
  });

  it('starts a new record when the next line would overflow the target', () => {
    // Each line is 10 bytes plus a newline. A 25-byte target fits two lines per record.
    const records = packRecords([line(10), line(10), line(10), line(10), line(10)], 25);

    expect(records).toHaveLength(3);
    for (const record of records) {
      expect(Buffer.byteLength(record, 'utf8')).toBeLessThanOrEqual(25);
      expect(record.endsWith('\n')).toBe(true);
    }
  });

  it('preserves the order of lines across records', () => {
    const lines = Array.from({ length: 50 }, (_, i) => `{"i":${i}}`);

    const records = packRecords(lines, 40);
    const back = records.flatMap((record) => record.split('\n').filter(Boolean));

    expect(back).toEqual(lines);
  });

  it('gives an empty list for no lines', () => {
    expect(packRecords([])).toEqual([]);
  });

  it('puts a line larger than the target in its own record, if it still fits the hard limit', () => {
    const big = line(5_000);

    expect(packRecords([line(10), big, line(10)], 100)).toEqual([
      `${line(10)}\n`,
      `${big}\n`,
      `${line(10)}\n`,
    ]);
  });

  it('refuses a single line over the Firehose record limit', () => {
    const tooBig = line(FIREHOSE_RECORD_LIMIT_BYTES);

    expect(() => packRecords([tooBig])).toThrow(RangeError);
  });

  it('counts bytes, not characters, for multi-byte text', () => {
    // "é" is two bytes in UTF-8. Ten of them are 20 bytes, so a 15-byte target must split.
    const records = packRecords(['é'.repeat(10), 'é'.repeat(10)], 15);

    expect(records).toHaveLength(2);
  });
});

describe('chunkForPutBatch', () => {
  it('keeps a small request in one call', () => {
    const groups = chunkForPutBatch(['a\n', 'b\n']);

    expect(groups).toEqual([['a\n', 'b\n']]);
  });

  it('splits after 500 records, the PutRecordBatch count limit', () => {
    const records = Array.from({ length: 501 }, () => 'r\n');

    const groups = chunkForPutBatch(records);

    expect(groups.map((group) => group.length)).toEqual([500, 1]);
  });

  it('splits before a call would exceed the 4 MiB byte limit', () => {
    const megabyte = 'x'.repeat(1_000_000);
    const groups = chunkForPutBatch([megabyte, megabyte, megabyte, megabyte, megabyte]);

    expect(groups.map((group) => group.length)).toEqual([4, 1]);
    for (const group of groups) {
      expect(group.reduce((sum, record) => sum + record.length, 0)).toBeLessThanOrEqual(
        PUT_BATCH_MAX_BYTES,
      );
    }
  });

  it('returns no groups for no records', () => {
    expect(chunkForPutBatch([])).toEqual([]);
  });

  it('keeps a full batch of events inside one call', () => {
    const lines = Array.from({ length: 100 }, (_, i) => toLine(asEvent(eventAt(i)), RECEIVED_AT));
    const records = packRecords(lines);

    expect(chunkForPutBatch(records)).toHaveLength(1);
  });
});
