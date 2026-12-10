import { describe, expect, it } from 'vitest';
import {
  type AppEvent,
  AppEventSchema,
  MAX_PROPERTIES,
  serializedEventBytes,
} from '../src/index.js';

const valid: AppEvent = {
  schema_version: 1,
  event_id: '0190f0a8-7c1e-7d2a-9b3f-2a1c4e5d6f70',
  app_id: 'bible_widget',
  event_name: 'widget_added',
  occurred_at: '2026-12-01T08:30:00+07:00',
  user_pseudo_id: 'u_8f3a1c',
  platform: 'ios',
  app_version: '1.4.2',
  properties: { widget_size: 'medium', verse_count: 3 },
};

describe('AppEventSchema', () => {
  it('accepts a well-formed event', () => {
    expect(AppEventSchema.safeParse(valid).success).toBe(true);
  });

  it('defaults properties to an empty object when omitted', () => {
    const { properties: _unused, ...withoutProps } = valid;
    const parsed = AppEventSchema.parse(withoutProps);
    expect(parsed.properties).toEqual({});
  });

  it('rejects unknown top-level fields so client typos surface early', () => {
    const result = AppEventSchema.safeParse({ ...valid, lat: 10.7 });
    expect(result.success).toBe(false);
  });

  it('rejects a non-UUID event_id', () => {
    expect(AppEventSchema.safeParse({ ...valid, event_id: 'not-a-uuid' }).success).toBe(false);
  });

  it('rejects occurred_at without a timezone offset', () => {
    expect(AppEventSchema.safeParse({ ...valid, occurred_at: '2026-12-01T08:30:00' }).success).toBe(
      false,
    );
  });

  it('rejects event names that are not snake_case', () => {
    expect(AppEventSchema.safeParse({ ...valid, event_name: 'Widget Added' }).success).toBe(false);
  });

  it('rejects a platform outside the allow-list', () => {
    expect(AppEventSchema.safeParse({ ...valid, platform: 'windows' }).success).toBe(false);
  });

  it('caps the number of custom properties', () => {
    const properties = Object.fromEntries(
      Array.from({ length: MAX_PROPERTIES + 1 }, (_, i) => [`p_${i}`, i]),
    );
    expect(AppEventSchema.safeParse({ ...valid, properties }).success).toBe(false);
  });

  it('rejects nested objects as property values', () => {
    const result = AppEventSchema.safeParse({ ...valid, properties: { nested: { a: 1 } } });
    expect(result.success).toBe(false);
  });
});

describe('serializedEventBytes', () => {
  it('counts the UTF-8 bytes of the JSON the server parses', () => {
    expect(serializedEventBytes(valid)).toBe(Buffer.byteLength(JSON.stringify(valid)));
  });

  it('counts a multi-byte character as its UTF-8 length, not as one character', () => {
    // 'ệ' is 3 bytes in UTF-8 and 'e' is 1 byte, so the two events differ by exactly 2 bytes.
    const plain = serializedEventBytes({ ...valid, properties: { note: 'e' } });
    const accented = serializedEventBytes({ ...valid, properties: { note: 'ệ' } });

    expect(accented - plain).toBe(2);
  });
});
