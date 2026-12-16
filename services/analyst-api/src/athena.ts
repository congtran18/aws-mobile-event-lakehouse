import { randomUUID } from 'node:crypto';
import {
  AthenaClient,
  GetQueryExecutionCommand,
  GetQueryResultsCommand,
  StartQueryExecutionCommand,
  StopQueryExecutionCommand,
} from '@aws-sdk/client-athena';
import { QueryFailedError, QueryTimeoutError } from './errors.js';

export type Row = Record<string, string | null>;

/**
 * One row as Athena returns it. Only the cell text is used. `| undefined` is
 * spelled out because the SDK types allow it, and exactOptionalPropertyTypes
 * would otherwise reject the SDK's own rows.
 */
export interface ResultRow {
  readonly Data?: readonly { readonly VarCharValue?: string | undefined }[] | undefined;
}

/**
 * The route handlers depend on this interface, not on Athena. Tests replace it
 * with a fake, and the real implementation can change without touching routes.
 */
export interface QueryRunner {
  run(input: { sql: string; params: readonly string[] }): Promise<Row[]>;
}

export interface AthenaRunnerOptions {
  workGroup: string;
  database: string;
  timeoutMs: number;
  /** Starting poll interval. It doubles each attempt, up to `maxPollIntervalMs`. */
  pollIntervalMs?: number;
  maxPollIntervalMs?: number;
  /** Injected so tests do not wait in real time. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /**
   * Called when a timed-out query could not be stopped, so it may keep running and scanning.
   * Receives the query id and the failure text, which holds the SDK error name and never the SQL.
   */
  onStopFailure?: (queryExecutionId: string, reason: string) => void;
  /**
   * Upper bound for one Athena API call, SDK retries included. The overall `timeoutMs` only
   * runs between polls, so without this a single hung call could outlive the whole budget.
   */
  callTimeoutMs?: number;
}

const TERMINAL_FAILURE = new Set(['FAILED', 'CANCELLED']);
const DEFAULT_PAGE_SIZE = 1000;

/** Doubles the wait, capped. Keeps early polls quick and late polls cheap. */
export function nextPollInterval(current: number, max: number): number {
  return Math.min(current * 2, max);
}

/**
 * ExecutionParameters are SQL expressions that replace each `?`. A string value must
 * therefore arrive as a quoted SQL literal, or Athena reads `bible_widget` as a column
 * name and fails. A quote inside the value is doubled, the only escape SQL needs here.
 */
export function toAthenaParameter(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Athena returns the column names as the first row of the first page only. */
export function readHeader(row: ResultRow | undefined): string[] {
  return (row?.Data ?? []).map((cell) => cell.VarCharValue ?? '');
}

/** Maps result rows to objects keyed by column name. A missing cell becomes null. */
export function toRows(columns: readonly string[], dataRows: readonly ResultRow[]): Row[] {
  return dataRows.map((row) => {
    const record: Row = {};
    columns.forEach((column, index) => {
      record[column] = row.Data?.[index]?.VarCharValue ?? null;
    });
    return record;
  });
}

export class AthenaQueryRunner implements QueryRunner {
  private readonly pollIntervalMs: number;
  private readonly maxPollIntervalMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly callTimeoutMs: number;

  constructor(
    private readonly client: AthenaClient,
    private readonly options: AthenaRunnerOptions,
  ) {
    this.pollIntervalMs = options.pollIntervalMs ?? 250;
    this.maxPollIntervalMs = options.maxPollIntervalMs ?? 2_000;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? (() => Date.now());
    this.callTimeoutMs = options.callTimeoutMs ?? 5_000;
  }

  async run({ sql, params }: { sql: string; params: readonly string[] }): Promise<Row[]> {
    const queryExecutionId = await this.start(sql, params);
    await this.waitUntilSucceeded(queryExecutionId);
    return this.fetchRows(queryExecutionId);
  }

  private async start(sql: string, params: readonly string[]): Promise<string> {
    const started = await this.call(() =>
      this.client.send(
        new StartQueryExecutionCommand({
          QueryString: sql,
          ExecutionParameters: params.map(toAthenaParameter),
          WorkGroup: this.options.workGroup,
          QueryExecutionContext: { Database: this.options.database },
          // A fresh token per run. The SDK retries throttled starts with the same body, and Athena
          // answers a repeat with the same token by returning the same execution, not a second one.
          ClientRequestToken: randomUUID(),
        }),
        this.requestOptions(),
      ),
    );
    if (!started.QueryExecutionId) {
      throw new QueryFailedError('athena returned no query execution id');
    }
    return started.QueryExecutionId;
  }

  private async waitUntilSucceeded(queryExecutionId: string): Promise<void> {
    const deadline = this.now() + this.options.timeoutMs;
    let interval = this.pollIntervalMs;

    for (;;) {
      const state = await this.queryStateOrStop(queryExecutionId);

      if (state === 'SUCCEEDED') return;
      // Log the state, never the SQL or parameters, which can hold user identifiers.
      if (state !== undefined && TERMINAL_FAILURE.has(state)) {
        throw new QueryFailedError(`athena query ${state.toLowerCase()}`);
      }

      if (this.now() >= deadline) {
        await this.stopQuietly(queryExecutionId);
        throw new QueryTimeoutError('athena query exceeded the configured timeout');
      }

      await this.sleep(interval);
      interval = nextPollInterval(interval, this.maxPollIntervalMs);
    }
  }

  /**
   * A status poll that fails (SDK error or the per-call abort) says nothing about whether the
   * query ended. It may still be running and scanning, so stop it before the error goes up.
   */
  private async queryStateOrStop(queryExecutionId: string): Promise<string | undefined> {
    try {
      return await this.queryState(queryExecutionId);
    } catch (error) {
      await this.stopQuietly(queryExecutionId);
      throw error;
    }
  }

  private async queryState(queryExecutionId: string): Promise<string | undefined> {
    const response = await this.call(() =>
      this.client.send(
        new GetQueryExecutionCommand({ QueryExecutionId: queryExecutionId }),
        this.requestOptions(),
      ),
    );
    return response.QueryExecution?.Status?.State;
  }

  /**
   * Best effort. A failed stop must not replace the timeout the caller is owed, so the
   * error is not rethrown. It is reported through onStopFailure instead of being dropped.
   */
  private async stopQuietly(queryExecutionId: string): Promise<void> {
    await this.call(() =>
      this.client.send(
        new StopQueryExecutionCommand({ QueryExecutionId: queryExecutionId }),
        this.requestOptions(),
      ),
    ).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : 'unknown';
      this.options.onStopFailure?.(queryExecutionId, reason);
    });
  }

  private async fetchRows(queryExecutionId: string): Promise<Row[]> {
    const rows: Row[] = [];
    let columns: string[] | undefined;
    let nextToken: string | undefined;

    do {
      const page = await this.call(() =>
        this.client.send(
          new GetQueryResultsCommand({
            QueryExecutionId: queryExecutionId,
            MaxResults: DEFAULT_PAGE_SIZE,
            NextToken: nextToken,
          }),
          this.requestOptions(),
        ),
      );
      const pageRows = page.ResultSet?.Rows ?? [];

      if (columns === undefined) {
        columns = readHeader(pageRows[0]);
        rows.push(...toRows(columns, pageRows.slice(1)));
      } else {
        rows.push(...toRows(columns, pageRows));
      }
      nextToken = page.NextToken;
    } while (nextToken);

    return rows;
  }

  /**
   * Each call gets a fresh signal. The SDK stops retrying and rejects once it fires, and the
   * rejection is mapped to QueryFailedError like any other SDK error.
   */
  private requestOptions(): { abortSignal: AbortSignal } {
    return { abortSignal: AbortSignal.timeout(this.callTimeoutMs) };
  }

  /**
   * Every SDK call goes through here. Anything the SDK throws becomes a
   * QueryFailedError, so the route answers 502 and never leaks an SDK stack or message.
   */
  private async call<T>(request: () => Promise<T>): Promise<T> {
    try {
      return await request();
    } catch (error) {
      if (error instanceof QueryFailedError || error instanceof QueryTimeoutError) throw error;
      const name = error instanceof Error ? error.name : 'unknown';
      throw new QueryFailedError(`athena api error: ${name}`);
    }
  }
}

export function createAthenaClient(): AthenaClient {
  return new AthenaClient({
    // Adaptive retries absorb throttling. Each attempt is a separate API call,
    // so this bounds the cost of retries as well as their latency.
    maxAttempts: 5,
    retryMode: 'adaptive',
    // Bound socket/connect waits below the 5 s per-call AbortSignal budget.
    requestHandler: { requestTimeout: 5_000, connectionTimeout: 1_000 },
  });
}
