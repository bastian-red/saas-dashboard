import { describe, expect, it } from 'vitest';

import { instantSchema, offsetInstantSchema } from './primitives';

describe('instantSchema', () => {
  it.each(['2026-01-01T00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00.123Z'])(
    'accepts %s',
    (value) => {
      expect(instantSchema.parse(value)).toBe(value);
    },
  );

  it.each(['2026-01-01', '2026-01-01T00:00', '2026-01-01T00:00+02:00', '2026-02-30T00:00Z'])(
    'refuses %s',
    (value) => {
      expect(instantSchema.safeParse(value).success).toBe(false);
    },
  );
});

describe('offsetInstantSchema', () => {
  it.each([
    '2026-01-01T00:00Z',
    '2026-01-01T00:00:00.123Z',
    '2026-01-01T00:00+02:00',
    '2026-01-01T00:00:00+02:00',
    '2026-01-01T00:00:00-0330',
  ])('accepts %s, unchanged, and it is a real date', (value) => {
    expect(offsetInstantSchema.parse(value)).toBe(value);
    expect(new Date(value).getTime()).not.toBeNaN();
  });

  it.each(['2026-01-01', '2026-01-01T00:00', '2026-01-01T00:00:00+02', '2026-01-01T00:00+24:00'])(
    'refuses %s',
    (value) => {
      expect(offsetInstantSchema.safeParse(value).success).toBe(false);
    },
  );
});
