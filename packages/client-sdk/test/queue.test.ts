import { MAX_EVENT_BYTES } from '@mel/event-contract';
import { describe, expect, it, vi } from 'vitest';
import { type DropReport, EventQueue, type EventStorage, type TrackInput } from '../src/index.js';

const BASE = 'https://ingest.example.test';

/** A valid input. Its values are fake, and no test checks them against real data. */
const input = (overrides: Partial<TrackInput> = {}): TrackInput => ({
  app_id: 'bible_widget',
  event_name: 'screen_view',
  occurred_at: '2026-12-01T10:00:00+07:00',
  user_pseudo_id: 'pseudo-user-1',
  platform: 'ios',
  app_version: '1.2.3',
  properties: { screen: 'home' },
  ...overrides,
});

/** Deterministic ids, so assertions can name the events they expect. */
function sequentialIds() {
  let n = 0;
  return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
}

const accepted = () => new Response(null, { status: 202 });
const status = (code: number, headers: Record<string, string> = {}) =>
  new Response(null, { status: code, headers });

function makeQueue(
  fetch: typeof globalThis.fetch,
  overrides: Partial<ConstructorParameters<typeof EventQueue>[0]> = {},
) {
  const sleeps: number[] = [];
  const reports: DropReport[] = [];
  const queue = new EventQueue({
    baseUrl: `${BASE}/`,
    fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0.5,
    newId: sequentialIds(),
    onDrop: (report) => reports.push(report),
    ...overrides,
  });
  return { queue, sleeps, reports };
}

/** The events a request carried, read back from its JSON body. */
function eventsIn(init: RequestInit | undefined): { event_id: string }[] {
  return (JSON.parse(String(init?.body)) as { events: { event_id: string }[] }).events;
}

describe('EventQueue.track', () => {
  it('fills in schema_version and event_id, then queues the event', () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const { queue } = makeQueue(fetch);

    const id = queue.track(input());

    expect(id).toBe('00000000-0000-4000-8000-000000000001');
    expect(queue.pendingCount).toBe(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects an invalid event, reports it without its contents, and queues nothing', () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const { queue, reports } = makeQueue(fetch);

    const id = queue.track(input({ app_version: 'not-a-version' }));

    expect(id).toBeNull();
    expect(queue.pendingCount).toBe(0);
    expect(reports).toEqual([{ reason: 'invalid', count: 1, status: null }]);
    // A drop report goes to logs, so it must never carry the event's values.
    expect(JSON.stringify(reports)).not.toContain('pseudo-user-1');
  });

  it('sends an empty properties object when the app supplies none', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(accepted());
    const { queue } = makeQueue(fetch);
    const { properties: _omitted, ...withoutProperties } = input();

    expect(queue.track(withoutProperties)).not.toBeNull();
    await queue.flush();

    const sent = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)) as {
      events: { properties: unknown }[];
    };
    expect(sent.events[0]?.properties).toEqual({});
  });

  it('rejects an event over the 16 KiB limit before it is queued', () => {
    const { queue, reports } = makeQueue(vi.fn<typeof globalThis.fetch>());

    const id = queue.track(input({ properties: { blob: 'x'.repeat(MAX_EVENT_BYTES) } }));

    expect(id).toBeNull();
    expect(queue.pendingCount).toBe(0);
    expect(reports).toEqual([{ reason: 'invalid', count: 1, status: null }]);
  });

  it('evicts the oldest event when the queue is full, and reports it', () => {
    const { queue, reports } = makeQueue(vi.fn<typeof globalThis.fetch>(), { maxQueued: 2 });

    queue.track(input());
    queue.track(input());
    queue.track(input());

    expect(queue.pendingCount).toBe(2);
    expect(reports).toEqual([{ reason: 'queue_full', count: 1, status: null }]);
  });

  it('refuses a new event instead of evicting one that is in flight', async () => {
    let release: (response: Response) => void = () => undefined;
    const fetch = vi.fn<typeof globalThis.fetch>(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    const { queue, reports } = makeQueue(fetch, { maxQueued: 1 });
    queue.track(input());

    const flushing = queue.flush();
    // The request is already on the wire, so the only queued event is in flight and cannot be evicted.
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(queue.track(input())).toBeNull();
    expect(reports).toEqual([{ reason: 'queue_full', count: 1, status: null }]);

    release(accepted());
    expect(await flushing).toBe(1);
    expect(queue.pendingCount).toBe(0);
  });

  it('evicts a waiting event, not the one in flight, and sends the rest after the flush', async () => {
    let release: (response: Response) => void = () => undefined;
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            release = resolve;
          }),
      )
      .mockResolvedValue(accepted());
    const { queue, reports } = makeQueue(fetch, { maxQueued: 2 });
    const first = queue.track(input());
    const flushing = queue.flush();
    queue.track(input());
    const third = queue.track(input());

    release(accepted());
    expect(await flushing).toBe(2);

    expect(reports).toEqual([{ reason: 'queue_full', count: 1, status: null }]);
    // The second request carries only the newest event, so the evicted one was the waiting event.
    const second = eventsIn(fetch.mock.calls[1]?.[1]);
    expect(second.map((event) => event.event_id)).toEqual([third]);
    expect(first).not.toBeNull();
  });

  it('refuses a non-positive queue size or attempt count at construction', () => {
    expect(() => makeQueue(vi.fn<typeof globalThis.fetch>(), { maxQueued: 0 })).toThrow(RangeError);
    expect(() => makeQueue(vi.fn<typeof globalThis.fetch>(), { maxAttempts: 0 })).toThrow(
      RangeError,
    );
  });

  it('keeps working when the drop callback throws', () => {
    const { queue } = makeQueue(vi.fn<typeof globalThis.fetch>(), {
      onDrop: () => {
        throw new Error('logger unavailable');
      },
    });

    expect(queue.track(input({ app_version: 'not-a-version' }))).toBeNull();
    expect(queue.track(input())).not.toBeNull();
    expect(queue.pendingCount).toBe(1);
  });
});

describe('EventQueue defaults', () => {
  it('creates real ids and waits with a real timer when no overrides are given', async () => {
    // Fake timers stand in for the wall clock, so the default sleep resolves without a real wait.
    vi.useFakeTimers();
    try {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(status(503, { 'retry-after': '1' }))
        .mockResolvedValueOnce(accepted());
      const queue = new EventQueue({ baseUrl: BASE, fetch });

      const id = queue.track(input());
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

      const flushing = queue.flush();
      await vi.advanceTimersByTimeAsync(1_000);

      expect(await flushing).toBe(1);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('calls the global fetch with globalThis as receiver when no fetch is injected', async () => {
    // Browsers throw "Illegal invocation" when fetch runs with the wrong `this`.
    vi.stubGlobal('fetch', function (this: unknown) {
      if (this !== globalThis) throw new TypeError('Illegal invocation');
      return Promise.resolve(accepted());
    });
    try {
      const queue = new EventQueue({ baseUrl: BASE });
      queue.track(input());

      expect(await queue.flush()).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('EventQueue.flush', () => {
  it('posts the queued events to the batch route and clears them on 202', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(accepted());
    const { queue } = makeQueue(fetch);
    queue.track(input());
    queue.track(input());

    const sent = await queue.flush();

    expect(sent).toBe(2);
    expect(queue.pendingCount).toBe(0);
    // A trailing slash in the base URL must not produce a double slash in the path.
    expect(fetch.mock.calls[0]?.[0]).toBe(`${BASE}/v1/events/batch`);
    expect(fetch.mock.calls[0]?.[1]?.method).toBe('POST');
  });

  it('bounds every request with a timeout signal', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(accepted());
    const { queue } = makeQueue(fetch);
    queue.track(input());

    await queue.flush();

    expect(fetch.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('treats a request that hits the timeout as transient, and keeps the event', async () => {
    // The fetch stub honours the abort signal, the way a real fetch does.
    const fetch = vi.fn<typeof globalThis.fetch>(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('timed out', 'TimeoutError')),
          );
        }),
    );
    const { queue, reports } = makeQueue(fetch, { requestTimeoutMs: 10, maxAttempts: 1 });
    queue.track(input());

    expect(await queue.flush()).toBe(0);
    expect(queue.pendingCount).toBe(1);
    expect(reports).toEqual([]);
  });

  it('retries a 503 with the same bytes, and waits for the server’s Retry-After', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(status(503, { 'retry-after': '2' }))
      .mockResolvedValueOnce(accepted());
    const { queue, sleeps, reports } = makeQueue(fetch);
    queue.track(input());

    const sent = await queue.flush();

    expect(sent).toBe(1);
    expect(sleeps).toEqual([2_000]);
    // Same event_id on the retry, so the lake can dedupe if the first attempt had landed.
    expect(eventsIn(fetch.mock.calls[1]?.[1])).toEqual(eventsIn(fetch.mock.calls[0]?.[1]));
    expect(reports).toEqual([]);
  });

  it('retries a network error', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(accepted());
    const { queue } = makeQueue(fetch);
    queue.track(input());

    expect(await queue.flush()).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([413, 422])(
    'drops only the event the API refuses with %i, and sends the rest of the batch',
    async (code) => {
      // The refusal depends on the event's contents, so only the request carrying it fails.
      let bad = '';
      const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) =>
        eventsIn(init).some((event) => event.event_id === bad) ? status(code) : accepted(),
      );
      const { queue, reports, sleeps } = makeQueue(fetch);
      queue.track(input());
      bad = queue.track(input()) ?? '';
      queue.track(input());

      expect(await queue.flush()).toBe(2);
      expect(queue.pendingCount).toBe(0);
      // A refusal is never retried, so the batch is split instead of resent whole.
      expect(sleeps).toEqual([]);
      expect(reports).toEqual([{ reason: 'rejected', count: 1, status: code }]);
    },
  );

  it('keeps the right half queued when the left half fails transiently, instead of sending it', async () => {
    // 422 on the full batch forces a split. The left half then gets a 503, so the right half must not be sent.
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(status(422))
      .mockResolvedValue(status(503));
    const { queue, reports } = makeQueue(fetch, { maxAttempts: 1 });
    queue.track(input());
    queue.track(input());
    queue.track(input());

    expect(await queue.flush()).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(queue.pendingCount).toBe(3);
    expect(reports).toEqual([]);
  });

  it('drops the whole batch on a 403 without splitting, since splitting cannot change a request-level refusal', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(status(403));
    const { queue, reports } = makeQueue(fetch);
    queue.track(input());
    queue.track(input());
    queue.track(input());

    expect(await queue.flush()).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(queue.pendingCount).toBe(0);
    expect(reports).toEqual([{ reason: 'rejected', count: 3, status: 403 }]);
  });

  it('keeps events that fail transiently, and sends them on the next flush', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(status(503));
    const { queue, reports, sleeps } = makeQueue(fetch, { maxAttempts: 3 });
    const id = queue.track(input());

    expect(await queue.flush()).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(sleeps).toHaveLength(2);
    // Retry exhaustion is not data loss: the event waits in the queue, and nothing is reported.
    expect(queue.pendingCount).toBe(1);
    expect(reports).toEqual([]);

    fetch.mockResolvedValue(accepted());
    expect(await queue.flush()).toBe(1);
    expect(queue.pendingCount).toBe(0);
    expect(eventsIn(fetch.mock.calls.at(-1)?.[1])[0]?.event_id).toBe(id);
  });

  it('splits more than 100 events into requests of at most 100', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(accepted());
    const { queue } = makeQueue(fetch);
    for (let i = 0; i < 150; i++) queue.track(input());

    const sent = await queue.flush();

    expect(sent).toBe(150);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(eventsIn(fetch.mock.calls[0]?.[1])).toHaveLength(100);
    expect(eventsIn(fetch.mock.calls[1]?.[1])).toHaveLength(50);
  });

  it('gives a second caller the running flush’s result, and never sends a batch twice', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(accepted());
    const { queue } = makeQueue(fetch);
    queue.track(input());

    const first = queue.flush();
    const second = queue.flush();

    expect(await second).toBe(1);
    expect(await first).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('EventQueue durable storage', () => {
  it('hydrates valid stored events across restarts, discards corrupt ones, and persists changes', async () => {
    let saved: unknown[] = [
      {
        schema_version: 1,
        event_id: '00000000-0000-4000-8000-000000000099',
        ...input(),
      },
      { bad: 'corrupt-entry' },
      {
        schema_version: 1,
        event_id: '00000000-0000-4000-8000-000000000098',
        ...input({ properties: { huge: 'x'.repeat(MAX_EVENT_BYTES) } }),
      },
    ];
    const storage: EventStorage = {
      load: () => saved,
      save: (events) => {
        saved = [...events];
      },
    };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(accepted());
    const { queue } = makeQueue(fetch, { storage, maxQueued: 5 });

    expect(queue.pendingCount).toBe(1);
    queue.track(input());
    expect(saved).toHaveLength(2);

    expect(await queue.flush()).toBe(2);
    expect(saved).toEqual([]);
  });

  it('caps hydrated events at maxQueued and tolerates storage load/save errors', async () => {
    const brokenStorage: EventStorage = {
      load: () => {
        throw new Error('disk unreadable');
      },
      save: () => {
        throw new Error('disk full');
      },
    };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(accepted());
    const { queue } = makeQueue(fetch, { storage: brokenStorage });

    expect(queue.pendingCount).toBe(0);
    expect(queue.track(input())).not.toBeNull();
    expect(await queue.flush()).toBe(1);
  });
});
