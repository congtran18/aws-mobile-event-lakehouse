import {
  type AppEvent,
  AppEventSchema,
  MAX_BATCH_EVENTS,
  MAX_EVENT_BYTES,
  SCHEMA_VERSION,
  serializedEventBytes,
} from '@mel/event-contract';
import { classifyStatus, retryDelayMs } from './status.js';

/** Fields the app supplies. The SDK adds `schema_version` and `event_id` itself. */
export type TrackInput = Omit<AppEvent, 'schema_version' | 'event_id' | 'properties'> & {
  readonly properties?: AppEvent['properties'];
};

/**
 * `invalid`: the event failed the contract, so it never entered the queue.
 * `queue_full`: an event was evicted, or refused, because the queue hit its limit.
 * `rejected`: the server refused this one event with a 4xx. Retrying the same bytes cannot help.
 * Events that fail only for transient reasons are not dropped. They stay queued for a later flush.
 */
export type DropReason = 'invalid' | 'queue_full' | 'rejected';

/**
 * Reported when an event leaves the queue without reaching the lake. It carries counts and
 * status codes only, never event contents, so it is safe to send to logs.
 */
export interface DropReport {
  readonly reason: DropReason;
  readonly count: number;
  readonly status: number | null;
}

/**
 * Optional synchronous persistence hook (e.g., SQLite, MMKV, or localStorage) so unsent
 * events survive app restarts. Storage failures never interrupt in-memory queuing or delivery.
 */
export interface EventStorage {
  load(): readonly unknown[];
  save(events: readonly AppEvent[]): void;
}

export interface EventQueueOptions {
  /** Base URL of the ingest API, without a trailing path. */
  readonly baseUrl: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
  readonly newId?: () => string;
  /** Events held in memory. Past this, the oldest unsent event is evicted, so memory stays bounded. */
  readonly maxQueued?: number;
  /** Attempts per request for transient failures, counting the first send. */
  readonly maxAttempts?: number;
  /** Upper bound for one HTTP request, so a hung connection cannot stall the queue forever. */
  readonly requestTimeoutMs?: number;
  readonly storage?: EventStorage;
  readonly onDrop?: (report: DropReport) => void;
}

/**
 * 413 (batch too large) and 422 (one event failed validation) can be fixed by splitting the batch.
 * Other 4xx codes describe the request itself, such as a wrong route or a blocked request. Splitting
 * those would only multiply the requests, so the whole batch is dropped instead.
 */
const SPLITTABLE_STATUS = new Set<number | null>([413, 422]);

const DEFAULT_MAX_QUEUED = 10_000;
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

/**
 * What one HTTP answer means for the events it carried. `deferred` covers every transient
 * failure: 408, 429, 5xx, a network error, or a timeout.
 */
type Post = {
  readonly outcome: 'accepted' | 'rejected' | 'deferred';
  readonly status: number | null;
  readonly retryAfter: string | null;
};

/** Result of sending one set of events. `deferred` lists the events that must stay queued. */
interface Settled {
  readonly accepted: number;
  readonly deferred: readonly AppEvent[];
}

/**
 * Holds events until the ingest API accepts them. The event_id is created once, when the event is
 * tracked, and sent unchanged on every retry, so the lake can dedupe a retry safely.
 */
export class EventQueue {
  private pending: AppEvent[] = [];
  private running: Promise<number> | undefined;
  /** Length of the front of `pending` that is being sent right now. Those events are never evicted. */
  private inFlightCount = 0;
  private readonly baseUrl: string;
  private readonly fetchImpl: (input: string, init?: RequestInit) => Promise<Response>;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly newId: () => string;
  private readonly maxQueued: number;
  private readonly maxAttempts: number;
  private readonly requestTimeoutMs: number;
  private readonly storage: EventStorage | undefined;
  private readonly onDrop: ((report: DropReport) => void) | undefined;

  constructor(options: EventQueueOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    // Call fetch through a wrapper. Passing it bare would make `this` the queue, and browsers
    // throw "Illegal invocation" when window.fetch is called with the wrong receiver.
    const fetchOption = options.fetch;
    this.fetchImpl = fetchOption
      ? (input, init) => fetchOption(input, init)
      : (input, init) => globalThis.fetch(input, init);
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.random = options.random ?? Math.random;
    this.newId = options.newId ?? (() => globalThis.crypto.randomUUID());
    this.maxQueued = options.maxQueued ?? DEFAULT_MAX_QUEUED;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.storage = options.storage;
    this.onDrop = options.onDrop;
    if (!Number.isInteger(this.maxQueued) || this.maxQueued < 1) {
      throw new RangeError('maxQueued must be an integer of at least 1');
    }
    if (!Number.isInteger(this.maxAttempts) || this.maxAttempts < 1) {
      throw new RangeError('maxAttempts must be an integer of at least 1');
    }
    if (this.storage) {
      this.pending = this.hydrate(this.storage);
    }
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  /**
   * Validates with the shared contract and the server's size limit, then queues the event.
   * Returns the new event_id, or null when the event was not queued.
   */
  track(input: TrackInput): string | null {
    const candidate = {
      ...input,
      schema_version: SCHEMA_VERSION,
      event_id: this.newId(),
      properties: input.properties ?? {},
    };
    const parsed = AppEventSchema.safeParse(candidate);
    if (!parsed.success || serializedEventBytes(parsed.data) > MAX_EVENT_BYTES) {
      this.report('invalid', 1, null);
      return null;
    }
    if (this.pending.length >= this.maxQueued) {
      if (this.pending.length === this.inFlightCount) {
        // Everything queued is being sent right now. Refuse the new event rather than evict one in flight.
        this.report('queue_full', 1, null);
        return null;
      }
      this.pending.splice(this.inFlightCount, 1);
      this.report('queue_full', 1, null);
    }
    this.pending.push(parsed.data);
    this.persist();
    return parsed.data.event_id;
  }

  /**
   * Sends queued events in batches of at most 100 and resolves with how many the API accepted.
   * A call made while a flush is running gets that same flush's promise, so the caller waits for
   * the real result instead of an early zero.
   */
  flush(): Promise<number> {
    this.running ??= this.drain().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async drain(): Promise<number> {
    let accepted = 0;
    while (this.pending.length > 0) {
      const batch = this.pending.slice(0, MAX_BATCH_EVENTS);
      this.inFlightCount = batch.length;
      let settled: Settled;
      try {
        settled = await this.deliverIsolating(batch);
      } finally {
        this.inFlightCount = 0;
      }
      accepted += settled.accepted;
      this.removeSent(batch, settled.deferred);
      // A transient failure means the network or server is not usable now. Keep the rest for a later flush.
      if (settled.deferred.length > 0) break;
    }
    return accepted;
  }

  /**
   * Sends one set of events. A 413 or 422 splits the set in half and sends each half, so one bad event
   * is cut off from the rest. Any other refusal drops the whole set and reports its size. A single event
   * that is still refused is reported and dropped. The split costs about two requests per bad event,
   * and it is bounded by the batch size.
   */
  private async deliverIsolating(batch: readonly AppEvent[]): Promise<Settled> {
    const post = await this.deliver(batch);
    if (post.outcome === 'accepted') return { accepted: batch.length, deferred: [] };
    if (post.outcome === 'deferred') return { accepted: 0, deferred: batch };
    if (batch.length === 1 || !SPLITTABLE_STATUS.has(post.status)) {
      this.report('rejected', batch.length, post.status);
      return { accepted: 0, deferred: [] };
    }
    const middle = Math.ceil(batch.length / 2);
    const left = await this.deliverIsolating(batch.slice(0, middle));
    // The left half hit a transient failure, so the link or server is not usable now. Keep the right
    // half queued instead of spending another full retry budget on it.
    if (left.deferred.length > 0) {
      return { accepted: left.accepted, deferred: [...left.deferred, ...batch.slice(middle)] };
    }
    const right = await this.deliverIsolating(batch.slice(middle));
    return {
      accepted: left.accepted + right.accepted,
      deferred: [...left.deferred, ...right.deferred],
    };
  }

  /** Retries transient failures with backoff. Returns the last answer if the attempts run out. */
  private async deliver(batch: readonly AppEvent[]): Promise<Post> {
    let post = await this.post(batch);
    // attempt counts the sends already made. Stop once the budget is spent or the answer is final.
    for (let attempt = 1; post.outcome === 'deferred' && attempt < this.maxAttempts; attempt++) {
      await this.sleep(retryDelayMs(attempt - 1, post.retryAfter, this.random));
      post = await this.post(batch);
    }
    return post;
  }

  private async post(batch: readonly AppEvent[]): Promise<Post> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/v1/events/batch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ events: batch }),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch {
      // A network error or timeout says nothing about the payload, so it is deferred, not rejected.
      return { outcome: 'deferred', status: null, retryAfter: null };
    }
    // Read the body so the connection can be reused. The answer carries nothing the SDK needs.
    await response.arrayBuffer().catch(() => undefined);
    const outcome = classifyStatus(response.status);
    return {
      outcome: outcome === 'accepted' ? 'accepted' : outcome === 'retry' ? 'deferred' : 'rejected',
      status: response.status,
      retryAfter: response.headers.get('retry-after'),
    };
  }

  /**
   * Removes the batch from the queue, except the events that must stay. Matching is by object
   * identity, not event_id, so a caller-supplied newId that repeats an id cannot remove the wrong event.
   */
  private removeSent(batch: readonly AppEvent[], deferred: readonly AppEvent[]): void {
    const keep = new Set(deferred);
    const done = new Set(batch.filter((event) => !keep.has(event)));
    if (done.size === 0) return;
    this.pending = this.pending.filter((event) => !done.has(event));
    this.persist();
  }

  private hydrate(storage: EventStorage): AppEvent[] {
    let raw: readonly unknown[];
    try {
      raw = storage.load();
    } catch {
      return [];
    }
    const valid: AppEvent[] = [];
    for (const item of raw) {
      const parsed = AppEventSchema.safeParse(item);
      if (parsed.success && serializedEventBytes(parsed.data) <= MAX_EVENT_BYTES) {
        valid.push(parsed.data);
      }
    }
    return valid.slice(-this.maxQueued);
  }

  private persist(): void {
    if (!this.storage) return;
    try {
      this.storage.save([...this.pending]);
    } catch {
      // Persistence errors must not disrupt in-memory queuing or delivery.
    }
  }

  /**
   * A callback that throws must not stop delivery or leave the queue half-updated. The queue is
   * already consistent by the time a report is made, so the error is contained here.
   */
  private report(reason: DropReason, count: number, status: number | null): void {
    try {
      this.onDrop?.({ reason, count, status });
    } catch {
      // Reporting is best effort. The queue state does not depend on it.
    }
  }
}
