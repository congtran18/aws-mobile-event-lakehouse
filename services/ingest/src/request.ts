import {
  type AppEvent,
  AppEventSchema,
  BatchSchema,
  MAX_EVENT_BYTES,
  serializedEventBytes,
} from '@mel/event-contract';
import type { APIGatewayProxyResult } from 'aws-lambda';
import { decodeBodyBytes, type Issue, issuesFrom, json, parseJsonBody } from './http.js';
import { MAX_BATCH_BODY_BYTES } from './limits.js';
import { findFutureSkew } from './validation.js';

export interface Warning {
  readonly message: string;
  readonly fields: Record<string, unknown>;
}

export type RequestValidation =
  | { readonly ok: true; readonly events: readonly AppEvent[] }
  | {
      readonly ok: false;
      readonly response: APIGatewayProxyResult;
      readonly warning?: Warning;
    };

const reject = (statusCode: number, body: unknown, warning?: Warning): RequestValidation => ({
  ok: false,
  response: json(statusCode, body),
  ...(warning ? { warning } : {}),
});

/** Issue path for one event. Batch items are addressed by their index. */
const pathFor = (isBatch: boolean, index: number, field: string) =>
  isBatch ? `events.${index}.${field}` : field;

/**
 * Validates one request end to end and returns the events to store. Pure: no
 * I/O, no clock reads, so every rejection is testable without AWS.
 *
 * Order matters and is fixed: size, optional gzip decode, JSON syntax, schema,
 * clock skew, and per-event size. Cheap checks run first, so oversized bodies are never parsed.
 */
export function validateRequest(
  body: Buffer | null,
  isBatch: boolean,
  receivedAt: Date,
  gzipEncoded = false,
): RequestValidation {
  if (body === null || body.byteLength === 0) {
    return reject(400, { error: 'empty_body' });
  }

  const limit = isBatch ? MAX_BATCH_BODY_BYTES : MAX_EVENT_BYTES;
  const decoded = decodeBodyBytes(body, gzipEncoded, limit);
  if (!decoded.ok) {
    if (decoded.reason === 'invalid_gzip') {
      return reject(400, { error: 'invalid_gzip' });
    }
    return reject(
      413,
      { error: 'payload_too_large', max_bytes: limit },
      { message: 'payload_too_large', fields: { bytes: decoded.bytes, batch: isBatch } },
    );
  }

  const parsed = parseJsonBody(decoded.buffer);
  if (!parsed.ok) {
    return reject(400, { error: 'invalid_json' });
  }

  const events = isBatch ? parseBatch(parsed.value) : parseSingle(parsed.value);
  if (!events.ok) {
    return reject(422, { error: 'validation_failed', issues: events.issues });
  }

  const skewIndex = findFutureSkew(
    events.value.map((event) => event.occurred_at),
    receivedAt,
  );
  if (skewIndex !== -1) {
    return reject(422, {
      error: 'validation_failed',
      issues: [{ path: pathFor(isBatch, skewIndex, 'occurred_at'), code: 'too_far_in_future' }],
    });
  }

  const oversized = events.value.findIndex(
    (event) => serializedEventBytes(event) > MAX_EVENT_BYTES,
  );
  if (oversized !== -1) {
    return reject(422, {
      error: 'validation_failed',
      issues: [{ path: pathFor(isBatch, oversized, 'event'), code: 'event_too_large' }],
    });
  }

  return { ok: true, events: events.value };
}

type Parsed<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: Issue[] };

function parseSingle(value: unknown): Parsed<AppEvent[]> {
  const result = AppEventSchema.safeParse(value);
  if (!result.success) {
    return { ok: false, issues: issuesFrom(result.error.issues) };
  }
  return { ok: true, value: [result.data] };
}

function parseBatch(value: unknown): Parsed<AppEvent[]> {
  const result = BatchSchema.safeParse(value);
  if (!result.success) {
    return { ok: false, issues: issuesFrom(result.error.issues) };
  }
  return { ok: true, value: [...result.data.events] };
}
