import type { APIGatewayProxyEvent } from 'aws-lambda';
import { vi } from 'vitest';
import type { Logger } from '../src/handler.js';
import type { EventSink } from '../src/sink.js';

export const validEvent = {
  schema_version: 1,
  event_id: '6f1c2b8e-3a4d-4e5f-8a9b-0c1d2e3f4a5b',
  app_id: 'scripture_flow',
  event_name: 'screen_view',
  occurred_at: '2026-06-01T10:00:00+07:00',
  user_pseudo_id: 'device-1',
  platform: 'ios',
  app_version: '1.2.3',
} as const;

/** A different, valid event id per index, so batches are distinguishable. */
export function eventAt(index: number) {
  const suffix = String(index).padStart(12, '0');
  return { ...validEvent, event_id: `6f1c2b8e-3a4d-4e5f-8a9b-${suffix}` };
}

export const RECEIVED_AT = new Date('2026-06-01T03:00:00.000Z');

export function fakeSink(impl?: (records: readonly string[]) => Promise<void>) {
  const writeRecords = vi.fn<EventSink['writeRecords']>(impl ?? (async () => undefined));
  return { sink: { writeRecords } satisfies EventSink, writeRecords };
}

export function fakeLogger() {
  return {
    info: vi.fn<Logger['info']>(),
    warn: vi.fn<Logger['warn']>(),
    error: vi.fn<Logger['error']>(),
  } satisfies Logger;
}

/** An API Gateway REST (v1) event, the shape the Lambda really receives. */
export function apiEvent(
  body: string | null,
  options: {
    resource?: string;
    isBase64Encoded?: boolean;
    headers?: Record<string, string>;
  } = {},
): APIGatewayProxyEvent {
  return {
    body,
    isBase64Encoded: options.isBase64Encoded ?? false,
    headers: options.headers ?? {},
    resource: options.resource ?? '/v1/events',
    requestContext: { requestId: 'req-1' },
  } as unknown as APIGatewayProxyEvent;
}

export const BATCH = '/v1/events/batch';
