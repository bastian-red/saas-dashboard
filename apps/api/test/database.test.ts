/**
 * What the `pg` driver under Prisma does differently from Prisma's own engine, and
 * nothing else in this lane would notice: how the process boots, which role it gets,
 * the server's time zone, and which connection a tenant's queries run on.
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { createPrismaClient, withTenant, type PrismaClient } from '@saas/db';
import type { SessionUser } from '@saas/shared';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  boot,
  call,
  DATABASE_URL,
  newUser,
  newWorkspace,
  OWNER_URL,
  type Harness,
} from './support';

function withParam(url: string, name: string, value: string): string {
  const u = new URL(url);
  u.searchParams.set(name, value);
  return u.toString();
}

describe('boot', () => {
  const start = (databaseUrl: string) =>
    spawnSync('node', [join(__dirname, '../dist/main.js')], {
      env: { ...process.env, PORT: '4999', DATABASE_URL: databaseUrl },
      encoding: 'utf8',
      timeout: 25_000,
    });

  it('exits and says why when there is no database', () => {
    const result = start('postgresql://saas_app@127.0.0.1:1/none');
    expect(result.stderr).toContain('Cannot reach Postgres: DatabaseNotReachable');
    expect(result.status).toBe(1);
  });

  it('refuses the owner, by name', () => {
    const result = start(OWNER_URL);
    expect(result.stderr).toContain('DATABASE_URL must log in as saas_app');
    expect(result.status).toBe(1);
  });

  it('refuses the owner when only a query parameter names it', () => {
    // `pg` prefers `?user=` to the name before the @, which is all boot.ts reads.
    const url = new URL(OWNER_URL);
    url.searchParams.set('user', url.username);
    url.username = 'saas_app';
    const result = start(url.toString());
    expect(result.stderr).toContain('Connected to Postgres as saas_owner');
    expect(result.status).toBe(1);
  });
});

describe('a server whose TimeZone is not UTC', () => {
  const name = new URL(DATABASE_URL).pathname.slice(1);
  const admin = new Client({ connectionString: OWNER_URL });

  beforeAll(async () => {
    await admin.connect();
    await admin.query(`ALTER DATABASE "${name}" SET timezone = 'America/Santiago'`);
  });
  afterAll(async () => {
    await admin.query(`ALTER DATABASE "${name}" RESET timezone`);
    await admin.end();
  });

  it('stores and reads the same instant as every other client', async () => {
    const db = createPrismaClient({ url: DATABASE_URL });
    const tenantId = randomUUID();
    const at = new Date('2027-06-01T10:20:30.456Z');
    try {
      await withTenant(db, tenantId, async (tx) => {
        const row = await tx.tenant.create({
          data: {
            id: tenantId,
            name: 'tz',
            slug: `tz-${tenantId}`.slice(0, 40),
            currentPeriodEnd: at,
          },
        });
        expect(row.currentPeriodEnd).toEqual(at);
        const [raw] = await tx.$queryRaw<{ t: Date; found: boolean }[]>`
          SELECT current_period_end AS t, current_period_end = ${at} AS found FROM tenants`;
        expect(raw).toEqual({ t: at, found: true });
      });
      const stored = await admin.query<{ epoch: string }>(
        'SELECT (extract(epoch FROM current_period_end) * 1000)::bigint AS epoch FROM tenants WHERE id = $1',
        [tenantId],
      );
      expect(Number(stored.rows[0]?.epoch)).toBe(at.getTime());
    } finally {
      await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]);
      await db.$disconnect();
    }
  });
});

describe('two workspaces at once over two shared connections', () => {
  const small = withParam(DATABASE_URL, 'connection_limit', '2');
  let harness: Harness;
  let db: PrismaClient;
  const people: SessionUser[] = [];
  const spaces: { id: string; slug: string }[] = [];

  beforeAll(async () => {
    const previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL = small;
    try {
      harness = await boot();
    } finally {
      process.env.DATABASE_URL = previous;
    }
    db = createPrismaClient({ url: small });
    for (const label of ['pool-a', 'pool-b']) {
      const person = await newUser(harness.db, label);
      const space = await newWorkspace(harness, person, label);
      people.push(person);
      spaces.push(space);
      await call(harness, 'POST', `/workspaces/${space.slug}/dashboards`, {
        user: person,
        body: { name: label },
      });
    }
  });
  afterAll(async () => {
    await db.$disconnect();
    await harness.db.tenant.deleteMany({ where: { id: { in: spaces.map((s) => s.id) } } });
    await harness.db.user.deleteMany({ where: { id: { in: people.map((p) => p.id) } } });
    await harness.close();
  });

  it('keeps a repeated statement prepared, so Postgres can settle on one plan for it', async () => {
    const one = createPrismaClient({ url: withParam(DATABASE_URL, 'connection_limit', '1') });
    try {
      for (let i = 0; i < 7; i += 1) await one.$queryRaw`SELECT ${i}::int AS kept`;
      const [kept] = await one.$queryRaw<{ runs: number; generic: number }[]>`
        SELECT (generic_plans + custom_plans)::int AS runs, generic_plans::int AS generic
          FROM pg_prepared_statements WHERE statement = 'SELECT $1::int AS kept'`;
      expect(kept).toEqual({ runs: 7, generic: 2 });
    } finally {
      await one.$disconnect();
    }
  });

  it('answers each request with its own workspace', async () => {
    const replies = await Promise.all(
      Array.from({ length: 80 }, async (_, i) => {
        const who = i % 2;
        const reply = await call<{ name: string }[]>(
          harness,
          'GET',
          `/workspaces/${spaces[who]!.slug}/dashboards`,
          { user: people[who]! },
        );
        return { who, status: reply.status, names: reply.body.map((d) => d.name) };
      }),
    );
    expect(replies).toEqual(
      replies.map(({ who }) => ({ who, status: 200, names: [who === 0 ? 'pool-a' : 'pool-b'] })),
    );
  });

  it('keeps a transaction on one connection, and leaves no workspace behind on it', async () => {
    type Seen = { pid: number; tenant: string };
    const look = (tx: Pick<PrismaClient, '$queryRaw'>) =>
      tx.$queryRaw<Seen[]>`
        SELECT pg_backend_pid() AS pid, coalesce(current_setting('app.tenant_id', true), '') AS tenant`;
    const pids = new Set<number>();
    const wrong: unknown[] = [];

    await Promise.all(
      Array.from({ length: 60 }, async (_, i) => {
        const id = spaces[i % 2]!.id;
        // A third each: committed, rolled back by an error, and expired by the timeout.
        const ending = i % 3;
        const run = withTenant(
          db,
          id,
          async (tx) => {
            const [first] = await look(tx);
            await tx.$queryRaw`SELECT pg_sleep(${ending === 2 ? 0.1 : 0.002})::text`;
            const [second] = await look(tx);
            pids.add(first!.pid);
            if (first!.tenant !== id || second!.tenant !== id || first!.pid !== second!.pid)
              wrong.push({ id, first, second });
            if (ending === 1) throw new Error('roll back');
          },
          ending === 2 ? { timeoutMs: 50 } : {},
        );
        await (ending === 0 ? run : expect(run).rejects.toThrow());
        // Outside a transaction, on whichever of the two connections is free.
        const [after] = await look(db);
        pids.add(after!.pid);
        if (after!.tenant !== '') wrong.push({ after });
      }),
    );

    expect(wrong).toEqual([]);
    expect(pids.size).toBe(2);
  });
});
