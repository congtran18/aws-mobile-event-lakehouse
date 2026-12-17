import { describe, expect, it, vi } from 'vitest';
import { QueryCache } from '../src/cache.js';

describe('QueryCache', () => {
  it('validates maxEntries', () => {
    expect(() => new QueryCache({ maxEntries: 0 })).toThrow(RangeError);
    expect(() => new QueryCache({ maxEntries: 1.5 })).toThrow(RangeError);
  });

  it('serves fresh hits and expires stale entries', async () => {
    let clock = 1_000;
    const cache = new QueryCache({ now: () => clock });
    const key = QueryCache.keyFor('daily_active_users', 'app_a', '2026-12-01', '2026-12-02');
    const loader = vi.fn(async () => [{ day: '2026-12-01', active_users: '5' }]);

    const first = await cache.resolve(key, 10_000, loader);
    expect(first.status).toBe('MISS');
    expect(first.rows).toEqual([{ day: '2026-12-01', active_users: '5' }]);

    clock += 5_000;
    const second = await cache.resolve(key, 10_000, loader);
    expect(second.status).toBe('HIT');
    expect(loader).toHaveBeenCalledTimes(1);

    clock += 6_000;
    const third = await cache.resolve(key, 10_000, loader);
    expect(third.status).toBe('MISS');
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('evicts the least recently used entry when capacity is reached', () => {
    const cache = new QueryCache({ maxEntries: 2 });
    cache.set('k1', [{ a: '1' }], 10_000);
    cache.set('k2', [{ a: '2' }], 10_000);
    // Touch k1 so k2 becomes least recently used.
    expect(cache.get('k1')).toEqual([{ a: '1' }]);
    cache.set('k3', [{ a: '3' }], 10_000);

    expect(cache.size).toBe(2);
    expect(cache.get('k1')).toEqual([{ a: '1' }]);
    expect(cache.get('k2')).toBeUndefined();
    expect(cache.get('k3')).toEqual([{ a: '3' }]);
  });

  it('coalesces concurrent identical misses into one loader call', async () => {
    let finish!: (rows: { day: string }[]) => void;
    const loader = vi.fn(
      () =>
        new Promise<{ day: string }[]>((resolve) => {
          finish = resolve;
        }),
    );
    const cache = new QueryCache();
    const key = QueryCache.keyFor('curated_monetization', 'app_a', '2026-12-01', '2026-12-02');

    const first = cache.resolve(key, 60_000, loader);
    const second = cache.resolve(key, 60_000, loader);
    expect(loader).toHaveBeenCalledTimes(1);

    finish([{ day: '2026-12-01' }]);
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.status).toBe('MISS');
    expect(r2.status).toBe('COALESCED');
    expect(r2.rows).toEqual([{ day: '2026-12-01' }]);
  });

  it('does not cache when ttlMs is 0 and cleans up failed in-flight entries', async () => {
    const cache = new QueryCache();
    const key = QueryCache.keyFor('daily_active_users', 'app_a', '2026-12-01', '2026-12-01');
    const loader = vi
      .fn<() => Promise<{ day: string }[]>>()
      .mockRejectedValueOnce(new Error('athena error'))
      .mockResolvedValueOnce([{ day: '2026-12-01' }]);

    await expect(cache.resolve(key, 0, loader)).rejects.toThrow('athena error');
    const retry = await cache.resolve(key, 0, loader);
    expect(retry.status).toBe('MISS');
    expect(cache.size).toBe(0);
  });
});
