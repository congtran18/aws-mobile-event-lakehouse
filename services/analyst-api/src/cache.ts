import type { Row } from './athena.js';

export interface CacheEntry {
  readonly rows: Row[];
  readonly expiresAt: number;
}

export interface QueryCacheOptions {
  /** Maximum cached query results before evicting the oldest entry. */
  readonly maxEntries?: number;
  readonly now?: () => number;
}

export type CacheResolution = {
  readonly rows: Row[];
  readonly status: 'HIT' | 'MISS' | 'COALESCED';
};

const DEFAULT_MAX_ENTRIES = 500;

/**
 * Bounded TTL cache with singleflight coalescing for identical concurrent Athena queries.
 *
 * Cache hits return before acquiring an Athena concurrency slot, protecting the account DML
 * quota when dashboards open concurrently. Concurrent identical misses share one Athena run.
 */
export class QueryCache {
  private readonly store = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<Row[]>>();
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: QueryCacheOptions = {}) {
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.now = options.now ?? (() => Date.now());
    if (!Number.isInteger(this.maxEntries) || this.maxEntries < 1) {
      throw new RangeError('maxEntries must be an integer of at least 1');
    }
  }

  static keyFor(metricId: string, appId: string, from: string, to: string): string {
    return `${metricId}\0${appId}\0${from}\0${to}`;
  }

  get(key: string): Row[] | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    // Refresh insertion order for LRU eviction.
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.rows;
  }

  set(key: string, rows: Row[], ttlMs: number): void {
    if (ttlMs <= 0) return;
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) this.store.delete(oldest);
    }
    this.store.set(key, { rows, expiresAt: this.now() + ttlMs });
  }

  /**
   * Resolves a query through cache -> in-flight coalescing -> loader.
   * Only the leader executes `load()`; concurrent followers await the same promise.
   */
  async resolve(key: string, ttlMs: number, load: () => Promise<Row[]>): Promise<CacheResolution> {
    if (ttlMs > 0) {
      const cached = this.get(key);
      if (cached !== undefined) {
        return { rows: cached, status: 'HIT' };
      }
    }

    const pending = this.inFlight.get(key);
    if (pending) {
      const rows = await pending;
      return { rows, status: 'COALESCED' };
    }

    const promise = (async () => {
      try {
        const rows = await load();
        this.set(key, rows, ttlMs);
        return rows;
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, promise);
    const rows = await promise;
    return { rows, status: 'MISS' };
  }

  get size(): number {
    return this.store.size;
  }
}
