import type { LakeColumnName } from '@mel/event-contract';

/**
 * Catalog of metrics this API can answer. Clients choose a metric by id and
 * never supply SQL. The SQL text lives here, is reviewed in pull requests, and
 * takes its values only as bound parameters.
 *
 * Lake metrics read the Bronze JSON table and filter on `app_id` and `dt`.
 * Curated metrics read the Gold marts (dbt) and filter on `app_id` and a DATE
 * column. Both filters hit partition columns, so the bytes scanned stay
 * proportional to the requested window.
 */

export const EVENTS_TABLE = 'events';
export const RETENTION_TABLE = 'gold_user_retention';

/** Columns of gold_user_retention (dbt/models/marts/gold_user_retention.sql) that a metric may read. */
export const GOLD_RETENTION_COLUMNS = [
  'app_id',
  'cohort_day',
  'day_number',
  'cohort_users',
  'retained_users',
] as const;

/** Columns a metric may read: lake data columns, the two lake partition keys, and Gold columns. */
export type QueryColumn =
  | LakeColumnName
  | 'app_id'
  | 'dt'
  | (typeof GOLD_RETENTION_COLUMNS)[number];

export interface MetricDefinition {
  readonly id: string;
  readonly description: string;
  /**
   * Which database the SQL reads. `lake` is the Bronze JSON table, served from ATHENA_DATABASE.
   * `curated` is the Gold marts, served from ATHENA_CURATED_DATABASE.
   */
  readonly source: 'lake' | 'curated';
  /** Most rows a response carries. The SQL asks for one more, so truncation is visible. */
  readonly maxRows: number;
  /** Columns the SQL reads. Tests check each one against the table it reads. */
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
/** One row per cohort day and per day_number (0, 1, 7, 14, 30) across a 366-day window. */
const COHORT_RETENTION_MAX_ROWS = 366 * 5;

export const METRICS = {
  daily_active_users: {
    id: 'daily_active_users',
    description:
      'Distinct pseudonymous users per ingestion day (UTC). dt is the day the event reached the lake, not occurred_at.',
    source: 'lake',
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
    source: 'lake',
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
  cohort_retention: {
    id: 'cohort_retention',
    description:
      'Users who first appeared on cohort_day and were active again on that day plus day_number (0, 1, 7, 14, 30). cohort_day is the UTC day of the first event. Retention rate is retained_users / cohort_users, computed by the client. Gold data, built once a day.',
    source: 'curated',
    maxRows: COHORT_RETENTION_MAX_ROWS,
    columns: ['app_id', 'cohort_day', 'day_number', 'cohort_users', 'retained_users'],
    numeric: ['day_number', 'cohort_users', 'retained_users'],
    // cohort_day is a DATE column, so the bound string is cast explicitly.
    sql: (database) => `
      SELECT cohort_day, day_number, cohort_users, retained_users
      FROM ${database}.${RETENTION_TABLE}
      WHERE app_id = ? AND cohort_day BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
      ORDER BY cohort_day, day_number
      ${limitFor(COHORT_RETENTION_MAX_ROWS)}`,
  },
} as const satisfies Record<string, MetricDefinition>;

export type MetricId = keyof typeof METRICS;

export function isMetricId(value: string): value is MetricId {
  return Object.hasOwn(METRICS, value);
}
