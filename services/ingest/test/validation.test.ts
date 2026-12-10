import { describe, expect, it } from 'vitest';
import { findFutureSkew, isWithinFutureSkew, MAX_FUTURE_SKEW_MS } from '../src/validation.js';

const NOW = new Date('2026-06-01T00:00:00.000Z');

describe('isWithinFutureSkew', () => {
  it('allows an event exactly 24 hours ahead', () => {
    expect(isWithinFutureSkew(new Date(NOW.getTime() + MAX_FUTURE_SKEW_MS), NOW)).toBe(true);
  });

  it('rejects an event one millisecond past 24 hours ahead', () => {
    expect(isWithinFutureSkew(new Date(NOW.getTime() + MAX_FUTURE_SKEW_MS + 1), NOW)).toBe(false);
  });

  it('allows any past timestamp, because phones send queued events late', () => {
    expect(isWithinFutureSkew(new Date('2020-01-01T00:00:00Z'), NOW)).toBe(true);
  });
});

describe('findFutureSkew', () => {
  it('returns -1 when every timestamp is acceptable', () => {
    expect(findFutureSkew(['2026-05-31T00:00:00Z', '2026-06-01T00:00:00Z'], NOW)).toBe(-1);
  });

  it('returns the index of the first offending timestamp', () => {
    const values = ['2026-05-31T00:00:00Z', '2026-06-05T00:00:00Z', '2026-06-09T00:00:00Z'];

    expect(findFutureSkew(values, NOW)).toBe(1);
  });
});
