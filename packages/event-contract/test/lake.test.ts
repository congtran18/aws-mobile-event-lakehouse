import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AppEventSchema, SCHEMA_VERSION } from '../src/event.js';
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

  it('keeps lake-schema.json synchronized with the TypeScript contract for Python jobs', () => {
    const raw = readFileSync(
      fileURLToPath(new URL('../lake-schema.json', import.meta.url)),
      'utf8',
    );
    const jsonSchema = JSON.parse(raw) as {
      schemaVersion: number;
      partitionKeys: string[];
      requiredFields: string[];
      columns: { name: string; type: string }[];
      bronzeJsonColumns: { name: string; type: string }[];
    };

    expect(jsonSchema.schemaVersion).toBe(SCHEMA_VERSION);
    expect(jsonSchema.partitionKeys).toEqual([...LAKE_PARTITION_KEYS]);
    expect(jsonSchema.columns).toEqual(LAKE_COLUMNS.map((c) => ({ name: c.name, type: c.type })));
    expect(jsonSchema.bronzeJsonColumns.filter((c) => c.name !== 'app_id')).toEqual(
      jsonSchema.columns,
    );
    expect(jsonSchema.bronzeJsonColumns.some((c) => c.name === 'app_id')).toBe(true);
    for (const field of jsonSchema.requiredFields) {
      expect(jsonSchema.bronzeJsonColumns.some((c) => c.name === field)).toBe(true);
    }
  });
});
