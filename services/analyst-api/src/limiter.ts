/** Default number of Athena queries one pod runs at once. Chart and config use the same value. */
export const DEFAULT_MAX_CONCURRENT = 2;

/**
 * Caps the Athena queries one pod runs at the same time. The Athena DML quota is shared by
 * every pod in the account, so a burst must be turned away at once (503), not queued.
 * Queued requests would hold connections while the quota stays full, and the pod would look healthy
 * while every caller waits.
 */
export class ConcurrencyLimit {
  private active = 0;

  constructor(private readonly max: number) {
    if (!Number.isInteger(max) || max < 1) {
      throw new RangeError('max concurrency must be an integer of at least 1');
    }
  }

  /** Takes a slot if one is free. Returns false without waiting when the pod is full. */
  tryAcquire(): boolean {
    if (this.active >= this.max) return false;
    this.active += 1;
    return true;
  }

  /**
   * Gives a slot back. Every successful tryAcquire must be paired with exactly one release.
   * An extra release throws instead of clamping at zero: clamping would hide a double release,
   * and the count would then sit below the real in-flight queries, letting the pod exceed its cap.
   */
  release(): void {
    if (this.active === 0) {
      throw new RangeError('release called without a matching tryAcquire');
    }
    this.active -= 1;
  }

  get inFlight(): number {
    return this.active;
  }
}
