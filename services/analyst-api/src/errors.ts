/** Thrown when Athena reports the query failed or was cancelled. */
export class QueryFailedError extends Error {
  override readonly name = 'QueryFailedError';
}

/** Thrown when the query exceeds the configured timeout. The query is stopped before this is raised. */
export class QueryTimeoutError extends Error {
  override readonly name = 'QueryTimeoutError';
}
