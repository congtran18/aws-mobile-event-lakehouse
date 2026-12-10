import type { LakeColumnName } from '@mel/event-contract';

/**
 * Catalog of metrics this API can answer. Clients choose a metric by id and
 * never supply SQL. The SQL text lives here, is reviewed in pull requests, and
 * takes its values only as bound parameters.
 *
 * Every query filters on `app_id` and `dt`. Those are partition columns, so
 * Athena reads only the matching prefixes in S3 and the bytes-scanned cost
 * stays proportional to the requested window.
 */

export const EVENTS_TABLE = 'events';

/** Columns a metric may read: data columns from the lake, plus the two partition keys. */
export type QueryColumn = LakeColumnName | 'app_id' | 'dt';

export interface MetricDefinition {
  readonly id: string;
  readonly description: string;
  /** Most rows a response carries. The SQL asks for one more, so truncation is visible. */
  readonly maxRows: number;
  /** Columns the SQL reads. Tests check each one against the lake layout. */
  readonly columns: readonly QueryColumn[];
  /** Result columns that hold counts. Athena returns text, so the response converts these to numbers. */
  readonly numeric: readonly string[];
  /**
   * Returns the SQL text. Placeholders are `?`, bound in order: app_id, from, to.
   * Every bound value is sent as a quoted string literal (toAthenaParameter), so each `?` must
   * compare against a string column or a cast. A bare numeric placeholder would not type-check.
   */
  readonly sql: (database: string) => string;
}

/** `LIMIT maxRows + 1`: one extra row tells the caller the result was cut short. */
const limitFor = (maxRows: number) => `LIMIT ${maxRows + 1}`;

const DAILY_ACTIVE_USERS_MAX_ROWS = 366;
const EVENT_COUNTS_MAX_ROWS = 100;

export const METRICS = {
  daily_active_users: {
    id: 'daily_active_users',
    description:
      'Distinct pseudonymous users per ingestion day (UTC). dt is the day the event reached the lake, not occurred_at.',
    maxRows: DAILY_ACTIVE_USERS_MAX_ROWS,
    columns: ['app_id', 'dt', 'user_pseudo_id'],
    numeric: ['active_users'],
    sql: (database) => `
      SELECT dt AS day, COUNT(DISTINCT user_pseudo_id) AS active_users
      FROM ${database}.${EVENTS_TABLE}
      WHERE app_id = ? AND dt BETWEEN ? AND ?
      GROUP BY dt
      ORDER BY dt
      ${limitFor(DAILY_ACTIVE_USERS_MAX_ROWS)}`,
  },
  event_counts: {
    id: 'event_counts',
    description:
      'Distinct events per event name across the window. Retried copies of one event_id count once.',
    maxRows: EVENT_COUNTS_MAX_ROWS,
    columns: ['app_id', 'dt', 'event_name', 'event_id'],
    numeric: ['event_count'],
    sql: (database) => `
      SELECT event_name, COUNT(DISTINCT event_id) AS event_count
      FROM ${database}.${EVENTS_TABLE}
      WHERE app_id = ? AND dt BETWEEN ? AND ?
      GROUP BY event_name
      ORDER BY event_count DESC
      ${limitFor(EVENT_COUNTS_MAX_ROWS)}`,
  },
} as const satisfies Record<string, MetricDefinition>;

export type MetricId = keyof typeof METRICS;

export function isMetricId(value: string): value is MetricId {
  return Object.hasOwn(METRICS, value);
}
