import { z } from 'zod';

/** Glue database names: lowercase, digits, underscore. */
const databaseName = /^[a-z_][a-z0-9_]{0,127}$/;
/** Athena workgroup names allow hyphens, which the CDK data stack uses (for example mel-sandbox-analytics). */
const workGroupName = /^[A-Za-z0-9_.-]{1,128}$/;
const appIdPattern = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const tokenSchema = z.string().min(32).max(512);

const appTokensSchema = z.string().transform((raw, ctx): Record<string, string> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    ctx.addIssue({ code: 'custom', message: 'must be valid JSON object' });
    return z.NEVER;
  }
  const record = z.record(z.string().regex(appIdPattern), tokenSchema).safeParse(parsed);
  if (!record.success) {
    ctx.addIssue({ code: 'custom', message: 'invalid app token map' });
    return z.NEVER;
  }
  return record.data;
});

/**
 * Environment contract for the service. Validated at startup, so a typo in the
 * Helm values fails the pod immediately instead of on the first query.
 */
const ConfigSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  ATHENA_WORKGROUP: z.string().regex(workGroupName),
  /** Bronze lake database for the lake metrics (near-real-time, not deduplicated). */
  ATHENA_DATABASE: z.string().regex(databaseName),
  /** Gold database for curated metrics (dbt marts, built once a day). */
  ATHENA_CURATED_DATABASE: z.string().regex(databaseName),
  /** Hard ceiling for one query. Athena keeps running after a client gives up, so we stop it ourselves. */
  ATHENA_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
  /**
   * Athena queries one pod may run at once. Pods × this value must stay under the account's
   * Athena DML quota, so the cap is small. Extra requests get 503 busy and retry later.
   */
  ATHENA_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  /** TTL for Gold curated metric responses (ms). Set to 0 to disable caching. */
  CACHE_CURATED_TTL_MS: z.coerce.number().int().min(0).max(86_400_000).default(300_000),
  /** TTL for Bronze near-real-time metric responses (ms). Set to 0 to disable caching. */
  CACHE_LAKE_TTL_MS: z.coerce.number().int().min(0).max(3_600_000).default(30_000),
  /**
   * Bearer token for metric requests. Read from a Kubernetes Secret, never from the chart values.
   * 32 characters is the floor, which a random 128-bit hex string clears.
   */
  ANALYST_API_TOKEN: tokenSchema,
  /**
   * Optional previous bearer token accepted during zero-downtime secret rotation.
   * When present, must satisfy the same strength bounds as ANALYST_API_TOKEN.
   */
  ANALYST_API_PREVIOUS_TOKEN: tokenSchema.optional(),
  /**
   * Optional JSON map of `app_id -> token` for per-app scoped read access (multi-tenant isolation).
   */
  ANALYST_API_APP_TOKENS: appTokensSchema.optional(),
});

export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.join('.')).join(', ');
    throw new Error(`invalid configuration: ${fields}`);
  }
  return parsed.data;
}
