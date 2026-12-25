/**
 * Classifying a database error, however the write was made.
 *
 * Pure functions over an error shape, so they are unit tested here without a
 * database. The constraints themselves are exercised by the integration lane,
 * which has one.
 */
import {
  PG_CHECK_VIOLATION,
  PG_FOREIGN_KEY_VIOLATION,
  PG_UNIQUE_VIOLATION,
  PRISMA_NOT_FOUND,
} from './constraints';

/**
 * The Postgres error behind a Prisma one.
 *
 * Prisma reports a code of its own (`P2002` for a unique violation, `P2003` for a
 * foreign key, `P2039` for a CHECK, `P2010` for any of them from raw SQL) and keeps
 * the driver's error under `meta`. A guard keyed on the wrong one type-checks and
 * never fires, and a taken address answers 500 instead of 409.
 *
 * Structural rather than `instanceof PrismaClientKnownRequestError`: that check is
 * false for an identical error from a second copy of the client.
 */
function pgError(error: unknown): { code?: string; message: string } {
  const e = error as {
    code?: string;
    message?: string;
    meta?: { driverAdapterError?: { cause?: { originalCode?: string; originalMessage?: string } } };
  } | null;
  const driver = e?.meta?.driverAdapterError?.cause;
  return {
    code: driver?.originalCode ?? e?.code,
    message: driver?.originalMessage ?? e?.message ?? '',
  };
}

function violates(error: unknown, sqlState: string, constraint = ''): boolean {
  const e = pgError(error);
  return e.code === sqlState && e.message.includes(constraint);
}

export function isUniqueViolation(error: unknown): boolean {
  return violates(error, PG_UNIQUE_VIOLATION);
}

/** Whether this error is THAT unique index. The one function a catch block should use. */
export function violatedUniqueIndex(error: unknown, name: string): boolean {
  return violates(error, PG_UNIQUE_VIOLATION, `"${name}"`);
}

export function isCheckViolation(error: unknown, name?: string): boolean {
  return violates(error, PG_CHECK_VIOLATION, name);
}

export function isForeignKeyViolation(error: unknown, name?: string): boolean {
  return violates(error, PG_FOREIGN_KEY_VIOLATION, name);
}

export function isNotFound(error: unknown): boolean {
  return pgError(error).code === PRISMA_NOT_FOUND;
}
