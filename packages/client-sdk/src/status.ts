/** What the client does with a batch after one HTTP answer from the ingest API. */
export type Outcome = 'accepted' | 'retry' | 'drop';

/**
 * Maps an HTTP status to an action. 2xx means accepted. 408, 429 and 5xx mean the server is busy
 * or failed, and the same bytes may succeed later. Every other 4xx means this request will not succeed
 * unchanged. Resending identical bytes cannot change that, so the batch is dropped and reported. The queue
 * may split a 413 or 422 batch first, to isolate one bad event (see queue.ts).
 */
export function classifyStatus(status: number): Outcome {
  if (status >= 200 && status < 300) return 'accepted';
  if (status === 408 || status === 429 || status >= 500) return 'retry';
  return 'drop';
}

export const BASE_DELAY_MS = 1_000;
export const MAX_DELAY_MS = 60_000;

/**
 * Retry-After as a number of seconds, in milliseconds. A date form, a negative value, or a
 * fraction returns 0, so the caller falls back to its own backoff.
 */
export function parseRetryAfter(value: string | null): number {
  if (value === null) return 0;
  const seconds = Number(value);
  if (!Number.isInteger(seconds) || seconds < 0) return 0;
  return Math.min(MAX_DELAY_MS, seconds * 1_000);
}

/**
 * Pause before the next attempt. Full jitter spreads retries from many devices, so a fleet
 * does not come back at the same moment. A Retry-After from the server wins when it is larger.
 * `random` is injected so tests get exact delays.
 */
export function retryDelayMs(
  attempt: number,
  retryAfter: string | null,
  random: () => number = Math.random,
): number {
  const ceiling = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** attempt);
  const jittered = Math.floor(random() * ceiling);
  return Math.max(jittered, parseRetryAfter(retryAfter));
}
