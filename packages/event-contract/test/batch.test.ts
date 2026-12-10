import { describe, expect, it } from 'vitest';
import { BatchSchema, MAX_BATCH_EVENTS } from '../src/event.js';

const validEvent = {
  schema_version: 1,
  event_id: '6f1c2b8e-3a4d-4e5f-8a9b-0c1d2e3f4a5b',
  app_id: 'scripture_flow',
  event_name: 'screen_view',
  occurred_at: '2026-06-01T10:00:00+07:00',
  user_pseudo_id: 'device-1',
  platform: 'ios',
  app_version: '1.2.3',
};

describe('BatchSchema', () => {
  it('accepts one to MAX_BATCH_EVENTS events', () => {
    expect(BatchSchema.safeParse({ events: [validEvent] }).success).toBe(true);
    const full = Array.from({ length: MAX_BATCH_EVENTS }, () => validEvent);
    expect(BatchSchema.safeParse({ events: full }).success).toBe(true);
  });

  it('rejects an empty batch', () => {
    expect(BatchSchema.safeParse({ events: [] }).success).toBe(false);
  });

  it('rejects more than MAX_BATCH_EVENTS events', () => {
    const tooMany = Array.from({ length: MAX_BATCH_EVENTS + 1 }, () => validEvent);
    expect(BatchSchema.safeParse({ events: tooMany }).success).toBe(false);
  });

  it('reports the index of the bad event in the issue path', () => {
    const result = BatchSchema.safeParse({
      events: [validEvent, { ...validEvent, event_id: 'not-a-uuid' }],
    });
    expect(result.success).toBe(false);
    const paths = result.error?.issues.map((issue) => issue.path.join('.'));
    expect(paths).toContain('events.1.event_id');
  });

  it('rejects unknown top-level fields so a batch cannot smuggle extra data', () => {
    expect(BatchSchema.safeParse({ events: [validEvent], extra: true }).success).toBe(false);
  });
});
