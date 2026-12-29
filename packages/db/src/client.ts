/**
 * How a Prisma client is made, in one place.
 *
 * Callers ask this package for a client rather than importing `./generated`
 * themselves, so the connection and the log configuration are one decision, not
 * one per app.
 */
import { createHash } from 'node:crypto';

import { PrismaPg } from '@prisma/adapter-pg';
import type { Client } from 'pg';

import { isQueryTimeout } from './errors';
import { Prisma, PrismaClient } from './generated/client';

export type { PrismaClient };

/**
 * Prisma's tagged-template helpers and types, re-exported so a caller never
 * reaches into `./generated` for them.
 */
export { Prisma };

export interface ClientOptions {
  /** Overrides `DATABASE_URL`, so a caller that already validated its config passes it in. */
  readonly url?: string;
  /** Query logging. Off by default. */
  readonly logQueries?: boolean;
  /** How long one statement may go without an answer (`QUERY_TIMEOUT_MS`). */
  readonly queryTimeoutMs?: number;
  /** The most connections it opens; the URL's `connection_limit`, or 10, when left out. */
  readonly maxConnections?: number;
}

/** How long a query waits for a free connection, or for Postgres to answer at all. */
const CONNECTION_TIMEOUT_MS = 10_000;

/**
 * How long a statement goes without an answer before the caller is told. A server that is
 * frozen, or behind a route that was lost, keeps its connections open and says nothing, and
 * `pg` waits for it for ever. Counted here and not with `statement_timeout`, which only a
 * server that is well can apply.
 */
const QUERY_TIMEOUT_MS = 10_000;

/** `pg` closes an idle connection after 10 s, and a new one costs a TLS handshake. */
const IDLE_TIMEOUT_MS = 300_000;

/**
 * A name makes Postgres keep the statement, as Prisma's own engine had it do, and
 * after five runs reuse one plan. Planned afresh each time, a dashboard's lanes read
 * the whole rollup table instead of its index whenever one workspace fills most of
 * it. Neon's pooler keeps named statements too (PgBouncer, max_prepared_statements).
 */
function statementName({ sql }: { sql: string }): string {
  return createHash('sha1').update(sql).digest('hex');
}

/**
 * Close a connection whose statement got no answer. `pg` reports the timeout but keeps the
 * connection waiting for that answer, and a transaction then gives it back to the pool as
 * if it were well: every request that got it would wait its turn and time out as well.
 */
function closeWhenSilent(client: Client): void {
  const query = client.query.bind(client) as (...args: unknown[]) => unknown;
  client.query = ((...args: unknown[]) => {
    const result = query(...args);
    // A callback (the pool's own `query`) returns nothing, and the pool closes on any error.
    if (result instanceof Promise) {
      result.catch((error: unknown) => {
        if (isQueryTimeout(error)) void client.end().catch(() => undefined);
      });
    }
    return result;
  }) as Client['query'];
}

/**
 * The `pg` driver ignores `schema` and `connection_limit` in the URL, which
 * Prisma's own engine used to read, and waits for a connection forever by default.
 *
 * The session is pinned to UTC because the adapter sends instants without an
 * offset and drops the offset from the ones it reads. On a server whose TimeZone
 * is not UTC they would be hours off from what the ingest service and the
 * aggregator store. A statement rather than a startup option, so an `options=` in
 * the URL cannot replace it. It holds behind PgBouncer in transaction mode:
 * TimeZone is one of the few settings PgBouncer restores for each client.
 */
function adapter(options: ClientOptions): PrismaPg {
  const url = options.url ?? process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const params = new URL(url).searchParams;
  const limit = options.maxConnections ?? Number(params.get('connection_limit'));
  return new PrismaPg(
    {
      connectionString: url,
      connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
      idleTimeoutMillis: IDLE_TIMEOUT_MS,
      query_timeout: options.queryTimeoutMs ?? QUERY_TIMEOUT_MS,
      onConnect: async (client) => {
        closeWhenSilent(client as Client);
        await client.query("SET TIME ZONE 'UTC'");
      },
      ...(limit > 0 && { max: limit }),
    },
    { schema: params.get('schema') ?? undefined, statementNameGenerator: statementName },
  );
}

export function createPrismaClient(options: ClientOptions = {}): PrismaClient {
  return new PrismaClient({
    adapter: adapter(options),
    log: options.logQueries === true ? ['query', 'warn', 'error'] : ['warn', 'error'],
  });
}

/**
 * Prove Postgres answers, or throw a sentence that says why. `$connect()` is not
 * enough: with the `pg` driver it opens nothing and succeeds without a database.
 */
export async function pingDatabase(prisma: Pick<PrismaClient, '$queryRaw'>): Promise<void> {
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch (error) {
    const { code, meta } = error as {
      code?: string;
      meta?: { driverAdapterError?: { cause?: { originalMessage?: string; kind?: string } } };
    };
    const cause = meta?.driverAdapterError?.cause;
    throw new Error(
      `Cannot reach Postgres: ${cause?.originalMessage ?? cause?.kind ?? code ?? String(error)}`,
      { cause: error },
    );
  }
}
