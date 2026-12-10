import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';

/** Route the REST API passes in `event.resource` for the batch endpoint. */
export const BATCH_RESOURCE = '/v1/events/batch';

export interface Issue {
  readonly path: string;
  readonly code: string;
}

export function json(
  statusCode: number,
  body: unknown,
  headers: Record<string, string> = {},
): APIGatewayProxyResult {
  return {
    statusCode,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  };
}

/**
 * Returns the raw request bytes, or null when there is no body at all. API
 * Gateway base64-encodes some bodies, so decode those first.
 */
export function readBody(event: APIGatewayProxyEvent): Buffer | null {
  if (event.body === null || event.body === undefined) return null;
  return event.isBase64Encoded
    ? Buffer.from(event.body, 'base64')
    : Buffer.from(event.body, 'utf8');
}

export type JsonParseResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false };

export function parseJsonBody(body: Buffer): JsonParseResult {
  try {
    return { ok: true, value: JSON.parse(body.toString('utf8')) };
  } catch {
    return { ok: false };
  }
}

/**
 * Field paths and rule codes only. Echoing submitted values could leak
 * pseudonymous ids or properties into the response and the logs.
 */
export function issuesFrom(
  zodIssues: readonly { path: readonly PropertyKey[]; code: string }[],
): Issue[] {
  return zodIssues.map((issue) => ({
    path: issue.path.map(String).join('.'),
    code: issue.code,
  }));
}
