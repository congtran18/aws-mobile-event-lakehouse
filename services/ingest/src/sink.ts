import { type FirehoseClient, PutRecordBatchCommand } from '@aws-sdk/client-firehose';
import { chunkForPutBatch } from './records.js';

/**
 * Where accepted records go. The handler depends on this interface, not on
 * Firehose, so tests can swap in an in-memory sink.
 */
export interface EventSink {
  /**
   * Resolves once every record is durably accepted. Throws otherwise. A throw
   * can leave some records already stored, so the client's retry may duplicate
   * them. Downstream queries count distinct event_id to absorb that.
   */
  writeRecords(records: readonly string[]): Promise<void>;
}

/** Firehose accepted the call but rejected some records, or the time budget ran out. */
export class SinkWriteError extends Error {
  override readonly name = 'SinkWriteError';
}

const encoder = new TextEncoder();

export interface FirehoseSinkOptions {
  /** Attempts per chunk. Each retry resends only the records Firehose rejected. */
  maxAttempts?: number;
  /** Pause before the first retry. It doubles on each further retry. */
  retryDelayMs?: number;
  /**
   * Wall-clock budget for one writeRecords call. Every Firehose call gets only the time
   * left, and no retry starts after the budget ends. Keep it under the Lambda timeout,
   * so a slow Firehose fails here with a 503 instead of killing the function.
   */
  timeBudgetMs?: number;
  /** Injected so tests do not wait in real time. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 100;
const DEFAULT_TIME_BUDGET_MS = 10_000;

/**
 * The records Firehose refused, by position. Firehose answers one entry per record,
 * in order. When that detail is missing or does not line up, the whole chunk counts
 * as rejected. A repeat write is then possible, and the query layer dedupes it.
 */
export function rejectedRecords(
  sent: readonly string[],
  responses: readonly { readonly ErrorCode?: string | undefined }[] | undefined,
): readonly string[] {
  if (responses === undefined || responses.length !== sent.length) return sent;
  const rejected = sent.filter((_, index) => responses[index]?.ErrorCode !== undefined);
  return rejected.length > 0 ? rejected : sent;
}

export class FirehoseSink implements EventSink {
  private readonly maxAttempts: number;
  private readonly retryDelayMs: number;
  private readonly timeBudgetMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(
    private readonly client: FirehoseClient,
    private readonly streamName: string,
    options: FirehoseSinkOptions = {},
  ) {
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.timeBudgetMs = options.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? (() => Date.now());
  }

  async writeRecords(records: readonly string[]): Promise<void> {
    // One budget for the whole call, shared by every chunk, so many chunks cannot add up past the Lambda limit.
    const deadline = this.now() + this.timeBudgetMs;
    for (const group of chunkForPutBatch(records)) {
      await this.writeChunk(group, deadline);
    }
  }

  /**
   * Firehose can answer 200 and still reject some records, so the count is checked
   * on every call. Rejections are usually transient (throttling inside Firehose), so
   * a short pause and a resend of only the failures usually clears them.
   */
  private async writeChunk(chunk: readonly string[], deadline: number): Promise<void> {
    let pending = chunk;
    let delay = this.retryDelayMs;
    for (let attempt = 1; ; attempt++) {
      const remaining = this.timeLeft(deadline);
      if (remaining <= 0) {
        throw new SinkWriteError('time budget exhausted before the next Firehose attempt');
      }
      // The abort signal bounds the call itself, SDK retries included. A call cannot outlive the budget.
      const response = await this.client.send(
        new PutRecordBatchCommand({
          DeliveryStreamName: this.streamName,
          // Each record holds one or more newline-terminated JSON lines. The stream's
          // RecordDeAggregation processor splits them, so the lake gets one event per line.
          Records: pending.map((record) => ({ Data: encoder.encode(record) })),
        }),
        { abortSignal: AbortSignal.timeout(remaining) },
      );
      const rejectedCount = response.FailedPutCount ?? 0;
      if (rejectedCount === 0) return;

      if (attempt >= this.maxAttempts) {
        throw new SinkWriteError(`${rejectedCount} record(s) rejected by Firehose`);
      }
      pending = rejectedRecords(pending, response.RequestResponses);
      // The pause must fit in the budget too. If it does not, there is no time for another attempt.
      const pause = Math.min(delay, this.timeLeft(deadline));
      if (pause <= 0) {
        throw new SinkWriteError('time budget exhausted while retrying Firehose');
      }
      await this.sleep(pause);
      delay *= 2;
    }
  }

  private timeLeft(deadline: number): number {
    return deadline - this.now();
  }
}
