import { describe, expect, it, vi } from 'vitest';
import { createJsonLogger } from '../src/logger.js';

describe('createJsonLogger', () => {
  it('writes info to stdout and warn and error to stderr', () => {
    const out = vi.fn();
    const err = vi.fn();
    const logger = createJsonLogger({ out, err });

    logger.info('event_accepted', { requestId: 'r1' });
    logger.warn('payload_too_large', { bytes: 99 });
    logger.error('sink_write_failed', { error: 'Error' });

    expect(out).toHaveBeenCalledTimes(1);
    expect(err).toHaveBeenCalledTimes(2);
  });

  it('writes one JSON object per line with level and message first', () => {
    const out = vi.fn();
    const logger = createJsonLogger({ out, err: vi.fn() });

    logger.info('batch_accepted', { requestId: 'r1', events: 3 });

    const line = out.mock.calls[0]?.[0] as string;
    expect(line.startsWith('{"level":"info","message":"batch_accepted"')).toBe(true);
    expect(JSON.parse(line)).toEqual({
      level: 'info',
      message: 'batch_accepted',
      requestId: 'r1',
      events: 3,
    });
  });

  it('accepts a message with no fields', () => {
    const out = vi.fn();
    createJsonLogger({ out, err: vi.fn() }).info('started');

    expect(JSON.parse(out.mock.calls[0]?.[0] as string)).toEqual({
      level: 'info',
      message: 'started',
    });
  });
});

describe('createJsonLogger default writers', () => {
  it('sends info to console.log and warn/error to console.error', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const logger = createJsonLogger();
      logger.info('started');
      logger.error('boom', { error: 'Error' });

      expect(JSON.parse(log.mock.calls[0]?.[0] as string)).toEqual({
        level: 'info',
        message: 'started',
      });
      expect(JSON.parse(errorSpy.mock.calls[0]?.[0] as string)).toEqual({
        level: 'error',
        message: 'boom',
        error: 'Error',
      });
    } finally {
      log.mockRestore();
      errorSpy.mockRestore();
    }
  });
});
