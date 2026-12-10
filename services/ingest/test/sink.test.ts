import { FirehoseClient, PutRecordBatchCommand } from '@aws-sdk/client-firehose';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { FirehoseSink, rejectedRecords, SinkWriteError } from '../src/sink.js';

const firehose = mockClient(FirehoseClient);
const STREAM = 'mel-sandbox-events';

/** Records each pause instead of waiting, so retry timing is asserted without real delays. */
function recordingSleep() {
  const pauses: number[] = [];
  return { pauses, sleep: async (ms: number) => void pauses.push(ms) };
}

describe('FirehoseSink', () => {
  beforeEach(() => {
    firehose.reset();
  });

  it('writes all records in one PutRecordBatch call and encodes each as bytes', async () => {
    firehose.on(PutRecordBatchCommand).resolves({ FailedPutCount: 0, RequestResponses: [] });
    const sink = new FirehoseSink(new FirehoseClient({}), STREAM);

    await sink.writeRecords(['{"a":1}\n', '{"b":2}\n']);

    const calls = firehose.commandCalls(PutRecordBatchCommand);
    expect(calls).toHaveLength(1);
    const input = calls[0]?.args[0].input;
    expect(input?.DeliveryStreamName).toBe(STREAM);
    expect(input?.Records).toHaveLength(2);
    expect(new TextDecoder().decode(input?.Records?.[0]?.Data)).toBe('{"a":1}\n');
  });

  it('sends nothing when there are no records', async () => {
    const sink = new FirehoseSink(new FirehoseClient({}), STREAM);

    await sink.writeRecords([]);

    expect(firehose.commandCalls(PutRecordBatchCommand)).toHaveLength(0);
  });

  it('resends only the records Firehose rejected, so accepted ones are not written twice', async () => {
    firehose
      .on(PutRecordBatchCommand)
      .resolvesOnce({
        FailedPutCount: 1,
        RequestResponses: [{ RecordId: '1' }, { ErrorCode: 'ServiceUnavailable' }],
      })
      .resolves({ FailedPutCount: 0, RequestResponses: [] });
    const { pauses, sleep } = recordingSleep();
    const sink = new FirehoseSink(new FirehoseClient({}), STREAM, { sleep });

    await sink.writeRecords(['{"a":1}\n', '{"b":2}\n']);

    const calls = firehose.commandCalls(PutRecordBatchCommand);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.args[0].input.Records).toHaveLength(1);
    expect(new TextDecoder().decode(calls[1]?.args[0].input.Records?.[0]?.Data)).toBe('{"b":2}\n');
    expect(pauses).toEqual([100]);
  });

  it('retries the whole chunk when Firehose gives no per-record detail', async () => {
    firehose
      .on(PutRecordBatchCommand)
      .resolvesOnce({ FailedPutCount: 1, RequestResponses: [] })
      .resolves({ FailedPutCount: 0, RequestResponses: [] });
    const sink = new FirehoseSink(new FirehoseClient({}), STREAM, recordingSleep());

    await sink.writeRecords(['{"a":1}\n', '{"b":2}\n']);

    const sizes = firehose
      .commandCalls(PutRecordBatchCommand)
      .map((call) => call.args[0].input.Records?.length);
    expect(sizes).toEqual([2, 2]);
  });

  it('gives up after the attempt limit, doubling the pause between attempts', async () => {
    firehose.on(PutRecordBatchCommand).resolves({
      FailedPutCount: 1,
      RequestResponses: [{ ErrorCode: 'ServiceUnavailable' }],
    });
    const { pauses, sleep } = recordingSleep();
    const sink = new FirehoseSink(new FirehoseClient({}), STREAM, {
      maxAttempts: 3,
      retryDelayMs: 100,
      sleep,
    });

    const error = await sink.writeRecords(['{"a":1}\n']).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(SinkWriteError);
    expect((error as Error).message).toBe('1 record(s) rejected by Firehose');
    expect(firehose.commandCalls(PutRecordBatchCommand)).toHaveLength(3);
    expect(pauses).toEqual([100, 200]);
  });

  it('throws SinkWriteError when Firehose rejects some records, even with a 200 response', async () => {
    firehose.on(PutRecordBatchCommand).resolves({ FailedPutCount: 2, RequestResponses: [] });
    const sink = new FirehoseSink(new FirehoseClient({}), STREAM, recordingSleep());

    const error = await sink.writeRecords(['{"a":1}\n']).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(SinkWriteError);
    expect((error as Error).message).toBe('2 record(s) rejected by Firehose');
  });

  it('lets an SDK error propagate so the handler can answer 503', async () => {
    firehose.on(PutRecordBatchCommand).rejects(new Error('ServiceUnavailable'));
    const sink = new FirehoseSink(new FirehoseClient({}), STREAM);

    await expect(sink.writeRecords(['{"a":1}\n'])).rejects.toThrow('ServiceUnavailable');
  });

  it('splits a request larger than one PutRecordBatch call into several calls', async () => {
    firehose.on(PutRecordBatchCommand).resolves({ FailedPutCount: 0, RequestResponses: [] });
    const sink = new FirehoseSink(new FirehoseClient({}), STREAM);
    const records = Array.from({ length: 501 }, () => 'r\n');

    await sink.writeRecords(records);

    const sizes = firehose
      .commandCalls(PutRecordBatchCommand)
      .map((call) => call.args[0].input.Records?.length);
    expect(sizes).toEqual([500, 1]);
  });
});

describe('FirehoseSink time budget', () => {
  beforeEach(() => {
    firehose.reset();
  });

  it('stops retrying when the budget runs out, and never starts a call it cannot finish', async () => {
    firehose.on(PutRecordBatchCommand).resolves({
      FailedPutCount: 1,
      RequestResponses: [{ ErrorCode: 'ServiceUnavailable' }],
    });
    // A fake clock that advances only when the sink sleeps, so the budget is exact.
    let clock = 0;
    const pauses: number[] = [];
    const sink = new FirehoseSink(new FirehoseClient({}), STREAM, {
      maxAttempts: 3,
      retryDelayMs: 100,
      timeBudgetMs: 150,
      now: () => clock,
      sleep: async (ms) => {
        pauses.push(ms);
        clock += ms;
      },
    });

    const error = await sink.writeRecords(['{"a":1}\n']).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(SinkWriteError);
    // First pause is 100 ms. The second is cut to the 50 ms that remain. Then the budget is gone,
    // so the loop stops at the top and never makes a third Firehose call.
    expect(pauses).toEqual([100, 50]);
    expect(firehose.commandCalls(PutRecordBatchCommand)).toHaveLength(2);
    expect((error as Error).message).toBe('time budget exhausted before the next Firehose attempt');
  });

  it('gives up without a pause when the response itself used up the budget', async () => {
    // A slow response, not a sleep, spends the last of the budget. The pause branch must catch it.
    let clock = 0;
    firehose.on(PutRecordBatchCommand).callsFake(async () => {
      clock += 150;
      return { FailedPutCount: 1, RequestResponses: [{ ErrorCode: 'ServiceUnavailable' }] };
    });
    const pauses: number[] = [];
    const sink = new FirehoseSink(new FirehoseClient({}), STREAM, {
      maxAttempts: 3,
      retryDelayMs: 100,
      timeBudgetMs: 150,
      now: () => clock,
      sleep: async (ms) => {
        pauses.push(ms);
      },
    });

    const error = await sink.writeRecords(['{"a":1}\n']).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(SinkWriteError);
    expect(pauses).toEqual([]);
    expect(firehose.commandCalls(PutRecordBatchCommand)).toHaveLength(1);
    expect((error as Error).message).toBe('time budget exhausted while retrying Firehose');
  });

  it('bounds every Firehose call with an abort signal, so one call cannot hang the Lambda', async () => {
    firehose.on(PutRecordBatchCommand).resolves({ FailedPutCount: 0, RequestResponses: [] });
    const sink = new FirehoseSink(new FirehoseClient({}), STREAM);

    await sink.writeRecords(['{"a":1}\n']);

    // aws-sdk-client-mock types the stub's args as the command only, so widen them before reading options.
    const options = (firehose.send.getCall(0).args as unknown[])[1] as
      | { abortSignal?: AbortSignal }
      | undefined;
    expect(options?.abortSignal).toBeInstanceOf(AbortSignal);
  });

  it('treats a response without FailedPutCount as success', async () => {
    firehose.on(PutRecordBatchCommand).resolves({});
    const sink = new FirehoseSink(new FirehoseClient({}), STREAM);

    await expect(sink.writeRecords(['{"a":1}\n'])).resolves.toBeUndefined();
    expect(firehose.commandCalls(PutRecordBatchCommand)).toHaveLength(1);
  });
});

describe('rejectedRecords', () => {
  it('keeps only the records whose response carries an error code', () => {
    expect(rejectedRecords(['a', 'b', 'c'], [{}, { ErrorCode: 'x' }, { ErrorCode: 'y' }])).toEqual([
      'b',
      'c',
    ]);
  });

  it('falls back to the whole chunk when the response length does not match', () => {
    expect(rejectedRecords(['a', 'b'], [{ ErrorCode: 'x' }])).toEqual(['a', 'b']);
  });

  it('falls back to the whole chunk when no entry names an error', () => {
    expect(rejectedRecords(['a', 'b'], [{}, {}])).toEqual(['a', 'b']);
  });
});
