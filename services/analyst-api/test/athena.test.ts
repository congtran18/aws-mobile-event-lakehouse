import {
  AthenaClient,
  GetQueryExecutionCommand,
  GetQueryResultsCommand,
  StartQueryExecutionCommand,
  StopQueryExecutionCommand,
} from '@aws-sdk/client-athena';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  AthenaQueryRunner,
  createAthenaClient,
  nextPollInterval,
  type ResultRow,
  readHeader,
  toAthenaParameter,
  toRows,
} from '../src/athena.js';
import { QueryFailedError, QueryTimeoutError } from '../src/errors.js';

const athena = mockClient(AthenaClient);

const header = { Data: [{ VarCharValue: 'day' }, { VarCharValue: 'active_users' }] };
const row = (day: string, users: string) => ({
  Data: [{ VarCharValue: day }, { VarCharValue: users }],
});

/** An error shaped like an SDK failure: the name is what the runner may report. */
function sdkError(name: string, message = 'service said something'): Error {
  return Object.assign(new Error(message), { name });
}

function makeRunner(
  overrides: {
    timeoutMs?: number;
    now?: () => number;
    onStopFailure?: (queryExecutionId: string, reason: string) => void;
    callTimeoutMs?: number;
  } = {},
) {
  const sleeps: number[] = [];
  const runner = new AthenaQueryRunner(new AthenaClient({}), {
    workGroup: 'analytics',
    database: 'mel_lake',
    timeoutMs: overrides.timeoutMs ?? 30_000,
    pollIntervalMs: 10,
    maxPollIntervalMs: 40,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: overrides.now ?? (() => 0),
    ...(overrides.onStopFailure ? { onStopFailure: overrides.onStopFailure } : {}),
    ...(overrides.callTimeoutMs === undefined ? {} : { callTimeoutMs: overrides.callTimeoutMs }),
  });
  return { runner, sleeps };
}

const params = ['bible_widget', '2026-11-01', '2026-11-30'];

/** Captures the rejection so tests can assert on its class and message. */
const failureOf = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (e: unknown) => e,
  );

describe('pure helpers', () => {
  it('toAthenaParameter wraps a value in single quotes', () => {
    expect(toAthenaParameter('bible_widget')).toBe("'bible_widget'");
  });

  it('toAthenaParameter doubles embedded single quotes so the literal stays closed', () => {
    expect(toAthenaParameter("o'brien")).toBe("'o''brien'");
    expect(toAthenaParameter("x' OR '1'='1")).toBe("'x'' OR ''1''=''1'");
  });

  it('nextPollInterval doubles the wait and never exceeds the cap', () => {
    expect(nextPollInterval(250, 2_000)).toBe(500);
    expect(nextPollInterval(1_500, 2_000)).toBe(2_000);
    expect(nextPollInterval(2_000, 2_000)).toBe(2_000);
  });

  it('readHeader returns the column names, and an empty list when there is no header row', () => {
    expect(readHeader(header)).toEqual(['day', 'active_users']);
    expect(readHeader(undefined)).toEqual([]);
  });

  it('readHeader turns a missing cell label into an empty string', () => {
    expect(readHeader({ Data: [{}, { VarCharValue: 'x' }] })).toEqual(['', 'x']);
  });

  it('toRows fills a missing cell with null instead of dropping the column', () => {
    const rows: ResultRow[] = [{ Data: [{ VarCharValue: 'a' }] }, {}];
    expect(toRows(['day', 'users'], rows)).toEqual([
      { day: 'a', users: null },
      { day: null, users: null },
    ]);
  });

  it('toRows returns an empty list for no data rows', () => {
    expect(toRows(['day'], [])).toEqual([]);
  });
});

describe('AthenaQueryRunner', () => {
  beforeEach(() => {
    athena.reset();
  });

  it('starts the query with bound parameters and the workgroup, then maps rows', async () => {
    athena.on(StartQueryExecutionCommand).resolves({ QueryExecutionId: 'q-1' });
    athena
      .on(GetQueryExecutionCommand)
      .resolvesOnce({ QueryExecution: { Status: { State: 'RUNNING' } } })
      .resolves({ QueryExecution: { Status: { State: 'SUCCEEDED' } } });
    athena.on(GetQueryResultsCommand).resolves({
      ResultSet: { Rows: [header, row('2026-11-01', '7'), row('2026-11-02', '9')] },
    });
    const { runner, sleeps } = makeRunner();

    const rows = await runner.run({ sql: 'SELECT 1 WHERE app_id = ?', params });

    expect(rows).toEqual([
      { day: '2026-11-01', active_users: '7' },
      { day: '2026-11-02', active_users: '9' },
    ]);
    const start = athena.commandCalls(StartQueryExecutionCommand)[0]?.args[0].input;
    // Regression: unquoted parameters made every real query fail in Athena.
    expect(start?.ExecutionParameters).toEqual(["'bible_widget'", "'2026-11-01'", "'2026-11-30'"]);
    expect(start?.WorkGroup).toBe('analytics');
    expect(start?.QueryExecutionContext?.Database).toBe('mel_lake');
    // One RUNNING poll means one backoff sleep before the SUCCEEDED poll.
    expect(sleeps).toEqual([10]);
  });

  it('reads every page and treats only the first page header as column names', async () => {
    athena.on(StartQueryExecutionCommand).resolves({ QueryExecutionId: 'q-2' });
    athena
      .on(GetQueryExecutionCommand)
      .resolves({ QueryExecution: { Status: { State: 'SUCCEEDED' } } });
    athena
      .on(GetQueryResultsCommand, { NextToken: undefined })
      .resolves({ ResultSet: { Rows: [header, row('a', '1')] }, NextToken: 'page-2' });
    athena
      .on(GetQueryResultsCommand, { NextToken: 'page-2' })
      .resolves({ ResultSet: { Rows: [row('b', '2')] } });
    const { runner } = makeRunner();

    const rows = await runner.run({ sql: 'SELECT 1', params });

    expect(rows).toEqual([
      { day: 'a', active_users: '1' },
      { day: 'b', active_users: '2' },
    ]);
  });

  it('throws QueryFailedError with the state only, never the SQL text', async () => {
    athena.on(StartQueryExecutionCommand).resolves({ QueryExecutionId: 'q-3' });
    athena.on(GetQueryExecutionCommand).resolves({
      QueryExecution: { Status: { State: 'FAILED', StateChangeReason: 'SYNTAX_ERROR' } },
    });
    const { runner } = makeRunner();

    const error = await failureOf(runner.run({ sql: 'SELECT secret_column', params }));

    expect(error).toBeInstanceOf(QueryFailedError);
    expect((error as Error).message).toBe('athena query failed');
    expect((error as Error).message).not.toContain('secret_column');
  });

  it('reports a cancelled query as a failure with its own state name', async () => {
    athena.on(StartQueryExecutionCommand).resolves({ QueryExecutionId: 'q-6' });
    athena
      .on(GetQueryExecutionCommand)
      .resolves({ QueryExecution: { Status: { State: 'CANCELLED' } } });
    const { runner } = makeRunner();

    const error = await failureOf(runner.run({ sql: 'SELECT 1', params }));

    expect(error).toBeInstanceOf(QueryFailedError);
    expect((error as Error).message).toBe('athena query cancelled');
  });

  it('stops the query and throws QueryTimeoutError when the deadline passes', async () => {
    athena.on(StartQueryExecutionCommand).resolves({ QueryExecutionId: 'q-4' });
    athena
      .on(GetQueryExecutionCommand)
      .resolves({ QueryExecution: { Status: { State: 'RUNNING' } } });
    athena.on(StopQueryExecutionCommand).resolves({});
    let clock = 0;
    const { runner } = makeRunner({ timeoutMs: 1_000, now: () => (clock += 600) });

    await expect(runner.run({ sql: 'SELECT 1', params })).rejects.toBeInstanceOf(QueryTimeoutError);

    expect(athena.commandCalls(StopQueryExecutionCommand)).toHaveLength(1);
    expect(athena.commandCalls(GetQueryResultsCommand)).toHaveLength(0);
  });

  it('still reports the timeout when the stop call itself fails', async () => {
    // Regression: a failing StopQueryExecution used to replace the timeout with a 500.
    athena.on(StartQueryExecutionCommand).resolves({ QueryExecutionId: 'q-7' });
    athena
      .on(GetQueryExecutionCommand)
      .resolves({ QueryExecution: { Status: { State: 'RUNNING' } } });
    athena.on(StopQueryExecutionCommand).rejects(sdkError('InvalidRequestException'));
    let clock = 0;
    const { runner } = makeRunner({ timeoutMs: 1_000, now: () => (clock += 600) });

    const error = await failureOf(runner.run({ sql: 'SELECT 1', params }));

    expect(error).toBeInstanceOf(QueryTimeoutError);
  });

  it('reports a failed stop through onStopFailure, so an operator knows the query may still run', async () => {
    // A timeout that quietly leaves the query running is the costly case. It must reach the logs.
    athena.on(StartQueryExecutionCommand).resolves({ QueryExecutionId: 'q-10' });
    athena
      .on(GetQueryExecutionCommand)
      .resolves({ QueryExecution: { Status: { State: 'RUNNING' } } });
    athena.on(StopQueryExecutionCommand).rejects(sdkError('InvalidRequestException'));
    const reports: { id: string; reason: string }[] = [];
    let clock = 0;
    const { runner } = makeRunner({
      timeoutMs: 1_000,
      now: () => (clock += 600),
      onStopFailure: (id, reason) => reports.push({ id, reason }),
    });

    await failureOf(runner.run({ sql: 'SELECT secret FROM t', params }));

    expect(reports).toEqual([{ id: 'q-10', reason: 'athena api error: InvalidRequestException' }]);
    expect(JSON.stringify(reports)).not.toContain('secret');
  });

  it('turns an SDK error on start into QueryFailedError that names only the error', async () => {
    athena
      .on(StartQueryExecutionCommand)
      .rejects(sdkError('ThrottlingException', 'Rate exceeded for SELECT secret FROM t'));
    const { runner } = makeRunner();

    const error = await failureOf(runner.run({ sql: 'SELECT 1', params }));

    expect(error).toBeInstanceOf(QueryFailedError);
    expect((error as Error).message).toBe('athena api error: ThrottlingException');
    expect((error as Error).message).not.toContain('secret');
  });

  it('turns an SDK error while polling into QueryFailedError', async () => {
    athena.on(StartQueryExecutionCommand).resolves({ QueryExecutionId: 'q-8' });
    athena.on(GetQueryExecutionCommand).rejects(sdkError('InternalServerException'));
    const { runner } = makeRunner();

    const error = await failureOf(runner.run({ sql: 'SELECT 1', params }));

    expect(error).toBeInstanceOf(QueryFailedError);
    expect((error as Error).message).toBe('athena api error: InternalServerException');
  });

  it('stops the query when a status poll is aborted, so an unseen query does not keep running', async () => {
    // Regression: a poll cut short by callTimeoutMs used to rethrow with no stop, leaving the query running.
    athena.on(StartQueryExecutionCommand).resolves({ QueryExecutionId: 'q-13' });
    athena
      .on(GetQueryExecutionCommand)
      .rejects(sdkError('AbortError', 'The operation was aborted'));
    athena.on(StopQueryExecutionCommand).resolves({});
    const { runner } = makeRunner();

    const error = await failureOf(runner.run({ sql: 'SELECT 1', params }));

    expect(error).toBeInstanceOf(QueryFailedError);
    expect((error as Error).message).toBe('athena api error: AbortError');
    const stops = athena.commandCalls(StopQueryExecutionCommand);
    expect(stops).toHaveLength(1);
    expect(stops[0]?.args[0].input.QueryExecutionId).toBe('q-13');
  });

  it('turns an SDK error while reading results into QueryFailedError', async () => {
    athena.on(StartQueryExecutionCommand).resolves({ QueryExecutionId: 'q-9' });
    athena
      .on(GetQueryExecutionCommand)
      .resolves({ QueryExecution: { Status: { State: 'SUCCEEDED' } } });
    athena.on(GetQueryResultsCommand).rejects(sdkError('InvalidRequestException'));
    const { runner } = makeRunner();

    const error = await failureOf(runner.run({ sql: 'SELECT 1', params }));

    expect(error).toBeInstanceOf(QueryFailedError);
  });

  it('fails when Athena returns no query execution id', async () => {
    athena.on(StartQueryExecutionCommand).resolves({});
    const { runner } = makeRunner();

    const error = await failureOf(runner.run({ sql: 'SELECT 1', params }));

    expect(error).toBeInstanceOf(QueryFailedError);
    expect((error as Error).message).toBe('athena returned no query execution id');
  });

  it('caps the poll backoff at maxPollIntervalMs', async () => {
    athena.on(StartQueryExecutionCommand).resolves({ QueryExecutionId: 'q-5' });
    athena
      .on(GetQueryExecutionCommand)
      .resolvesOnce({ QueryExecution: { Status: { State: 'QUEUED' } } })
      .resolvesOnce({ QueryExecution: { Status: { State: 'RUNNING' } } })
      .resolvesOnce({ QueryExecution: { Status: { State: 'RUNNING' } } })
      .resolves({ QueryExecution: { Status: { State: 'SUCCEEDED' } } });
    athena.on(GetQueryResultsCommand).resolves({ ResultSet: { Rows: [header] } });
    const { runner, sleeps } = makeRunner();

    await runner.run({ sql: 'SELECT 1', params });

    expect(sleeps).toEqual([10, 20, 40]);
  });

  it('gives every API call its own abort signal, so no call can hang past its budget', async () => {
    athena.on(StartQueryExecutionCommand).resolves({ QueryExecutionId: 'q-11' });
    athena
      .on(GetQueryExecutionCommand)
      .resolves({ QueryExecution: { Status: { State: 'SUCCEEDED' } } });
    athena.on(GetQueryResultsCommand).resolves({ ResultSet: { Rows: [header] } });
    const { runner } = makeRunner();

    await runner.run({ sql: 'SELECT 1', params });

    // The send stub records the options as the second argument. aws-sdk-client-mock types only the command.
    const options = athena.send
      .getCalls()
      .map((call) => (call.args as unknown[])[1] as { abortSignal?: unknown } | undefined);
    expect(options).toHaveLength(3);
    for (const option of options) {
      expect(option?.abortSignal).toBeInstanceOf(AbortSignal);
    }
  });

  it('fails a call that never returns once callTimeoutMs passes, instead of hanging the request', async () => {
    // The stub never settles on its own. It rejects only when the abort signal fires, as the SDK does.
    athena.send.callsFake(
      (_command, options?: { abortSignal?: AbortSignal }) =>
        new Promise<never>((_resolve, reject) => {
          options?.abortSignal?.addEventListener('abort', () =>
            reject(sdkError('AbortError', 'The operation was aborted')),
          );
        }),
    );
    const { runner } = makeRunner({ callTimeoutMs: 10 });

    const error = await failureOf(runner.run({ sql: 'SELECT 1', params }));

    expect(error).toBeInstanceOf(QueryFailedError);
    expect((error as Error).message).toBe('athena api error: AbortError');
  });

  it('sends a fresh ClientRequestToken with each run, so SDK retries of one start are idempotent', async () => {
    athena.on(StartQueryExecutionCommand).resolves({ QueryExecutionId: 'q-token' });
    athena
      .on(GetQueryExecutionCommand)
      .resolves({ QueryExecution: { Status: { State: 'SUCCEEDED' } } });
    athena.on(GetQueryResultsCommand).resolves({ ResultSet: { Rows: [header] } });
    const { runner } = makeRunner();

    await runner.run({ sql: 'SELECT 1', params });
    await runner.run({ sql: 'SELECT 1', params });

    const tokens = athena
      .commandCalls(StartQueryExecutionCommand)
      .map((call) => call.args[0].input.ClientRequestToken);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    expect(tokens).toHaveLength(2);
    expect(tokens[0]).toMatch(uuid);
    expect(tokens[1]).toMatch(uuid);
    expect(tokens[1]).not.toBe(tokens[0]);
  });
});

describe('createAthenaClient', () => {
  it('retries throttled calls in adaptive mode with a bounded attempt count', async () => {
    const client = createAthenaClient();

    expect(await client.config.maxAttempts()).toBe(5);
    // retryMode is a plain string in the resolved config; maxAttempts is a provider function.
    expect(client.config.retryMode).toBe('adaptive');
  });
});
