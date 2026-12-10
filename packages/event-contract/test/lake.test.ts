import { describe, expect, it } from 'vitest';
import { AppEventSchema } from '../src/event.js';
import { LAKE_COLUMNS, LAKE_PARTITION_KEYS } from '../src/lake.js';

/**
 * The lake table is built from LAKE_COLUMNS. These tests fail when someone adds
 * a field to the wire schema and forgets the table, or the reverse.
 */
describe('lake column layout', () => {
  const columnNames = LAKE_COLUMNS.map((column) => column.name);
  const wireFields = Object.keys(AppEventSchema.shape);
  // Fields the ingest service adds after validation. The client never sends them.
  const enrichedFields = ['received_at', 'ingest_version'];

  it('stores every wire field except the partition key, plus the enrichment fields', () => {
    const expected = [...wireFields.filter((field) => field !== 'app_id'), ...enrichedFields];
    expect([...columnNames].sort()).toEqual([...expected].sort());
  });

  it('keeps app_id and dt out of the data columns, since they are partitions', () => {
    for (const key of LAKE_PARTITION_KEYS) {
      expect(columnNames).not.toContain(key);
    }
  });

  it('has no duplicate column names', () => {
    expect(new Set(columnNames).size).toBe(columnNames.length);
  });

  it('maps the properties field to a string map so nested values survive the SerDe', () => {
    const properties = LAKE_COLUMNS.find((column) => column.name === 'properties');
    expect(properties?.type).toBe('map<string,string>');
  });
});
