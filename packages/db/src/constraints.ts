/**
 * The names Postgres will use when it refuses a write. Catch blocks match on
 * these, never on its wording.
 *
 * Prisma's own `code` depends on how the write was made, so `errors.ts` reads the
 * SQLSTATE of the Postgres error underneath instead.
 */

/** A write that expected a row and found none. The one code Prisma raises by itself. */
export const PRISMA_NOT_FOUND = 'P2025';

export const PG_UNIQUE_VIOLATION = '23505';
export const PG_FOREIGN_KEY_VIOLATION = '23503';
export const PG_CHECK_VIOLATION = '23514';
/** new row violates row-level security policy */
export const PG_INSUFFICIENT_PRIVILEGE = '42501';

export const USER_EMAIL_UNIQUE = 'users_email_key';
export const TENANT_SLUG_UNIQUE = 'tenants_slug_key';
export const INVITE_TOKEN_UNIQUE = 'invites_token_hash_key';
export const API_KEY_HASH_UNIQUE = 'api_keys_hash_key';
export const LANE_POSITION_UNIQUE = 'lanes_dashboard_position_key';
export const LAST_OWNER = 'memberships_keep_an_owner';

export const UNIQUE_INDEXES = Object.freeze({
  USER_EMAIL_UNIQUE,
  TENANT_SLUG_UNIQUE,
  INVITE_TOKEN_UNIQUE,
  API_KEY_HASH_UNIQUE,
});
