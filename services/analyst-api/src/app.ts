import { createHash, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { QueryRunner, Row } from './athena.js';
import { QueryFailedError, QueryTimeoutError } from './errors.js';
import { ConcurrencyLimit, DEFAULT_MAX_CONCURRENT } from './limiter.js';
import { isMetricId, METRICS, type MetricDefinition } from './queries.js';

export interface AppDeps {
  runner: QueryRunner;
  /** Database for `lake` metrics. */
  database: string;
  /** Database for `curated` metrics. */
  curatedDatabase: string;
  /**
   * Shared secret that every metric request must present as `Authorization: Bearer <token>`.
   * Required, with no default, so a deployment cannot run without it.
   */
  apiToken: string;
  /** Optional previous token accepted alongside `apiToken` during zero-downtime rotation. */
  previousApiToken?: string;
  /** Turn on in production so Fastify emits structured request logs. */
  logger?: boolean;
  /** Athena queries this pod may run at once. Extra requests get 503 busy. */
  maxConcurrent?: number;
}

/** Liveness and readiness are called by the kubelet, which sends no credentials. */
const PROBE_ROUTES: ReadonlySet<string> = new Set(['/healthz', '/readyz']);
const BEARER = /^Bearer (.+)$/;
/** A busy pod frees a slot within one Athena query, so a short retry is the right hint. */
const BUSY_RETRY_AFTER_SECONDS = '1';

const APP_ID = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MS_PER_DAY = 86_400_000;
/** Caps the time window so one request cannot scan an unbounded partition range. */
export const MAX_WINDOW_DAYS = 366;

const ParamsSchema = z.object({
  appId: z.string().regex(APP_ID),
  metricId: z.string(),
});

/** The regex checks the shape only: 2026-02-30 matches it but is not a day that exists. */
const isCalendarDay = (value: string): boolean => {
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};

const CalendarDaySchema = z
  .string()
  .regex(DAY)
  .refine(isCalendarDay, { message: 'not a real calendar day' });

const QuerySchema = z
  .object({
    from: CalendarDaySchema,
    to: CalendarDaySchema,
  })
  .refine(({ from, to }) => from <= to, { message: 'from must be on or before to' })
  .refine(({ from, to }) => (Date.parse(to) - Date.parse(from)) / MS_PER_DAY < MAX_WINDOW_DAYS, {
    message: `window must be shorter than ${MAX_WINDOW_DAYS} days`,
  });

export interface MetricRequest {
  readonly appId: string;
  readonly metric: MetricDefinition;
  readonly from: string;
  readonly to: string;
}

export type ParseResult =
  | { readonly ok: true; readonly value: MetricRequest }
  | { readonly ok: false; readonly status: number; readonly body: unknown };

/**
 * Validates the path and query of a metric request. Pure, so every rejection
 * path can be tested without starting a server. Checks run in a fixed order:
 * path shape, then metric id, then query.
 */
export function parseMetricRequest(params: unknown, query: unknown): ParseResult {
  const parsedParams = ParamsSchema.safeParse(params);
  if (!parsedParams.success) {
    return { ok: false, status: 400, body: { error: 'invalid_path' } };
  }
  const { appId, metricId } = parsedParams.data;
  if (!isMetricId(metricId)) {
    return { ok: false, status: 404, body: { error: 'unknown_metric' } };
  }

  const parsedQuery = QuerySchema.safeParse(query);
  if (!parsedQuery.success) {
    const issues = parsedQuery.error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    }));
    return { ok: false, status: 400, body: { error: 'invalid_query', issues } };
  }

  return {
    ok: true,
    value: {
      appId,
      metric: METRICS[metricId],
      from: parsedQuery.data.from,
      to: parsedQuery.data.to,
    },
  };
}

export interface QueryErrorResponse {
  readonly status: number;
  readonly body: { readonly error: string };
  /** True for failures the service did not expect. Those are logged at error level. */
  readonly unexpected: boolean;
}

/** Maps a runner failure to an HTTP answer. Only known errors reveal a reason. */
export function queryErrorResponse(error: unknown): QueryErrorResponse {
  if (error instanceof QueryTimeoutError) {
    return { status: 504, body: { error: 'query_timeout' }, unexpected: false };
  }
  if (error instanceof QueryFailedError) {
    return { status: 502, body: { error: 'query_failed' }, unexpected: false };
  }
  return { status: 500, body: { error: 'internal_error' }, unexpected: true };
}

/**
 * Counts are non-negative integers. Anything else becomes null. `Number('')` is 0 and
 * `Number(' ')` is 0 too, so a plain Number() would turn a blank cell into a false zero.
 */
export function toCount(value: string): number | null {
  return /^\d+$/.test(value) ? Number(value) : null;
}

/** Athena returns every cell as text. Counts are converted once here, so clients never parse strings. */
export function toTypedRow(
  row: Row,
  numeric: readonly string[],
): Record<string, string | number | null> {
  return Object.fromEntries(
    Object.entries(row).map(([column, value]) => [
      column,
      numeric.includes(column) && value !== null ? toCount(value) : value,
    ]),
  );
}

/** Response envelope. `truncated` is true when the catalog row cap cut the result. */
export function toMetricResponse(request: MetricRequest, rows: Row[]) {
  const { maxRows, numeric } = request.metric;
  return {
    metric: request.metric.id,
    app_id: request.appId,
    from: request.from,
    to: request.to,
    truncated: rows.length > maxRows,
    rows: rows.slice(0, maxRows).map((row) => toTypedRow(row, numeric)),
  };
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/**
 * Compares SHA-256 digests, not the raw strings. Both digests are always 32 bytes, so
 * `timingSafeEqual` runs in the same time whatever the presented token's length.
 * Evaluates every active digest so dual-token rotation does not short-circuit timing.
 */
function bearerMatches(header: string | undefined, expectedDigests: readonly Buffer[]): boolean {
  const presented = BEARER.exec(header ?? '')?.[1];
  if (presented === undefined) return false;
  const presentedDigest = sha256(presented);
  let matched = false;
  for (const expected of expectedDigests) {
    if (timingSafeEqual(presentedDigest, expected)) {
      matched = true;
    }
  }
  return matched;
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({
    logger: deps.logger ?? false,
    // Requests here are small query strings. A tight body limit blocks abuse early.
    bodyLimit: 1024,
    // Exceeds AWS ALB / NAT 60 s idle timeout to avoid keep-alive race 502s.
    keepAliveTimeout: 65_000,
    connectionTimeout: 10_000,
  });

  const expectedDigests = [sha256(deps.apiToken)];
  if (deps.previousApiToken !== undefined) {
    expectedDigests.push(sha256(deps.previousApiToken));
  }
  const limiter = new ConcurrencyLimit(deps.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
  // Fail closed: any route that is not a probe needs the token, including unknown paths.
  app.addHook('onRequest', async (request, reply) => {
    if (PROBE_ROUTES.has(request.routeOptions.url ?? '')) return;
    if (!bearerMatches(request.headers.authorization, expectedDigests)) {
      return reply.code(401).header('www-authenticate', 'Bearer').send({ error: 'unauthorized' });
    }
  });

  // Liveness: the process is up. Kubernetes restarts the pod if this fails.
  app.get('/healthz', async () => ({ status: 'ok' }));

  // Readiness: the pod can serve traffic. Kept free of Athena calls on purpose,
  // so an Athena outage does not make every pod unready and restart the fleet.
  app.get('/readyz', async () => ({ status: 'ready' }));

  app.get('/v1/apps/:appId/metrics/:metricId', async (request, reply) => {
    const parsed = parseMetricRequest(request.params, request.query);
    if (!parsed.ok) {
      return reply.code(parsed.status).send(parsed.body);
    }

    // Only valid requests take a slot. Rejected input costs no Athena quota.
    if (!limiter.tryAcquire()) {
      return reply
        .code(503)
        .header('retry-after', BUSY_RETRY_AFTER_SECONDS)
        .send({ error: 'busy' });
    }

    const { metric, appId, from, to } = parsed.value;
    const database = metric.source === 'curated' ? deps.curatedDatabase : deps.database;
    try {
      const rows = await deps.runner.run({
        sql: metric.sql(database),
        params: [appId, from, to],
      });
      return reply.code(200).send(toMetricResponse(parsed.value, rows));
    } catch (error) {
      const failure = queryErrorResponse(error);
      if (failure.unexpected) {
        request.log.error({ err: error, metric: metric.id }, 'unexpected metric failure');
      } else if (failure.status === 502) {
        // The reason is a state name or an SDK error name. Never the SQL or parameters.
        request.log.warn({ metric: metric.id, reason: String(error) }, 'athena query failed');
      }
      return reply.code(failure.status).send(failure.body);
    } finally {
      limiter.release();
    }
  });

  return app;
}
