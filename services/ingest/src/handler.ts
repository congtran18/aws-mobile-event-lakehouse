import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { BATCH_RESOURCE, json, readBody } from './http.js';
import { packRecords, toLine } from './records.js';
import { validateRequest, type Warning } from './request.js';
import type { EventSink } from './sink.js';

export interface Logger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface IngestDeps {
  sink: EventSink;
  logger: Logger;
  now: () => Date;
}

/** Seconds a client should wait before retrying a 503. */
const RETRY_AFTER_SECONDS = '5';

function logWarning(logger: Logger, requestId: string, warning: Warning): void {
  logger.warn(warning.message, { requestId, ...warning.fields });
}

/**
 * Builds the Lambda handler. Orchestration only: validate, pack, write, and map
 * the outcome to HTTP. Every side effect comes through `deps`, which is what lets
 * the unit tests run without any cloud access.
 */
export function createIngestHandler(deps: IngestDeps) {
  return async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
    const requestId = event.requestContext.requestId;
    const isBatch = event.resource === BATCH_RESOURCE;
    const receivedAt = deps.now();

    const validation = validateRequest(readBody(event), isBatch, receivedAt);
    if (!validation.ok) {
      if (validation.warning) logWarning(deps.logger, requestId, validation.warning);
      return validation.response;
    }

    const { events } = validation;
    const records = packRecords(events.map((appEvent) => toLine(appEvent, receivedAt)));

    try {
      await deps.sink.writeRecords(records);
    } catch (error) {
      // A 503 lets the client retry later. Nothing is dropped silently, and the
      // log names the error type, never the payload.
      deps.logger.error('sink_write_failed', {
        requestId,
        events: events.length,
        error: error instanceof Error ? error.name : 'unknown',
      });
      return json(
        503,
        { error: 'temporarily_unavailable' },
        { 'retry-after': RETRY_AFTER_SECONDS },
      );
    }

    if (isBatch) {
      deps.logger.info('batch_accepted', {
        requestId,
        events: events.length,
        records: records.length,
      });
      return json(202, { status: 'accepted', accepted: events.length });
    }

    const [appEvent] = events;
    deps.logger.info('event_accepted', {
      requestId,
      event_id: appEvent?.event_id,
      app_id: appEvent?.app_id,
      event_name: appEvent?.event_name,
    });
    return json(202, { event_id: appEvent?.event_id, status: 'accepted' });
  };
}
