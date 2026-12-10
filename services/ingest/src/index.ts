import { FirehoseClient } from '@aws-sdk/client-firehose';
import { createIngestHandler } from './handler.js';
import { createJsonLogger } from './logger.js';
import { FirehoseSink } from './sink.js';

/**
 * Lambda entry point. This is the only file that reads the environment and
 * creates AWS clients. Configuration is checked at cold start, so a missing
 * variable fails the first invocation instead of a later request.
 */

const streamName = process.env.FIREHOSE_STREAM_NAME;
if (!streamName) {
  throw new Error('FIREHOSE_STREAM_NAME is required');
}

const firehose = new FirehoseClient({
  // Adaptive retries back off on throttling. The sink has its own retry loop and time budget
  // (services/ingest/src/sink.ts), so the SDK keeps fewer attempts. Nested retries multiply.
  maxAttempts: 3,
  retryMode: 'adaptive',
  // A single HTTP call must not hang. The sink's budget also bounds the call through an abort signal.
  requestHandler: { requestTimeout: 3_000, connectionTimeout: 1_000 },
});

export const handler = createIngestHandler({
  sink: new FirehoseSink(firehose, streamName),
  logger: createJsonLogger(),
  now: () => new Date(),
});
