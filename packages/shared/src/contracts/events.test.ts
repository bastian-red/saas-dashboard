import { describe, expect, it } from 'vitest';

import { ingestEventSchema } from './events';

const event = { event: 'Signed up', userId: 'u_1', timestamp: '2026-01-01T00:00:00Z' };

describe('ingestEventSchema', () => {
  it.each([
    ['a version 4 id', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'],
    ['a version 7 id', '0190f3a0-1234-7abc-8def-0123456789ab'],
    // A customer's own ids need not carry valid version digits.
    ['an id with no valid version', '11111111-1111-1111-1111-111111111111'],
  ])('accepts %s', (_name, id) => {
    expect(ingestEventSchema.parse({ ...event, id }).id).toBe(id);
  });

  it('names the property that is wrong', () => {
    const issues = (properties: unknown) =>
      ingestEventSchema.safeParse({ ...event, properties }).error?.issues.map((i) => i.path);
    expect(issues({ Bad: 1 })).toEqual([['properties', 'Bad']]);
    expect(issues({ plan: null })).toEqual([['properties', 'plan']]);
  });

  it.each([
    ['a NUL character', 'a\0b'],
    ['half of a surrogate pair', 'a\ud83d'],
    ['a number whose sums could overflow', 1e308],
    ['the same below zero', -1e308],
  ])('refuses %s, which would block the events around it', (_name, value) => {
    const parsed = ingestEventSchema.safeParse({ ...event, properties: { plan: value } });
    expect(parsed.error?.issues.map((i) => i.path)).toEqual([['properties', 'plan']]);
  });

  it('still accepts emoji, and numbers far above a 64-bit integer', () => {
    const properties = { plan: 'pro 🚀', amount: 1e30, change: -5e-324 };
    expect(ingestEventSchema.parse({ ...event, properties }).properties).toEqual(properties);
  });
});
