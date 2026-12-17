import { gzipSync } from 'node:zlib';
import { MAX_BATCH_EVENTS, MAX_EVENT_BYTES } from '@mel/event-contract';
import { describe, expect, it } from 'vitest';
import { createIngestHandler } from '../src/handler.js';
import { MAX_BATCH_BODY_BYTES } from '../src/limits.js';
import {
  apiEvent,
  BATCH,
  eventAt,
  fakeLogger,
  fakeSink,
  RECEIVED_AT,
  validEvent,
} from './support.js';

function setup(options: { sinkFails?: boolean } = {}) {
  const sink = fakeSink(
    options.sinkFails ? async () => Promise.reject(new Error('Firehose throttled')) : undefined,
  );
  const logger = fakeLogger();
  const handler = createIngestHandler({ sink: sink.sink, logger, now: () => RECEIVED_AT });
  return { handler, sink, logger };
}

const json = (body: unknown) => JSON.stringify(body);

/** Parses the NDJSON lines a call wrote, flattened across records. */
function linesWritten(records: readonly string[]) {
  return records.flatMap((record) =>
    record
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>),
  );
}

describe('POST /v1/events (single event)', () => {
  it('accepts a valid event, enriches it, and writes one newline-terminated record', async () => {
    const { handler, sink } = setup();

    const res = await handler(apiEvent(json(validEvent)));

    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body as string)).toEqual({
      event_id: validEvent.event_id,
      status: 'accepted',
    });
    expect(sink.writeRecords).toHaveBeenCalledTimes(1);
    const [records] = sink.writeRecords.mock.calls[0] ?? [];
    expect(records).toHaveLength(1);
    expect(records?.[0]?.endsWith('\n')).toBe(true);
    const [line] = linesWritten(records ?? []);
    expect(line).toMatchObject({
      ...validEvent,
      received_at: '2026-06-01T03:00:00.000Z',
      ingest_version: '1.0.0',
    });
  });

  it('decodes base64 bodies before validation', async () => {
    const { handler, sink } = setup();
    const encoded = Buffer.from(json(validEvent)).toString('base64');

    const res = await handler(apiEvent(encoded, { isBase64Encoded: true }));

    expect(res.statusCode).toBe(202);
    expect(sink.writeRecords).toHaveBeenCalledTimes(1);
  });

  it('rejects an empty or missing body with 400', async () => {
    const { handler, sink } = setup();

    expect((await handler(apiEvent(null))).statusCode).toBe(400);
    expect((await handler(apiEvent(''))).statusCode).toBe(400);
    expect(sink.writeRecords).not.toHaveBeenCalled();
  });

  it('rejects a body over the single-event cap with 413 before parsing it', async () => {
    const { handler, sink } = setup();
    // Not valid JSON. A 413 proves the size check ran before the parser.
    const huge = `{"pad":"${'x'.repeat(17 * 1024)}"`;

    const res = await handler(apiEvent(huge));

    expect(res.statusCode).toBe(413);
    expect(JSON.parse(res.body as string)).toMatchObject({ error: 'payload_too_large' });
    expect(sink.writeRecords).not.toHaveBeenCalled();
  });

  it('rejects malformed JSON with 400', async () => {
    const { handler } = setup();

    const res = await handler(apiEvent('{"event_id": '));

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body as string)).toEqual({ error: 'invalid_json' });
  });

  it('returns 422 with field paths but without echoing submitted values', async () => {
    const { handler, sink } = setup();
    const secret = 'pseudonym-that-must-not-leak';

    const res = await handler(
      apiEvent(json({ ...validEvent, event_id: 'bad', user_pseudo_id: secret })),
    );

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body as string) as { issues: { path: string }[] };
    expect(body.issues.map((issue) => issue.path)).toContain('event_id');
    expect(res.body).not.toContain(secret);
    expect(sink.writeRecords).not.toHaveBeenCalled();
  });

  it('rejects timestamps more than 24 hours in the future', async () => {
    const { handler, sink } = setup();
    const tooFar = { ...validEvent, occurred_at: '2026-06-02T03:00:01.000Z' };

    const res = await handler(apiEvent(json(tooFar)));

    expect(res.statusCode).toBe(422);
    expect(res.body).toContain('too_far_in_future');
    expect(sink.writeRecords).not.toHaveBeenCalled();
  });

  it('returns 503 with Retry-After when the sink fails, and logs no payload', async () => {
    const { handler, logger } = setup({ sinkFails: true });

    const res = await handler(apiEvent(json(validEvent)));

    expect(res.statusCode).toBe(503);
    expect(res.headers?.['retry-after']).toBe('5');
    expect(logger.error).toHaveBeenCalledWith('sink_write_failed', expect.any(Object));
    const logged = JSON.stringify(logger.error.mock.calls);
    expect(logged).not.toContain(validEvent.user_pseudo_id);
    expect(logged).toContain('Error');
  });
});

describe('POST /v1/events/batch', () => {
  const events = Array.from({ length: 3 }, (_, i) => eventAt(i));

  it('stores all events in order and returns the accepted count', async () => {
    const { handler, sink, logger } = setup();

    const res = await handler(apiEvent(json({ events }), { resource: BATCH }));

    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body as string)).toEqual({ status: 'accepted', accepted: 3 });
    expect(logger.info).toHaveBeenCalledWith('batch_accepted', {
      requestId: 'req-1',
      dt: '2026-06-01',
      events: 3,
      records: 1,
      app_counts: { [events[0]?.app_id ?? '']: 3 },
    });
    const [records] = sink.writeRecords.mock.calls[0] ?? [];
    const lines = linesWritten(records ?? []);
    expect(lines.map((line) => line.event_id)).toEqual(events.map((event) => event.event_id));
  });

  it('packs a small batch into a single Firehose record', async () => {
    const { handler, sink } = setup();

    await handler(apiEvent(json({ events }), { resource: BATCH }));

    const [records] = sink.writeRecords.mock.calls[0] ?? [];
    expect(records).toHaveLength(1);
  });

  it('rejects the whole batch when one event is invalid, and writes nothing', async () => {
    const { handler, sink } = setup();
    const mixed = [eventAt(0), { ...eventAt(1), event_id: 'not-a-uuid' }];

    const res = await handler(apiEvent(json({ events: mixed }), { resource: BATCH }));

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body as string) as { issues: { path: string }[] };
    expect(body.issues.map((issue) => issue.path)).toContain('events.1.event_id');
    expect(sink.writeRecords).not.toHaveBeenCalled();
  });

  it('reports the index of a future timestamp inside the batch', async () => {
    const { handler, sink } = setup();
    const batch = [eventAt(0), eventAt(1), { ...eventAt(2), occurred_at: '2026-06-05T00:00:00Z' }];

    const res = await handler(apiEvent(json({ events: batch }), { resource: BATCH }));

    expect(res.statusCode).toBe(422);
    expect(res.body).toContain('events.2.occurred_at');
    expect(sink.writeRecords).not.toHaveBeenCalled();
  });

  it('rejects an empty batch with 422', async () => {
    const { handler } = setup();

    const res = await handler(apiEvent(json({ events: [] }), { resource: BATCH }));

    expect(res.statusCode).toBe(422);
  });

  it('accepts a full batch of MAX_BATCH_EVENTS events near the per-event cap', async () => {
    const { handler, sink } = setup();
    // 45 properties of 64-char names and 256-char values: about 15 KB per event,
    // under MAX_EVENT_BYTES. A full batch of these is about 1.5 MB, which the
    // previous 1 MiB body cap rejected even though the contract allows it.
    const properties = Object.fromEntries(
      Array.from({ length: 45 }, (_, i) => [
        `p${String(i).padStart(2, '0')}${'x'.repeat(61)}`,
        'v'.repeat(256),
      ]),
    );
    const batch = Array.from({ length: MAX_BATCH_EVENTS }, (_, i) => ({
      ...eventAt(i),
      properties,
    }));
    const body = json({ events: batch });
    expect(body.length).toBeGreaterThan(1024 * 1024);

    const res = await handler(apiEvent(body, { resource: BATCH }));

    expect(res.statusCode).toBe(202);
    expect(linesWritten(sink.writeRecords.mock.calls[0]?.[0] ?? [])).toHaveLength(MAX_BATCH_EVENTS);
  });

  it('rejects a body over the batch cap with 413', async () => {
    const { handler, sink } = setup();
    const huge = `{"events":[${'x'.repeat(MAX_BATCH_BODY_BYTES + 1)}]}`;

    const res = await handler(apiEvent(huge, { resource: BATCH }));

    expect(res.statusCode).toBe(413);
    expect(sink.writeRecords).not.toHaveBeenCalled();
  });

  it('rejects an event whose serialized form exceeds the per-event cap', async () => {
    const { handler, sink } = setup();
    // 50 properties with 64-character names and 256-character values: a valid
    // schema, but about 16.7 KB per event, past MAX_EVENT_BYTES.
    const properties = Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [
        `p${String(i).padStart(2, '0')}${'x'.repeat(61)}`,
        'v'.repeat(256),
      ]),
    );
    const heavy = { ...eventAt(0), properties };

    const res = await handler(apiEvent(json({ events: [heavy] }), { resource: BATCH }));

    expect(res.statusCode).toBe(422);
    expect(res.body).toContain('events.0.event');
    expect(res.body).toContain('event_too_large');
    expect(sink.writeRecords).not.toHaveBeenCalled();
  });

  it('returns 503 when the sink fails, so the client retries the whole batch', async () => {
    const { handler } = setup({ sinkFails: true });

    const res = await handler(apiEvent(json({ events }), { resource: BATCH }));

    expect(res.statusCode).toBe(503);
  });
});

describe('Content-Encoding: gzip', () => {
  it('decompresses gzip-encoded batch payloads sent by mobile clients', async () => {
    const { handler, sink } = setup();
    const events = [eventAt(0), eventAt(1)];
    const compressed = gzipSync(Buffer.from(json({ events }), 'utf8')).toString('base64');

    const res = await handler(
      apiEvent(compressed, {
        resource: BATCH,
        isBase64Encoded: true,
        headers: { 'Content-Encoding': 'gzip' },
      }),
    );

    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body as string)).toEqual({ status: 'accepted', accepted: 2 });
    expect(linesWritten(sink.writeRecords.mock.calls[0]?.[0] ?? [])).toHaveLength(2);
  });

  it('rejects corrupt gzip streams with 400 invalid_gzip', async () => {
    const { handler, sink } = setup();
    const res = await handler(
      apiEvent(Buffer.from('not-gzip').toString('base64'), {
        isBase64Encoded: true,
        headers: { 'content-encoding': 'gzip' },
      }),
    );

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body as string)).toEqual({ error: 'invalid_gzip' });
    expect(sink.writeRecords).not.toHaveBeenCalled();
  });

  it('rejects gzip bombs whose uncompressed payload exceeds the body limit with 413', async () => {
    const { handler, sink } = setup();
    // Highly compressible zeros: small on the wire, exceeds MAX_EVENT_BYTES once inflated.
    const bomb = gzipSync(Buffer.alloc(MAX_EVENT_BYTES + 1024, 0x61)).toString('base64');

    const res = await handler(
      apiEvent(bomb, {
        isBase64Encoded: true,
        headers: { 'content-encoding': 'gzip' },
      }),
    );

    expect(res.statusCode).toBe(413);
    expect(sink.writeRecords).not.toHaveBeenCalled();
  });
});

describe('route selection', () => {
  it('uses the single-event schema for any resource other than the batch path', async () => {
    const { handler, sink } = setup();

    // A batch-shaped body sent to the single route must fail the single schema.
    const res = await handler(apiEvent(json({ events: [validEvent] })));

    expect(res.statusCode).toBe(422);
    expect(sink.writeRecords).not.toHaveBeenCalled();
  });
});

describe('sink failures', () => {
  it('logs an unknown error type when the sink throws a non-Error value', async () => {
    const sink = fakeSink(async () => Promise.reject('plain string failure'));
    const logger = fakeLogger();
    const handler = createIngestHandler({ sink: sink.sink, logger, now: () => RECEIVED_AT });

    const res = await handler(apiEvent(JSON.stringify(validEvent)));

    expect(res.statusCode).toBe(503);
    expect(logger.error).toHaveBeenCalledWith('sink_write_failed', {
      requestId: 'req-1',
      events: 1,
      error: 'unknown',
    });
  });
});
