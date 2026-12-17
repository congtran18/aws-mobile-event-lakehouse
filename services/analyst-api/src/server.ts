import { buildApp } from './app.js';
import { AthenaQueryRunner, createAthenaClient } from './athena.js';
import { loadConfig } from './config.js';
import { installShutdownHandlers } from './shutdown.js';

/**
 * Process entry point. This file only wires real dependencies. The logic lives
 * in modules that tests can reach without starting a process.
 */

const config = loadConfig(process.env);

const runner = new AthenaQueryRunner(createAthenaClient(), {
  workGroup: config.ATHENA_WORKGROUP,
  database: config.ATHENA_DATABASE,
  timeoutMs: config.ATHENA_TIMEOUT_MS,
  // Goes to the same log stream as request logs. The closure runs later, after `app` exists.
  onStopFailure: (queryExecutionId, reason) => {
    app.log.error({ queryExecutionId, reason }, 'athena query may still run after its timeout');
  },
});

const app = buildApp({
  runner,
  database: config.ATHENA_DATABASE,
  curatedDatabase: config.ATHENA_CURATED_DATABASE,
  apiToken: config.ANALYST_API_TOKEN,
  ...(config.ANALYST_API_PREVIOUS_TOKEN !== undefined
    ? { previousApiToken: config.ANALYST_API_PREVIOUS_TOKEN }
    : {}),
  ...(config.ANALYST_API_APP_TOKENS !== undefined
    ? { appTokens: config.ANALYST_API_APP_TOKENS }
    : {}),
  maxConcurrent: config.ATHENA_MAX_CONCURRENCY,
  curatedCacheTtlMs: config.CACHE_CURATED_TTL_MS,
  lakeCacheTtlMs: config.CACHE_LAKE_TTL_MS,
  logger: true,
});

installShutdownHandlers(app, process);

await app.listen({ port: config.PORT, host: '0.0.0.0' });
