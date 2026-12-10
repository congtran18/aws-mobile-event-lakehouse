import { describe, expect, it } from 'vitest';
import { ConcurrencyLimit, DEFAULT_MAX_CONCURRENT } from '../src/limiter.js';

describe('ConcurrencyLimit', () => {
  it('hands out slots up to the maximum and then refuses without waiting', () => {
    const limit = new ConcurrencyLimit(2);

    expect(limit.tryAcquire()).toBe(true);
    expect(limit.tryAcquire()).toBe(true);
    expect(limit.tryAcquire()).toBe(false);
    expect(limit.inFlight).toBe(2);
  });

  it('frees a slot on release, so the next caller gets in', () => {
    const limit = new ConcurrencyLimit(1);
    expect(limit.tryAcquire()).toBe(true);
    expect(limit.tryAcquire()).toBe(false);

    limit.release();

    expect(limit.inFlight).toBe(0);
    expect(limit.tryAcquire()).toBe(true);
  });

  it('throws on a release with no matching acquire, so a double release cannot exceed the cap', () => {
    const limit = new ConcurrencyLimit(1);

    expect(() => limit.release()).toThrow(RangeError);
    expect(limit.inFlight).toBe(0);
    expect(limit.tryAcquire()).toBe(true);
    expect(limit.tryAcquire()).toBe(false);
  });

  it('throws on a second release of one acquire, and keeps the count correct', () => {
    const limit = new ConcurrencyLimit(1);
    expect(limit.tryAcquire()).toBe(true);

    limit.release();
    expect(() => limit.release()).toThrow(RangeError);
    expect(limit.inFlight).toBe(0);
  });

  it.each([0, -1, 1.5, Number.NaN])('rejects a maximum of %s at construction', (max) => {
    expect(() => new ConcurrencyLimit(max)).toThrow(RangeError);
  });

  it('defaults the chart and config to a small per-pod cap', () => {
    expect(DEFAULT_MAX_CONCURRENT).toBe(2);
  });
});
