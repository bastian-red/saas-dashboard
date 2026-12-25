import { describe, expect, it } from 'vitest';

import { laneResultSchema, laneSpecSchema } from './lanes';

describe('laneSpecSchema', () => {
  it('accepts a breakdown line and fills the defaults', () => {
    expect(
      laneSpecSchema.parse({ metric: 'count', event: 'Signed up', breakdown: 'plan' }),
    ).toEqual({
      metric: 'count',
      event: 'Signed up',
      sumProperty: null,
      breakdown: 'plan',
      filters: [],
      viz: 'line',
    });
  });

  it.each([
    ['sum without a property', { metric: 'sum', event: 'Paid' }],
    ['a property on count', { metric: 'count', event: 'Paid', sumProperty: 'amount' }],
    ['stacked without a breakdown', { metric: 'count', event: 'Paid', viz: 'stacked' }],
    ['an event name carrying SQL', { metric: 'count', event: "x'; DROP TABLE events;--" }],
    ['a property name with a quote', { metric: 'count', event: 'Paid', breakdown: 'pl"an' }],
    ['an unknown field', { metric: 'count', event: 'Paid', sql: 'select 1' }],
  ])('refuses %s', (_name, spec) => {
    expect(laneSpecSchema.safeParse(spec).success).toBe(false);
  });

  it('says "Invalid" for an event or a filter property not chosen yet, which the editor prints', () => {
    const message = (spec: unknown) => laneSpecSchema.safeParse(spec).error?.issues[0]?.message;
    expect(message({ metric: 'count', event: '' })).toBe('Invalid');
    expect(
      message({
        metric: 'count',
        event: 'Paid',
        filters: [{ property: '', op: 'eq', value: '' }],
      }),
    ).toBe('Invalid');
  });
});

describe('laneResultSchema', () => {
  const result = (error: number | null) => ({
    laneId: 'clane000000000000000000001',
    series: ['value'],
    points: [[40], [-90]],
    error,
    total: -50,
  });

  it('accepts a sum below zero, and never a number of people below zero', () => {
    expect(laneResultSchema.safeParse(result(null)).success).toBe(true);
    expect(laneResultSchema.safeParse(result(0.02)).success).toBe(false);
  });
});
