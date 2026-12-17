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
export const GOLD_DAU_TABLE = 'gold_daily_active_users';
export const GOLD_EVENT_COUNTS_TABLE = 'gold_event_counts';
export const GOLD_MONETIZATION_TABLE = 'gold_daily_monetization';
export const GOLD_VERSION_HEALTH_TABLE = 'gold_version_health';
export const RETENTION_TABLE = 'gold_user_retention';

/** Columns of gold_daily_active_users (dbt/models/marts/gold_daily_active_users.sql). */
export const GOLD_DAU_COLUMNS = ['app_id', 'day', 'active_users', 'total_events'] as const;

/** Columns of gold_event_counts (dbt/models/marts/gold_event_counts.sql). */
export const GOLD_EVENT_COUNTS_COLUMNS = ['app_id', 'day', 'event_name', 'event_count'] as const;

/** Columns of gold_daily_monetization (dbt/models/marts/gold_daily_monetization.sql). */
export const GOLD_MONETIZATION_COLUMNS = [
  'app_id',
  'day',
  'ad_impressions',
  'ad_clicks',
  'ad_revenue_usd',
  'iap_transactions',
  'iap_revenue_usd',
  'paying_users',
  'total_revenue_usd',
] as const;

/** Columns of gold_version_health (dbt/models/marts/gold_version_health.sql). */
export const GOLD_VERSION_HEALTH_COLUMNS = [
  'app_id',
  'day',
  'platform',
  'app_version',
  'active_users',
  'sessions',
  'total_events',
  'error_events',
] as const;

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
  | (typeof GOLD_DAU_COLUMNS)[number]
  | (typeof GOLD_EVENT_COUNTS_COLUMNS)[number]
  | (typeof GOLD_MONETIZATION_COLUMNS)[number]
  | (typeof GOLD_VERSION_HEALTH_COLUMNS)[number]
  | (typeof GOLD_RETENTION_COLUMNS)[number];

export interface MetricDefinition {
  readonly id: string;
  readonly description: string;
  /**
   * Which database the SQL reads. `lake` is the Bronze JSON table, served from ATHENA_DATABASE.
   * `curated` is the Gold marts, served from ATHENA_CURATED_DATABASE.
   */
  readonly source: 'lake' | 'curated';
  /** Target table inside the source database. */
  readonly table: string;
  /** Most rows a response carries. The SQL asks for one more, so truncation is visible. */
  readonly maxRows: number;
  /** Columns the SQL reads. Tests check each one against the table it reads. */
  readonly columns: readonly QueryColumn[];
  /** Result columns that hold integer counts. Athena returns text, so the response converts these to ints. */
  readonly numeric: readonly string[];
  /** Result columns that hold floating-point amounts (such as USD revenue). */
  readonly decimals?: readonly string[];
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
const VERSION_HEALTH_MAX_ROWS = 500;
/** One row per cohort day and per day_number (0, 1, 7, 14, 30) across a 366-day window. */
const COHORT_RETENTION_MAX_ROWS = 366 * 5;

export const METRICS = {
  daily_active_users: {
    id: 'daily_active_users',
    description:
      'Distinct pseudonymous users per ingestion day (UTC) from Bronze near-real-time lake. dt is the day the event reached the lake, not occurred_at.',
    source: 'lake',
    table: EVENTS_TABLE,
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
      'Distinct events per event name across the window from Bronze near-real-time lake. Retried copies of one event_id count once.',
    source: 'lake',
    table: EVENTS_TABLE,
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
  curated_daily_active_users: {
    id: 'curated_daily_active_users',
    description:
      'Daily active users and total deduplicated events from the Iceberg Gold mart (gold_daily_active_users, built daily).',
    source: 'curated',
    table: GOLD_DAU_TABLE,
    maxRows: DAILY_ACTIVE_USERS_MAX_ROWS,
    columns: ['app_id', 'day', 'active_users', 'total_events'],
    numeric: ['active_users', 'total_events'],
    sql: (database) => `
      SELECT day, active_users, total_events
      FROM ${database}.${GOLD_DAU_TABLE}
      WHERE app_id = ? AND day BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
      ORDER BY day
      ${limitFor(DAILY_ACTIVE_USERS_MAX_ROWS)}`,
  },
  curated_event_counts: {
    id: 'curated_event_counts',
    description:
      'Deduplicated event counts per event name from the Iceberg Gold mart (gold_event_counts, built daily).',
    source: 'curated',
    table: GOLD_EVENT_COUNTS_TABLE,
    maxRows: EVENT_COUNTS_MAX_ROWS,
    columns: ['app_id', 'day', 'event_name', 'event_count'],
    numeric: ['event_count'],
    sql: (database) => `
      SELECT event_name, SUM(event_count) AS event_count
      FROM ${database}.${GOLD_EVENT_COUNTS_TABLE}
      WHERE app_id = ? AND day BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
      GROUP BY event_name
      ORDER BY event_count DESC
      ${limitFor(EVENT_COUNTS_MAX_ROWS)}`,
  },
  curated_monetization: {
    id: 'curated_monetization',
    description:
      'Daily Ad and IAP monetization metrics (impressions, clicks, transactions, paying users, USD revenue) from gold_daily_monetization.',
    source: 'curated',
    table: GOLD_MONETIZATION_TABLE,
    maxRows: DAILY_ACTIVE_USERS_MAX_ROWS,
    columns: [
      'app_id',
      'day',
      'ad_impressions',
      'ad_clicks',
      'ad_revenue_usd',
      'iap_transactions',
      'iap_revenue_usd',
      'paying_users',
      'total_revenue_usd',
    ],
    numeric: ['ad_impressions', 'ad_clicks', 'iap_transactions', 'paying_users'],
    decimals: ['ad_revenue_usd', 'iap_revenue_usd', 'total_revenue_usd'],
    sql: (database) => `
      SELECT day, ad_impressions, ad_clicks, ad_revenue_usd,
             iap_transactions, iap_revenue_usd, paying_users, total_revenue_usd
      FROM ${database}.${GOLD_MONETIZATION_TABLE}
      WHERE app_id = ? AND day BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
      ORDER BY day
      ${limitFor(DAILY_ACTIVE_USERS_MAX_ROWS)}`,
  },
  curated_version_health: {
    id: 'curated_version_health',
    description:
      'Daily release health (active users, sessions, total events, error events) per platform and app_version from gold_version_health.',
    source: 'curated',
    table: GOLD_VERSION_HEALTH_TABLE,
    maxRows: VERSION_HEALTH_MAX_ROWS,
    columns: [
      'app_id',
      'day',
      'platform',
      'app_version',
      'active_users',
      'sessions',
      'total_events',
      'error_events',
    ],
    numeric: ['active_users', 'sessions', 'total_events', 'error_events'],
    sql: (database) => `
      SELECT day, platform, app_version, active_users, sessions, total_events, error_events
      FROM ${database}.${GOLD_VERSION_HEALTH_TABLE}
      WHERE app_id = ? AND day BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
      ORDER BY day DESC, active_users DESC
      ${limitFor(VERSION_HEALTH_MAX_ROWS)}`,
  },
  cohort_retention: {
    id: 'cohort_retention',
    description:
      'Users who first appeared on cohort_day and were active again on that day plus day_number (0, 1, 7, 14, 30). cohort_day is the UTC day of the first event. Retention rate is retained_users / cohort_users, computed by the client. Gold data, built once a day.',
    source: 'curated',
    table: RETENTION_TABLE,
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
