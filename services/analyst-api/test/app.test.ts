import { describe, expect, it, vi } from 'vitest';
import {
  buildApp,
  MAX_WINDOW_DAYS,
  parseMetricRequest,
  queryErrorResponse,
  toCount,
  toDecimal,
  toMetricResponse,
} from '../src/app.js';
import type { QueryRunner, Row } from '../src/athena.js';
import { QueryFailedError, QueryTimeoutError } from '../src/errors.js';
import { METRICS } from '../src/queries.js';

const DATABASE = 'mel_lake';
const CURATED_DATABASE = 'mel_curated';
const TOKEN = 'a'.repeat(40);
const AUTH = { authorization: `Bearer ${TOKEN}` };

function fakeRunner(rows: Row[] = [{ day: '2026-12-01', active_users: '42' }]) {
  const run = vi.fn<QueryRunner['run']>().mockResolvedValue(rows);
  return { run } satisfies QueryRunner & { run: ReturnType<typeof vi.fn> };
}

function setup(runner = fakeRunner()) {
  const app = buildApp({
    runner,
    database: DATABASE,
    curatedDatabase: CURATED_DATABASE,
    apiToken: TOKEN,
  });
  return { app, runner };
}

const ok = '/v1/apps/bible_widget/metrics/daily_active_users?from=2026-11-01&to=2026-11-30';

describe('cohort_retention (Gold)', () => {
  const retention = '/v1/apps/bible_widget/metrics/cohort_retention?from=2026-11-01&to=2026-11-30';

  it('reads the curated database and never the Bronze lake', async () => {
    const { app, runner } = setup();

    await app.inject({ method: 'GET', url: retention, headers: AUTH });

    const sql = runner.run.mock.calls[0]?.[0].sql ?? '';
    expect(sql).toContain(`${CURATED_DATABASE}.gold_user_retention`);
    expect(sql).not.toContain(`${DATABASE}.`);
  });

  it('binds the window as strings and casts them to DATE in the SQL', async () => {
    const { app, runner } = setup();

    await app.inject({ method: 'GET', url: retention, headers: AUTH });

    const call = runner.run.mock.calls[0]?.[0];
    expect(call?.params).toEqual(['bible_widget', '2026-11-01', '2026-11-30']);
    expect(call?.sql).toContain('CAST(? AS DATE)');
  });

  it('keeps the lake metrics on the lake database', async () => {
    const { app, runner } = setup();

    await app.inject({ method: 'GET', url: ok, headers: AUTH });

    expect(runner.run.mock.calls[0]?.[0].sql).toContain(`${DATABASE}.events`);
  });

  it('routes curated_daily_active_users and curated_event_counts to the curated Gold marts', async () => {
    const runner = fakeRunner([{ day: '2026-11-01', active_users: '42', total_events: '120' }]);
    const { app } = setup(runner);

    const dauRes = await app.inject({
      method: 'GET',
      url: '/v1/apps/bible_widget/metrics/curated_daily_active_users?from=2026-11-01&to=2026-11-30',
      headers: AUTH,
    });
    expect(dauRes.statusCode).toBe(200);
    expect(runner.run.mock.calls[0]?.[0].sql).toContain(
      `${CURATED_DATABASE}.gold_daily_active_users`,
    );
    expect(dauRes.json().rows).toEqual([
      { day: '2026-11-01', active_users: 42, total_events: 120 },
    ]);

    runner.run.mockResolvedValueOnce([{ event_name: 'app_open', event_count: '95' }]);
    const countsRes = await app.inject({
      method: 'GET',
      url: '/v1/apps/bible_widget/metrics/curated_event_counts?from=2026-11-01&to=2026-11-30',
      headers: AUTH,
    });
    expect(countsRes.statusCode).toBe(200);
    expect(runner.run.mock.calls[1]?.[0].sql).toContain(`${CURATED_DATABASE}.gold_event_counts`);
    expect(countsRes.json().rows).toEqual([{ event_name: 'app_open', event_count: 95 }]);
  });

  it('routes curated_monetization and curated_version_health with decimal revenue formatting', async () => {
    const runner = fakeRunner([
      {
        day: '2026-11-01',
        ad_impressions: '100',
        ad_clicks: '5',
        ad_revenue_usd: '12.5',
        iap_transactions: '2',
        iap_revenue_usd: '9.98',
        paying_users: '2',
        total_revenue_usd: '22.48',
      },
    ]);
    const { app } = setup(runner);

    const monRes = await app.inject({
      method: 'GET',
      url: '/v1/apps/bible_widget/metrics/curated_monetization?from=2026-11-01&to=2026-11-30',
      headers: AUTH,
    });
    expect(monRes.statusCode).toBe(200);
    expect(monRes.json().rows).toEqual([
      {
        day: '2026-11-01',
        ad_impressions: 100,
        ad_clicks: 5,
        ad_revenue_usd: 12.5,
        iap_transactions: 2,
        iap_revenue_usd: 9.98,
        paying_users: 2,
        total_revenue_usd: 22.48,
      },
    ]);

    runner.run.mockResolvedValueOnce([
      {
        day: '2026-11-01',
        platform: 'ios',
        app_version: '2.1.0',
        active_users: '50',
        sessions: '75',
        total_events: '400',
        error_events: '1',
      },
    ]);
    const verRes = await app.inject({
      method: 'GET',
      url: '/v1/apps/bible_widget/metrics/curated_version_health?from=2026-11-01&to=2026-11-30',
      headers: AUTH,
    });
    expect(verRes.statusCode).toBe(200);
    expect(verRes.json().rows).toEqual([
      {
        day: '2026-11-01',
        platform: 'ios',
        app_version: '2.1.0',
        active_users: 50,
        sessions: 75,
        total_events: 400,
        error_events: 1,
      },
    ]);
  });

  it('returns counts as integers and leaves the retention rate to the client', async () => {
    const runner = fakeRunner([
      { cohort_day: '2026-11-01', day_number: '7', cohort_users: '120', retained_users: '18' },
    ]);
    const { app } = setup(runner);

    const res = await app.inject({ method: 'GET', url: retention, headers: AUTH });

    expect(res.json().rows).toEqual([
      { cohort_day: '2026-11-01', day_number: 7, cohort_users: 120, retained_users: 18 },
    ]);
  });
});

describe('metrics route', () => {
  it('runs the catalog SQL and binds app and window as parameters', async () => {
    const { app, runner } = setup();

    const res = await app.inject({ method: 'GET', url: ok, headers: AUTH });

    expect(res.statusCode).toBe(200);
    expect(runner.run).toHaveBeenCalledTimes(1);
    const call = runner.run.mock.calls[0]?.[0];
    expect(call?.params).toEqual(['bible_widget', '2026-11-01', '2026-11-30']);
    expect(call?.sql).toContain(`${DATABASE}.events`);
    // The raw app id must never be spliced into the SQL text.
    expect(call?.sql).not.toContain('bible_widget');
  });

  it('returns the rows in a stable envelope, with counts as numbers', async () => {
    const { app } = setup();

    const res = await app.inject({ method: 'GET', url: ok, headers: AUTH });

    expect(res.json()).toEqual({
      metric: 'daily_active_users',
      app_id: 'bible_widget',
      from: '2026-11-01',
      to: '2026-11-30',
      truncated: false,
      rows: [{ day: '2026-12-01', active_users: 42 }],
    });
  });

  it('asks the database for one row more than the cap, so truncation is visible', async () => {
    const { app, runner } = setup();

    await app.inject({ method: 'GET', url: ok, headers: AUTH });

    const call = runner.run.mock.calls[0]?.[0];
    expect(call?.sql).toContain(`LIMIT ${METRICS.daily_active_users.maxRows + 1}`);
  });

  it('trims rows to the metric row cap and sets truncated', async () => {
    const many = Array.from({ length: 500 }, (_, i) => ({ day: String(i), active_users: '1' }));
    const { app } = setup(fakeRunner(many));

    const res = await app.inject({ method: 'GET', url: ok, headers: AUTH });

    expect(res.json().rows).toHaveLength(366);
    expect(res.json().truncated).toBe(true);
  });

  it('counts distinct event ids, so retried copies of one event are counted once', async () => {
    const { app, runner } = setup();

    await app.inject({
      method: 'GET',
      url: '/v1/apps/bible_widget/metrics/event_counts?from=2026-11-01&to=2026-11-30',
      headers: AUTH,
    });

    const call = runner.run.mock.calls[0]?.[0];
    expect(call?.sql).toContain('COUNT(DISTINCT event_id)');
    expect(call?.sql).not.toContain('COUNT(*)');
  });

  it('rejects a malformed app id with 400 before touching Athena', async () => {
    const { app, runner } = setup();

    const res = await app.inject({
      method: 'GET',
      url: '/v1/apps/Bad%20Id!/metrics/daily_active_users?from=2026-11-01&to=2026-11-30',
      headers: AUTH,
    });

    expect(res.statusCode).toBe(400);
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('returns 404 for a metric that is not in the catalog', async () => {
    const { app, runner } = setup();

    const res = await app.inject({
      method: 'GET',
      url: '/v1/apps/bible_widget/metrics/drop_table?from=2026-11-01&to=2026-11-30',
      headers: AUTH,
    });

    expect(res.statusCode).toBe(404);
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('rejects a date that is not yyyy-mm-dd', async () => {
    const { app, runner } = setup();

    const res = await app.inject({
      method: 'GET',
      url: '/v1/apps/bible_widget/metrics/daily_active_users?from=2026-11-1&to=2026-11-30',
      headers: AUTH,
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_query');
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('rejects a date that has the right shape but is not a real day', async () => {
    const runner = fakeRunner();
    const { app } = setup(runner);

    const res = await app.inject({
      method: 'GET',
      url: '/v1/apps/bible_widget/metrics/daily_active_users?from=2026-02-30&to=2026-03-01',
      headers: AUTH,
    });

    expect(res.statusCode).toBe(400);
    const paths = res.json().issues.map((issue: { path: string }) => issue.path);
    expect(paths).toContain('from');
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('rejects a reversed date range', async () => {
    const { app } = setup();

    const res = await app.inject({
      method: 'GET',
      url: '/v1/apps/bible_widget/metrics/daily_active_users?from=2026-11-30&to=2026-11-01',
      headers: AUTH,
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().issues[0].message).toContain('on or before');
  });

  it('bounds the window at 366 days to limit scanned partitions', async () => {
    const { app } = setup();
    const url = (to: string) =>
      `/v1/apps/bible_widget/metrics/daily_active_users?from=2025-01-01&to=${to}`;

    // 2025-01-01 to 2026-01-01 is 365 days: allowed.
    const allowed = await app.inject({ method: 'GET', url: url('2026-01-01'), headers: AUTH });
    expect(allowed.statusCode).toBe(200);

    // 2025-01-01 to 2026-01-02 is 366 days: rejected.
    const res = await app.inject({ method: 'GET', url: url('2026-01-02'), headers: AUTH });
    expect(res.statusCode).toBe(400);
    expect(res.json().issues[0].message).toContain(`shorter than ${MAX_WINDOW_DAYS} days`);
  });

  it('maps a query timeout to 504', async () => {
    const runner = fakeRunner();
    runner.run.mockRejectedValue(new QueryTimeoutError('slow'));
    const { app } = setup(runner);

    const res = await app.inject({ method: 'GET', url: ok, headers: AUTH });

    expect(res.statusCode).toBe(504);
    expect(res.json()).toEqual({ error: 'query_timeout' });
  });

  it('maps a failed Athena query to 502 without leaking the reason', async () => {
    const runner = fakeRunner();
    runner.run.mockRejectedValue(new QueryFailedError('athena query failed'));
    const { app } = setup(runner);

    const res = await app.inject({ method: 'GET', url: ok, headers: AUTH });

    expect(res.statusCode).toBe(502);
    expect(res.body).not.toContain('athena');
  });

  it('maps an unexpected error to 500 without echoing its message', async () => {
    const runner = fakeRunner();
    runner.run.mockRejectedValue(new Error('connection to 10.0.0.5 refused'));
    const { app } = setup(runner);

    const res = await app.inject({ method: 'GET', url: ok, headers: AUTH });

    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: 'internal_error' });
    expect(res.body).not.toContain('10.0.0.5');
  });
});

describe('authentication', () => {
  it('rejects a metric request with no Authorization header, before touching Athena', async () => {
    const { app, runner } = setup();

    const res = await app.inject({ method: 'GET', url: ok });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'unauthorized' });
    expect(res.headers['www-authenticate']).toBe('Bearer');
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('rejects a wrong token, whether it is shorter, longer, or the same length', async () => {
    const { app, runner } = setup();
    const wrongTokens = ['b'.repeat(40), 'a'.repeat(39), 'a'.repeat(41), TOKEN.slice(0, 20)];

    for (const token of wrongTokens) {
      const res = await app.inject({
        method: 'GET',
        url: ok,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode, token).toBe(401);
    }
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('rejects another auth scheme that carries the right secret', async () => {
    const { app } = setup();

    const res = await app.inject({
      method: 'GET',
      url: ok,
      headers: { authorization: `Basic ${TOKEN}` },
    });

    expect(res.statusCode).toBe(401);
  });

  it('never echoes the presented token in the rejection', async () => {
    const { app } = setup();
    const presented = 'c'.repeat(40);

    const res = await app.inject({
      method: 'GET',
      url: ok,
      headers: { authorization: `Bearer ${presented}` },
    });

    expect(res.body).not.toContain(presented);
    expect(res.body).not.toContain(TOKEN);
  });

  it('accepts both current and previous token during zero-downtime rotation', async () => {
    const previousToken = 'p'.repeat(40);
    const runner = fakeRunner();
    const app = buildApp({
      runner,
      database: DATABASE,
      curatedDatabase: CURATED_DATABASE,
      apiToken: TOKEN,
      previousApiToken: previousToken,
    });

    const currentRes = await app.inject({ method: 'GET', url: ok, headers: AUTH });
    const prevRes = await app.inject({
      method: 'GET',
      url: ok,
      headers: { authorization: `Bearer ${previousToken}` },
    });
    const badRes = await app.inject({
      method: 'GET',
      url: ok,
      headers: { authorization: `Bearer ${'z'.repeat(40)}` },
    });

    expect(currentRes.statusCode).toBe(200);
    expect(prevRes.statusCode).toBe(200);
    expect(badRes.statusCode).toBe(401);
  });

  it('enforces per-app scoped tokens with 403 for other apps while admin token reads any app', async () => {
    const appToken = 's'.repeat(40);
    const runner = fakeRunner();
    const app = buildApp({
      runner,
      database: DATABASE,
      curatedDatabase: CURATED_DATABASE,
      apiToken: TOKEN,
      appTokens: { bible_widget: appToken },
    });

    const allowed = await app.inject({
      method: 'GET',
      url: ok,
      headers: { authorization: `Bearer ${appToken}` },
    });
    expect(allowed.statusCode).toBe(200);

    const forbidden = await app.inject({
      method: 'GET',
      url: '/v1/apps/other_app/metrics/daily_active_users?from=2026-11-01&to=2026-11-30',
      headers: { authorization: `Bearer ${appToken}` },
    });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json()).toEqual({ error: 'forbidden' });

    const adminOther = await app.inject({
      method: 'GET',
      url: '/v1/apps/other_app/metrics/daily_active_users?from=2026-11-01&to=2026-11-30',
      headers: AUTH,
    });
    expect(adminOther.statusCode).toBe(200);
  });

  it('serves cached responses without consuming Athena slots and sets x-cache headers', async () => {
    const runner = fakeRunner();
    let clock = 1_000;
    const app = buildApp({
      runner,
      database: DATABASE,
      curatedDatabase: CURATED_DATABASE,
      apiToken: TOKEN,
      curatedCacheTtlMs: 60_000,
      now: () => clock,
    });

    const retention =
      '/v1/apps/bible_widget/metrics/cohort_retention?from=2026-11-01&to=2026-11-30';
    const first = await app.inject({ method: 'GET', url: retention, headers: AUTH });
    expect(first.statusCode).toBe(200);
    expect(first.headers['x-cache']).toBe('MISS');

    const second = await app.inject({ method: 'GET', url: retention, headers: AUTH });
    expect(second.statusCode).toBe(200);
    expect(second.headers['x-cache']).toBe('HIT');
    expect(runner.run).toHaveBeenCalledTimes(1);

    clock += 61_000;
    const third = await app.inject({ method: 'GET', url: retention, headers: AUTH });
    expect(third.headers['x-cache']).toBe('MISS');
    expect(runner.run).toHaveBeenCalledTimes(2);
  });

  it('applies to unknown paths too, so a probe-like path cannot skip the check', async () => {
    const { app } = setup();

    const res = await app.inject({ method: 'GET', url: '/v1/anything-else' });

    expect(res.statusCode).toBe(401);
  });
});

describe('parseMetricRequest', () => {
  const params = { appId: 'bible_widget', metricId: 'daily_active_users' };
  const query = { from: '2026-11-01', to: '2026-11-30' };

  it('returns the validated request for good input', () => {
    const result = parseMetricRequest(params, query);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.appId).toBe('bible_widget');
      expect(result.value.metric.id).toBe('daily_active_users');
      expect(result.value.from).toBe('2026-11-01');
    }
  });

  it('checks the path before the query, so a bad app id wins over a bad date', () => {
    const result = parseMetricRequest({ ...params, appId: 'X' }, { from: 'bad', to: 'bad' });

    expect(result).toMatchObject({ ok: false, status: 400, body: { error: 'invalid_path' } });
  });

  it('answers 404 for an unknown metric before it looks at the query', () => {
    const result = parseMetricRequest({ ...params, metricId: 'nope' }, { from: 'bad', to: 'bad' });

    expect(result).toMatchObject({ ok: false, status: 404, body: { error: 'unknown_metric' } });
  });

  it('lists the failing query fields with their messages', () => {
    const result = parseMetricRequest(params, { from: '2026-11-30', to: '2026-11-01' });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(400);
      expect(result.body).toMatchObject({ error: 'invalid_query' });
    }
  });
});

describe('queryErrorResponse', () => {
  it('maps the known runner errors to their HTTP status', () => {
    expect(queryErrorResponse(new QueryTimeoutError('x'))).toMatchObject({
      status: 504,
      unexpected: false,
    });
    expect(queryErrorResponse(new QueryFailedError('x'))).toMatchObject({
      status: 502,
      unexpected: false,
    });
  });

  it('treats anything else as unexpected and answers 500', () => {
    expect(queryErrorResponse(new TypeError('boom'))).toEqual({
      status: 500,
      body: { error: 'internal_error' },
      unexpected: true,
    });
    expect(queryErrorResponse('not even an error').status).toBe(500);
  });
});

describe('toMetricResponse', () => {
  const request = {
    appId: 'bible_widget',
    metric: METRICS.event_counts,
    from: '2026-11-01',
    to: '2026-11-30',
  };

  it('is not truncated when rows fit under the cap', () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ event_name: `e${i}` }));
    expect(toMetricResponse(request, rows).truncated).toBe(false);
  });

  it('is truncated only when rows exceed the cap, and keeps the first cap rows', () => {
    const rows = Array.from({ length: 101 }, (_, i) => ({ event_name: `e${i}` }));
    const body = toMetricResponse(request, rows);

    expect(body.truncated).toBe(true);
    expect(body.rows).toHaveLength(METRICS.event_counts.maxRows);
    expect(body.rows[0]).toEqual({ event_name: 'e0' });
  });

  it('converts the numeric column to a number and leaves text columns alone', () => {
    const body = toMetricResponse(request, [{ event_name: 'purchase', event_count: '7' }]);

    expect(body.rows[0]).toEqual({ event_name: 'purchase', event_count: 7 });
  });

  it('keeps a null count as null rather than turning it into zero', () => {
    const body = toMetricResponse(request, [{ event_name: 'x', event_count: null }]);

    expect(body.rows[0]).toEqual({ event_name: 'x', event_count: null });
  });
});

describe('toCount', () => {
  it('accepts plain non-negative integer text', () => {
    expect(toCount('42')).toBe(42);
    expect(toCount('0')).toBe(0);
  });

  it('turns blank and non-integer cells into null, never a false zero or a wrong number', () => {
    // Number('') and Number(' ') are both 0, so a blank cell would otherwise look like zero users.
    expect(toCount('')).toBeNull();
    expect(toCount(' ')).toBeNull();
    expect(toCount('1e3')).toBeNull();
    expect(toCount('1.5')).toBeNull();
    expect(toCount('-1')).toBeNull();
    expect(toCount('abc')).toBeNull();
  });
});

describe('toDecimal', () => {
  it('accepts finite decimal values and turns blank/invalid cells into null', () => {
    expect(toDecimal('12.50')).toBe(12.5);
    expect(toDecimal('0')).toBe(0);
    expect(toDecimal('')).toBeNull();
    expect(toDecimal('abc')).toBeNull();
  });
});

describe('concurrency cap', () => {
  it('answers 503 busy with a retry hint when the pod is already running its limit', async () => {
    let finish!: (rows: Row[]) => void;
    const runner = fakeRunner();
    runner.run.mockImplementationOnce(
      () =>
        new Promise<Row[]>((resolve) => {
          finish = resolve;
        }),
    );
    const app = buildApp({
      runner,
      database: DATABASE,
      curatedDatabase: CURATED_DATABASE,
      apiToken: TOKEN,
      maxConcurrent: 1,
    });

    const first = app.inject({ method: 'GET', url: ok, headers: AUTH });
    await vi.waitFor(() => expect(runner.run).toHaveBeenCalledTimes(1));

    const busy = await app.inject({ method: 'GET', url: ok, headers: AUTH });

    expect(busy.statusCode).toBe(503);
    expect(busy.headers['retry-after']).toBe('1');
    expect(busy.json()).toEqual({ error: 'busy' });
    // The rejected request never reached Athena.
    expect(runner.run).toHaveBeenCalledTimes(1);

    finish([{ day: '2026-12-01', active_users: '1' }]);
    expect((await first).statusCode).toBe(200);
  });

  it('frees the slot when a query fails, so the next request is not stuck behind it', async () => {
    const runner = fakeRunner();
    runner.run.mockRejectedValueOnce(new QueryFailedError('athena query failed'));
    const app = buildApp({
      runner,
      database: DATABASE,
      curatedDatabase: CURATED_DATABASE,
      apiToken: TOKEN,
      maxConcurrent: 1,
    });

    expect((await app.inject({ method: 'GET', url: ok, headers: AUTH })).statusCode).toBe(502);
    expect((await app.inject({ method: 'GET', url: ok, headers: AUTH })).statusCode).toBe(200);
  });

  it('does not spend a slot on a request that fails validation', async () => {
    const runner = fakeRunner();
    const app = buildApp({
      runner,
      database: DATABASE,
      curatedDatabase: CURATED_DATABASE,
      apiToken: TOKEN,
      maxConcurrent: 1,
    });

    const bad = '/v1/apps/bible_widget/metrics/daily_active_users?from=2026-13-01&to=2026-12-01';
    expect((await app.inject({ method: 'GET', url: bad, headers: AUTH })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: ok, headers: AUTH })).statusCode).toBe(200);
  });
});

describe('probes', () => {
  it('liveness and readiness do not depend on Athena or the token', async () => {
    const runner = fakeRunner();
    runner.run.mockRejectedValue(new Error('athena down'));
    const { app } = setup(runner);

    expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/readyz' })).statusCode).toBe(200);
    expect(runner.run).not.toHaveBeenCalled();
  });
});
