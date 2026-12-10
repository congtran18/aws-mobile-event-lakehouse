/** Events stamped more than this far into the future are rejected as clock errors. */
export const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

/**
 * True when the device clock is not more than MAX_FUTURE_SKEW_MS ahead of the
 * server. Past timestamps are allowed: phones queue events offline and send them later.
 */
export function isWithinFutureSkew(occurredAt: Date, receivedAt: Date): boolean {
  return occurredAt.getTime() - receivedAt.getTime() <= MAX_FUTURE_SKEW_MS;
}

/** Index of the first event whose timestamp is too far ahead, or -1 when all are fine. */
export function findFutureSkew(occurredAtValues: readonly string[], receivedAt: Date): number {
  return occurredAtValues.findIndex((value) => !isWithinFutureSkew(new Date(value), receivedAt));
}
