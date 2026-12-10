import { describe, expect, it } from 'vitest';
import {
  BASE_DELAY_MS,
  classifyStatus,
  MAX_DELAY_MS,
  parseRetryAfter,
  retryDelayMs,
} from '../src/status.js';

describe('classifyStatus', () => {
  it.each([
    [202, 'accepted'],
    [200, 'accepted'],
    [408, 'retry'],
    [429, 'retry'],
    [500, 'retry'],
    [503, 'retry'],
    [400, 'drop'],
    [413, 'drop'],
    [422, 'drop'],
  ] as const)('maps status %i to %s', (status, outcome) => {
    expect(classifyStatus(status)).toBe(outcome);
  });
});

describe('parseRetryAfter', () => {
  it('reads a whole number of seconds', () => {
    expect(parseRetryAfter('5')).toBe(5_000);
  });

  it('returns 0 for a missing, negative, fractional, or date value, so the caller backs off on its own', () => {
    expect(parseRetryAfter(null)).toBe(0);
    expect(parseRetryAfter('-1')).toBe(0);
    expect(parseRetryAfter('1.5')).toBe(0);
    expect(parseRetryAfter('Wed, 21 Oct 2026 07:28:00 GMT')).toBe(0);
  });

  it('caps the server hint at the maximum delay', () => {
    expect(parseRetryAfter('3600')).toBe(MAX_DELAY_MS);
  });
});

describe('retryDelayMs', () => {
  it('grows with each attempt, scaled by the jitter value', () => {
    expect(retryDelayMs(0, null, () => 0.5)).toBe(BASE_DELAY_MS * 0.5);
    expect(retryDelayMs(1, null, () => 0.5)).toBe(BASE_DELAY_MS * 2 * 0.5);
    expect(retryDelayMs(2, null, () => 0.5)).toBe(BASE_DELAY_MS * 4 * 0.5);
  });

  it('never exceeds the maximum delay, however many attempts have passed', () => {
    expect(retryDelayMs(20, null, () => 0.999_999)).toBeLessThanOrEqual(MAX_DELAY_MS);
  });

  it('waits at least as long as the server asked', () => {
    // Jitter gives 0 here, but the server's Retry-After of 2 seconds still applies.
    expect(retryDelayMs(0, '2', () => 0)).toBe(2_000);
  });

  it('uses the jittered delay when it is longer than the server hint', () => {
    // Attempt 3 has a ceiling of 8,000 ms. A jitter of 0.999 gives floor(7,992), well above the 1 s hint.
    expect(retryDelayMs(3, '1', () => 0.999)).toBe(7_992);
  });
});
