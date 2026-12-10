import { z } from 'zod';

/**
 * Wire format of one analytics event sent by a mobile app.
 *
 * Versioning rule: never change the meaning of an existing field. Add a new
 * optional field, or bump `schema_version` and keep the old version readable
 * until every client has upgraded.
 */

export const SCHEMA_VERSION = 1 as const;

/** Hard cap per event. The ingest API rejects bigger bodies before parsing. */
export const MAX_EVENT_BYTES = 16 * 1024;

/** Upper bound on custom properties, so one client bug cannot bloat every row. */
export const MAX_PROPERTIES = 50;

export const PLATFORMS = ['ios', 'android', 'web'] as const;
export type Platform = (typeof PLATFORMS)[number];

const snakeCase = /^[a-z][a-z0-9_]{0,63}$/;

export const PropertyValueSchema = z.union([z.string().max(256), z.number().finite(), z.boolean()]);
export type PropertyValue = z.infer<typeof PropertyValueSchema>;

export const AppEventSchema = z.strictObject({
  schema_version: z.literal(SCHEMA_VERSION),
  /** Client-generated UUID. Used downstream to deduplicate retried sends. */
  event_id: z.uuid(),
  app_id: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,63}$/),
  event_name: z.string().regex(snakeCase),
  /** When the event happened on the device, in ISO 8601 with an explicit offset. */
  occurred_at: z.iso.datetime({ offset: true }),
  /** Pseudonymous device or user id. Never put raw PII here. */
  user_pseudo_id: z.string().min(1).max(128),
  session_id: z.string().min(1).max(128).optional(),
  platform: z.enum(PLATFORMS),
  app_version: z.string().regex(/^\d+\.\d+\.\d+$/),
  properties: z
    .record(z.string().regex(snakeCase), PropertyValueSchema)
    .refine((props) => Object.keys(props).length <= MAX_PROPERTIES, {
      message: `properties may contain at most ${MAX_PROPERTIES} keys`,
    })
    .default({}),
});

export type AppEvent = z.infer<typeof AppEventSchema>;

/**
 * Bytes one event takes as JSON, the way the ingest API measures it against MAX_EVENT_BYTES.
 * Client and server both call this, so a client can refuse an event the server would reject
 * with 422. TextEncoder runs in browsers and Node alike, which Buffer does not.
 */
export function serializedEventBytes(event: AppEvent): number {
  return new TextEncoder().encode(JSON.stringify(event)).byteLength;
}

/** Most events one batch request may carry. Keeps request validation and packing bounded. */
export const MAX_BATCH_EVENTS = 100;

/** Body of `POST /v1/events/batch`. Each item is validated on its own; errors carry the index. */
export const BatchSchema = z.strictObject({
  events: z.array(AppEventSchema).min(1).max(MAX_BATCH_EVENTS),
});

export type EventBatch = z.infer<typeof BatchSchema>;
