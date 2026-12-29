import { describe, expect, it } from 'vitest';

import { TENANT_SLUG_UNIQUE, UNIQUE_INDEXES, USER_EMAIL_UNIQUE } from './constraints';
import {
  isCheckViolation,
  isDatabaseUnavailable,
  isForeignKeyViolation,
  isNotFound,
  isUniqueViolation,
  violatedUniqueIndex,
} from './errors';

/**
 * The fields the predicates read, copied from real errors: each constraint was
 * broken against a real Postgres, through the typed client and through raw SQL.
 * Prisma's own code differs between the two; the Postgres error does not.
 */
const prismaError = (code: string, originalCode: string, originalMessage: string) => ({
  code,
  message: 'Invalid `prisma.tenant.create()` invocation',
  meta: { driverAdapterError: { cause: { originalCode, originalMessage } } },
});

const unique = (code: string, index: string) =>
  prismaError(code, '23505', `duplicate key value violates unique constraint "${index}"`);

const check = (code: string, constraint: string) =>
  prismaError(
    code,
    '23514',
    `new row for relation "memberships" violates check constraint "${constraint}"`,
  );

const foreignKey = (code: string) =>
  prismaError(
    code,
    '23503',
    'insert or update on table "memberships" violates foreign key constraint "memberships_user_id_fkey"',
  );

const NOT_FOUND = {
  code: 'P2025',
  message: 'An operation failed because it depends on one or more records that were required',
  meta: { modelName: 'Dashboard', operation: 'an update' },
};

describe.each([
  ['the typed client', 'P2002', 'P2039', 'P2003'],
  ['raw SQL', 'P2010', 'P2010', 'P2010'],
])('an error from %s', (_from, uniqueCode, checkCode, foreignKeyCode) => {
  it.each(Object.values(UNIQUE_INDEXES))('names the unique index %s', (name) => {
    expect(isUniqueViolation(unique(uniqueCode, name))).toBe(true);
    expect(violatedUniqueIndex(unique(uniqueCode, name), name)).toBe(true);
  });

  it('does not match a different unique index', () => {
    // A sign-up with a taken address must not read as a taken workspace address.
    expect(violatedUniqueIndex(unique(uniqueCode, USER_EMAIL_UNIQUE), TENANT_SLUG_UNIQUE)).toBe(
      false,
    );
    expect(
      violatedUniqueIndex(unique(uniqueCode, `${TENANT_SLUG_UNIQUE}2`), TENANT_SLUG_UNIQUE),
    ).toBe(false);
  });

  it('is a CHECK violation, and only the one it names', () => {
    const error = check(checkCode, 'memberships_role_valid');
    expect(isCheckViolation(error)).toBe(true);
    expect(isCheckViolation(error, 'memberships_role_valid')).toBe(true);
    expect(isCheckViolation(error, 'memberships_other')).toBe(false);
    expect(isUniqueViolation(error)).toBe(false);
  });

  it('is a CHECK violation when the last-owner trigger raises it, which names no constraint', () => {
    const error = prismaError(checkCode, '23514', 'a workspace must keep at least one owner');
    expect(isCheckViolation(error)).toBe(true);
  });

  it('is a foreign key violation', () => {
    const error = foreignKey(foreignKeyCode);
    expect(isForeignKeyViolation(error, 'memberships_user_id_fkey')).toBe(true);
    expect(isUniqueViolation(error)).toBe(false);
    expect(isCheckViolation(error)).toBe(false);
  });
});

describe('isNotFound', () => {
  it('is P2025 and nothing else', () => {
    expect(isNotFound(NOT_FOUND)).toBe(true);
    expect(isNotFound(unique('P2002', TENANT_SLUG_UNIQUE))).toBe(false);
  });
});

describe('nothing here throws on a value that is not a database error', () => {
  it.each([[null], [undefined], ['a string'], [{}], [new Error('connect ECONNREFUSED')]])(
    'says no to %s',
    (value) => {
      expect(isUniqueViolation(value)).toBe(false);
      expect(violatedUniqueIndex(value, TENANT_SLUG_UNIQUE)).toBe(false);
      expect(isCheckViolation(value)).toBe(false);
      expect(isForeignKeyViolation(value)).toBe(false);
      expect(isNotFound(value)).toBe(false);
    },
  );
});

/** Copied from real errors: connections cut, sessions terminated, Postgres stopped and paused. */
describe('isDatabaseUnavailable', () => {
  const error = (message: string, fields: object = {}) => Object.assign(new Error(message), fields);
  const adapter = (cause: object) => ({ meta: { driverAdapterError: { cause } } });
  const stopped = (originalCode: string) =>
    error('x', { code: 'P2010', ...adapter({ originalCode }) });

  it.each([
    [
      'nobody listens, typed client',
      error("Can't reach database server", { code: 'P1001', ...adapter({}) }),
    ],
    [
      'nobody listens, raw SQL',
      error('Raw query failed.', { code: 'P2010', ...adapter({ kind: 'DatabaseNotReachable' }) }),
    ],
    ['cut between two statements', error('x', { cause: { kind: 'ConnectionClosed' } })],
    ['cut during a statement', error('Connection terminated unexpectedly')],
    ['no answer to a new connection', error('timeout exceeded when trying to connect')],
    ['a statement nobody answered', error('Query read timeout')],
    ['a transaction that waited too long', error('Transaction API error', { code: 'P2028' })],
    ['a socket error of its own', error('write EPIPE', { code: 'EPIPE' })],
    ['a session ended by the server', stopped('57P01')],
    ['a server that is starting', stopped('57P03')],
    ['no free connections', stopped('53300')],
    ['a connection that failed', stopped('08006')],
  ])('%s', (_name, e) => {
    expect(isDatabaseUnavailable(e)).toBe(true);
  });

  it.each([
    ['a taken address', Object.assign(new Error('x'), unique('P2002', USER_EMAIL_UNIQUE))],
    ['a missing row', Object.assign(new Error('x'), NOT_FOUND)],
    ['bad SQL', error('x', { code: 'P2010', ...adapter({ originalCode: '42601' }) })],
    ['a statement that was cancelled', error('x', adapter({ originalCode: '57014' }))],
    ['a bug', new TypeError("Cannot read properties of undefined (reading 'id')")],
    ['nothing', undefined],
  ])('is not %s', (_name, e) => {
    expect(isDatabaseUnavailable(e)).toBe(false);
  });
});
