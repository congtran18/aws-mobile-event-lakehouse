/**
 * Column layout of the event lake as Athena sees it. This is the single source
 * for the Glue table (infra) and for the analyst SQL (analyst-api). A test in
 * this package fails if the list drifts from the wire schema.
 *
 * `app_id` and `dt` are partition keys. They come from the S3 path, so they are
 * not listed here. Every other column is read from the JSON line.
 */
export const LAKE_COLUMNS = [
  { name: 'schema_version', type: 'int' },
  { name: 'event_id', type: 'string' },
  { name: 'event_name', type: 'string' },
  { name: 'occurred_at', type: 'string' },
  { name: 'user_pseudo_id', type: 'string' },
  { name: 'session_id', type: 'string' },
  { name: 'platform', type: 'string' },
  { name: 'app_version', type: 'string' },
  // Numeric and boolean property values are stored as strings. Verify against real rows before relying on casts.
  { name: 'properties', type: 'map<string,string>' },
  // Added by the ingest service, never by the client.
  { name: 'received_at', type: 'string' },
  { name: 'ingest_version', type: 'string' },
] as const;

export type LakeColumnName = (typeof LAKE_COLUMNS)[number]['name'];

/** Partition keys of the lake table. Queries may filter on these. */
export const LAKE_PARTITION_KEYS = ['app_id', 'dt'] as const;
