import { gunzipSync } from 'node:zlib';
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

/** True when the client declares `Content-Encoding: gzip` (case-insensitive header keys). */
export function isGzipRequest(event: APIGatewayProxyEvent): boolean {
  const headers = event.headers;
  if (!headers) return false;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'content-encoding' && value !== undefined) {
      return value.split(',').some((token) => token.trim().toLowerCase() === 'gzip');
    }
  }
  return false;
}

export type BodyDecodeResult =
  | { readonly ok: true; readonly buffer: Buffer }
  | { readonly ok: false; readonly reason: 'too_large' | 'invalid_gzip'; readonly bytes: number };

/**
 * Enforces `maxBytes` on both compressed and uncompressed sizes so gzipped mobile
 * batches save bandwidth without exposing Lambda to zip-bomb memory exhaustion.
 */
export function decodeBodyBytes(
  body: Buffer,
  gzipEncoded: boolean,
  maxBytes: number,
): BodyDecodeResult {
  if (body.byteLength > maxBytes) {
    return { ok: false, reason: 'too_large', bytes: body.byteLength };
  }
  if (!gzipEncoded) {
    return { ok: true, buffer: body };
  }
  try {
    const buffer = gunzipSync(body, { maxOutputLength: maxBytes });
    return { ok: true, buffer };
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code === 'ERR_BUFFER_TOO_LARGE' || code === 'ERR_MEMORY_LIMIT_EXCEEDED') {
      return { ok: false, reason: 'too_large', bytes: maxBytes + 1 };
    }
    return { ok: false, reason: 'invalid_gzip', bytes: body.byteLength };
  }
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
