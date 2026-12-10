import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The entry point reads the environment when it loads, so each test loads it
 * fresh with its own environment.
 */
async function loadEntry(streamName: string | undefined) {
  vi.resetModules();
  if (streamName === undefined) {
    vi.stubEnv('FIREHOSE_STREAM_NAME', '');
  } else {
    vi.stubEnv('FIREHOSE_STREAM_NAME', streamName);
  }
  return import('../src/index.js');
}

describe('Lambda entry point', () => {
  // The first load transforms the TypeScript and the AWS SDK. That takes several seconds on a busy
  // machine and would fail the first test's 5-second budget. Warm the cache once, outside the timed test.
  beforeAll(async () => {
    await loadEntry('warm-up');
  }, 60_000);

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('fails at cold start when the stream name is missing', async () => {
    await expect(loadEntry(undefined)).rejects.toThrow('FIREHOSE_STREAM_NAME is required');
  });

  it('fails at cold start when the stream name is empty', async () => {
    await expect(loadEntry('')).rejects.toThrow('FIREHOSE_STREAM_NAME is required');
  });

  it('exports a handler function when the stream name is set', async () => {
    const entry = await loadEntry('mel-sandbox-events');

    expect(typeof entry.handler).toBe('function');
  });
});

describe('handler wiring', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('answers a request without a body with 400 and never reaches Firehose', async () => {
    const entry = await loadEntry('mel-sandbox-events');

    // A missing body is rejected before any write, so this runs with no AWS access.
    const res = await entry.handler({
      body: null,
      isBase64Encoded: false,
      resource: '/v1/events',
      requestContext: { requestId: 'req-entry' },
    } as never);

    expect(res.statusCode).toBe(400);
  });
});
