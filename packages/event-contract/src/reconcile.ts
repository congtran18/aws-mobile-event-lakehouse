/** Event count for one app on one partition day, from either side of the pipeline. */
export interface DailyCount {
  readonly app_id: string;
  readonly dt: string;
  readonly count: number;
}

/** One app and day where the lake holds fewer events than ingest accepted. */
export interface LossFinding {
  readonly app_id: string;
  readonly dt: string;
  readonly accepted: number;
  readonly landed: number;
  readonly lost: number;
  /** lost / accepted, between 0 and 1. */
  readonly lossRatio: number;
}

/** Default threshold: alert when more than 0.1% of accepted events are missing from the lake. */
export const DEFAULT_MAX_LOSS_RATIO = 0.001;

const keyOf = (row: DailyCount): string => JSON.stringify([row.app_id, row.dt]);

function indexCounts(rows: readonly DailyCount[], side: string): Map<string, number> {
  const index = new Map<string, number>();
  for (const row of rows) {
    if (!Number.isInteger(row.count) || row.count < 0) {
      throw new RangeError(
        `${side} count must be a non-negative integer for ${row.app_id} ${row.dt}`,
      );
    }
    const key = keyOf(row);
    // A duplicate key would silently add two counts together. Refuse it, so the caller fixes the query.
    if (index.has(key)) {
      throw new RangeError(`${side} has two rows for ${row.app_id} ${row.dt}`);
    }
    index.set(key, row.count);
  }
  return index;
}

/**
 * Compares what ingest accepted with what the lake holds, per app and day.
 *
 * Only shortfalls are reported. The lake may hold more than accepted, because client retries
 * and Firehose are at-least-once. That surplus is removed at query time by event_id (ADR 0008),
 * so it is not a loss. A shortfall means events were accepted with a 202 and never reached the lake.
 *
 * Callers must pass `landed` as COUNT(DISTINCT event_id) per app and day, never a raw row count.
 * A raw count includes the retry duplicates, and those can offset missing events, so a real loss
 * reads as zero.
 */
export function findLoss(
  accepted: readonly DailyCount[],
  landed: readonly DailyCount[],
  maxLossRatio: number = DEFAULT_MAX_LOSS_RATIO,
): LossFinding[] {
  if (!(maxLossRatio >= 0 && maxLossRatio <= 1)) {
    throw new RangeError('maxLossRatio must be between 0 and 1');
  }
  const acceptedIndex = indexCounts(accepted, 'accepted');
  const landedIndex = indexCounts(landed, 'landed');

  const findings: LossFinding[] = [];
  for (const row of accepted) {
    const acceptedCount = acceptedIndex.get(keyOf(row)) ?? 0;
    const landedCount = landedIndex.get(keyOf(row)) ?? 0;
    const lost = acceptedCount - landedCount;
    if (lost <= 0 || acceptedCount === 0) continue;
    const lossRatio = lost / acceptedCount;
    if (lossRatio > maxLossRatio) {
      findings.push({
        app_id: row.app_id,
        dt: row.dt,
        accepted: acceptedCount,
        landed: landedCount,
        lost,
        lossRatio,
      });
    }
  }
  return findings.sort((a, b) =>
    a.app_id === b.app_id ? a.dt.localeCompare(b.dt) : a.app_id.localeCompare(b.app_id),
  );
}
