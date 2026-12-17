import { LAKE_COLUMNS, LAKE_PARTITION_KEYS } from '@mel/event-contract';
import { describe, expect, it } from 'vitest';
import {
  EVENTS_TABLE,
  GOLD_DAU_COLUMNS,
  GOLD_DAU_TABLE,
  GOLD_EVENT_COUNTS_COLUMNS,
  GOLD_EVENT_COUNTS_TABLE,
  GOLD_MONETIZATION_COLUMNS,
  GOLD_MONETIZATION_TABLE,
  GOLD_RETENTION_COLUMNS,
  GOLD_VERSION_HEALTH_COLUMNS,
  GOLD_VERSION_HEALTH_TABLE,
  isMetricId,
  METRICS,
  RETENTION_TABLE,
} from '../src/queries.js';

const lakeColumns = new Set<string>([
  ...LAKE_COLUMNS.map((column) => column.name),
  ...LAKE_PARTITION_KEYS,
]);
const tableColumns: Record<string, ReadonlySet<string>> = {
  [EVENTS_TABLE]: lakeColumns,
  [GOLD_DAU_TABLE]: new Set<string>(GOLD_DAU_COLUMNS),
  [GOLD_EVENT_COUNTS_TABLE]: new Set<string>(GOLD_EVENT_COUNTS_COLUMNS),
  [GOLD_MONETIZATION_TABLE]: new Set<string>(GOLD_MONETIZATION_COLUMNS),
  [GOLD_VERSION_HEALTH_TABLE]: new Set<string>(GOLD_VERSION_HEALTH_COLUMNS),
  [RETENTION_TABLE]: new Set<string>(GOLD_RETENTION_COLUMNS),
};

describe('metric catalog', () => {
  for (const metric of Object.values(METRICS)) {
    describe(metric.id, () => {
      it('reads only columns that exist in the table it reads', () => {
        const known = tableColumns[metric.table];
        expect(known, metric.table).toBeDefined();
        for (const column of metric.columns) {
          expect(known?.has(column), column).toBe(true);
        }
      });

      it('mentions every column it declares, so the list cannot silently go stale', () => {
        const sql = metric.sql('db');
        for (const column of metric.columns) {
          expect(sql, column).toContain(column);
        }
      });

      it('always filters on the app and the date partition', () => {
        const sql = metric.sql('db');
        expect(sql).toContain('app_id = ?');
        if (metric.source === 'curated') {
          // DATE columns are compared to a cast of the string placeholder.
          expect(sql).toContain('BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)');
        } else {
          expect(sql).toContain('dt BETWEEN ? AND ?');
        }
      });

      it('ends with a LIMIT so the scan result is bounded', () => {
        expect(metric.sql('db')).toMatch(new RegExp(`LIMIT ${metric.maxRows + 1}\\s*$`));
      });

      it('never interpolates a value other than the database name', () => {
        // Only the database identifier is spliced in. Everything else is a bound `?`.
        const sql = metric.sql('db');
        expect(sql.match(/\?/g)?.length).toBe(3);
      });
    });
  }
});

describe('isMetricId', () => {
  it('accepts catalog ids and rejects everything else', () => {
    expect(isMetricId('daily_active_users')).toBe(true);
    expect(isMetricId('event_counts')).toBe(true);
    expect(isMetricId('curated_daily_active_users')).toBe(true);
    expect(isMetricId('curated_event_counts')).toBe(true);
    expect(isMetricId('curated_monetization')).toBe(true);
    expect(isMetricId('curated_version_health')).toBe(true);
    expect(isMetricId('cohort_retention')).toBe(true);
    expect(isMetricId('constructor')).toBe(false);
    expect(isMetricId('__proto__')).toBe(false);
    expect(isMetricId('drop table')).toBe(false);
  });
});
