/**
 * What happens to the three services when Postgres or Redis goes away while they run,
 * and when they are stopped with work in progress.
 *
 * These start the built programs, because the question is whether the PROCESS lives and
 * which code it exits with. A small proxy stands between them and the real servers, so
 * a server can disappear for them alone.
 */
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { dirname, join } from 'node:path';

import { createPrismaClient, isDatabaseUnavailable } from '@saas/db';
import type { SessionUser } from '@saas/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  bearer,
  boot,
  call,
  DATABASE_URL,
  eventually,
  newUser,
  newWorkspace,
  randomAddress,
  REDIS_URL,
  type Harness,
} from './support';

async function listen(server: ReturnType<typeof createServer>, port: number): Promise<number> {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function freePort(): Promise<number> {
  const server = createServer();
  const port = await listen(server, 0);
  server.close();
  return port;
}

/**
 * Forwards to the server `url` names. `cut` drops every connection and refuses new ones.
 * `hang` keeps them all open and carries nothing, which is what a frozen server or a lost
 * route looks like; `answerNew` leaves those as they are and serves the ones made after.
 */
async function proxyTo(url: string) {
  const { port: targetPort, hostname } = new URL(url);
  const sockets = new Set<Socket>();
  let silent = false;
  const server = createServer((client) => {
    const upstream = connect(Number(targetPort), hostname);
    client.pipe(upstream);
    upstream.pipe(client);
    for (const [socket, other] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      sockets.add(socket);
      socket.on('error', () => undefined);
      socket.on('close', () => {
        sockets.delete(socket);
        other.destroy();
      });
      if (silent) socket.pause();
    }
  });
  const port = await listen(server, 0);
  const proxied = new URL(url);
  proxied.host = `127.0.0.1:${String(port)}`;
  return {
    url: proxied.toString(),
    cut: () => {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
    restore: () => listen(server, port),
    hang: () => {
      silent = true;
      for (const socket of sockets) socket.pause();
    },
    answerNew: () => {
      silent = false;
    },
  };
}

interface Service {
  base: string;
  child: ChildProcess;
  output: () => string;
}

const running: ChildProcess[] = [];

async function start(name: 'api' | 'ingest' | 'aggregator'): Promise<Service> {
  const port = String(await freePort());
  const main =
    name === 'api'
      ? join(__dirname, '../dist/main.js')
      : join(dirname(require.resolve(`@saas/${name}`)), 'main.js');
  const child = spawn(process.execPath, [main], {
    env: {
      ...process.env,
      DATABASE_URL: postgres.url,
      REDIS_URL: redis.url,
      PORT: '',
      API_PORT: port,
      INGEST_PORT: port,
      AGGREGATOR_HEALTH_PORT: port,
      AGGREGATOR_INTERVAL_MS: '200',
      RATE_LIMIT_GLOBAL: '100000',
    },
  });
  running.push(child);
  let output = '';
  child.stdout.on('data', (data) => (output += String(data)));
  child.stderr.on('data', (data) => (output += String(data)));
  const service = { base: `http://127.0.0.1:${port}`, child, output: () => output };
  await healthy(service);
  return service;
}

async function healthy(service: Service): Promise<void> {
  let last = 'nothing';
  await eventually(
    async () => {
      const response = await fetch(`${service.base}/health`).catch(() => undefined);
      if (response?.ok === true) return true;
      last = (await response?.text()) ?? 'nothing';
      return undefined;
    },
    20_000,
    'a healthy service',
  ).catch((error: unknown) => {
    throw new Error(`${String(error)}; /health: ${last}; output: ${service.output()}`);
  });
}

async function stop({ child }: Service): Promise<number | string | null> {
  if (child.exitCode === null) {
    child.kill('SIGTERM');
    await once(child, 'exit', { signal: AbortSignal.timeout(10_000) });
  }
  return child.exitCode ?? child.signalCode;
}

/** Repeat `request` on several connections until told to stop; every status it got. */
function load(request: () => Promise<number>) {
  const statuses: number[] = [];
  let on = true;
  const loops = Promise.allSettled(
    Array.from({ length: 10 }, async () => {
      // A stopped server refuses the connection. That ends the loop and is not an answer.
      while (on) statuses.push(await request());
    }),
  );
  return {
    statuses,
    end: async () => {
      on = false;
      await loops;
    },
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let harness: Harness;
let owner: SessionUser;
let ws: { id: string; slug: string };
let key: string;
let postgres: Awaited<ReturnType<typeof proxyTo>>;
let redis: Awaited<ReturnType<typeof proxyTo>>;

const event = () => ({
  event: 'Signed up',
  userId: 'u',
  id: randomUUID(),
  timestamp: new Date().toISOString(),
});

const send = (service: Service, body = event()) =>
  fetch(`${service.base}/v1/events`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ events: [body] }),
    signal: AbortSignal.timeout(5000),
  });

const ask = (
  service: Service,
  path: string,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST',
  timeoutMs = 5000,
) =>
  fetch(`${service.base}${path}`, {
    method,
    headers: { authorization: bearer(owner), 'content-type': 'application/json' },
    body: body === undefined ? null : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });

/** A wrong password: 400 when it could be checked. */
const signIn = (service: Service, timeoutMs?: number) =>
  ask(
    service,
    '/auth/sign-in',
    { email: owner.email, password: 'not the password' },
    'POST',
    timeoutMs,
  );

const stored = async (): Promise<number> => {
  const [row] = await harness.db.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM events WHERE tenant_id = ${ws.id}::uuid`;
  return row!.n;
};

beforeAll(async () => {
  harness = await boot();
  owner = await newUser(harness.db, 'outage-owner');
  ws = await newWorkspace(harness, owner, 'outage');
  await harness.db.tenant.update({
    where: { id: ws.id },
    data: { plan: 'business', subscriptionStatus: 'active' },
  });
  const created = await call<{ key: string }>(harness, 'POST', `/workspaces/${ws.slug}/api-keys`, {
    user: owner,
    body: { name: 'outage' },
  });
  key = created.body.key;
  postgres = await proxyTo(DATABASE_URL);
  redis = await proxyTo(REDIS_URL);
});

afterEach(() => {
  for (const child of running.splice(0)) child.kill('SIGKILL');
});

afterAll(async () => {
  postgres.cut();
  redis.cut();
  for (const t of [
    'events',
    'event_hours',
    'event_dim_hours',
    'event_sum_hours',
    'aggregation_watermarks',
  ])
    await harness.db.$executeRawUnsafe(`DELETE FROM ${t} WHERE tenant_id = $1::uuid`, ws.id);
  await harness.db.tenant.deleteMany({ where: { id: ws.id } });
  await harness.db.user.deleteMany({ where: { id: owner.id } });
  await harness.close();
});

describe('Postgres or Redis goes away', () => {
  it.each(['Postgres', 'Redis'])(
    'ingest survives %s, and a client that retries loses nothing',
    async (which) => {
      const server = which === 'Postgres' ? postgres : redis;
      const ingest = await start('ingest');
      const before = await stored();
      const answers = new Set<number>();
      // A commit whose answer was lost with the connection is a 503 for a stored event,
      // so a client sends the same event again, and its id keeps it from counting twice.
      const traffic = load(async () => {
        const body = event();
        for (;;) {
          const { status } = await send(ingest, body);
          answers.add(status);
          if (status !== 503) return status;
          await sleep(20);
        }
      });
      try {
        await sleep(300);
        server.cut();
        await sleep(500);
        expect(ingest.child.exitCode, ingest.output()).toBeNull();
        const refused = await send(ingest);
        expect([refused.status, refused.headers.get('retry-after')]).toEqual([503, '1']);
        expect(await refused.json()).toMatchObject({ code: 'UNAVAILABLE' });
      } finally {
        await server.restore();
      }
      await healthy(ingest);
      await sleep(300);
      await traffic.end();
      expect((await send(ingest)).status).toBe(202);
      expect(answers).toEqual(new Set([202, 503]));
      expect((await stored()) - before).toBe(traffic.statuses.length + 1);
    },
  );

  it('the aggregator survives Postgres and goes on counting', async () => {
    const aggregator = await start('aggregator');
    postgres.cut();
    await sleep(500);
    await postgres.restore();
    await sleep(300);
    expect(aggregator.child.exitCode, aggregator.output()).toBeNull();
    await healthy(aggregator);
    expect(await stop(aggregator)).toBe(0);
  });

  it('the API answers 503 without Postgres, stays up, and recovers by itself', async () => {
    const api = await start('api');
    const statuses = new Set<number>();
    const read = async () => {
      const r = await ask(api, `/workspaces/${ws.slug}/dashboards`);
      statuses.add(r.status);
      return r.status;
    };
    const traffic = load(read);
    try {
      await sleep(300);
      postgres.cut();
      await sleep(500);
      for (const refused of [
        await ask(api, `/workspaces/${ws.slug}/dashboards`),
        await ask(api, '/workspaces', { name: 'No', slug: `no-${randomUUID().slice(0, 8)}` }),
        await signIn(api),
      ]) {
        expect([refused.status, refused.headers.get('retry-after')]).toEqual([503, '5']);
        expect(await refused.json()).toEqual({
          code: 'UNAVAILABLE',
          message: 'The service cannot reach its data right now. Try again in a moment.',
        });
      }
      expect((await fetch(`${api.base}/health`)).status).toBe(503);
    } finally {
      await postgres.restore();
    }
    await healthy(api);
    await sleep(300);
    await traffic.end();
    expect(statuses).toEqual(new Set([200, 503]));
    expect(await read()).toBe(200);
    expect((await signIn(api)).status).toBe(400);
    expect(await stop(api)).toBe(0);
  });

  it('the API gives up on a Postgres that stopped answering, and recovers by itself', async () => {
    const api = await start('api');
    const dashboards = `/workspaces/${ws.slug}/dashboards`;
    await ask(api, dashboards);
    postgres.hang();
    try {
      const refused = await Promise.all([
        signIn(api, 15_000),
        ask(api, dashboards, undefined, 'GET', 15_000),
      ]);
      expect(refused.map((r) => r.status)).toEqual([503, 503]);
      expect(await refused[0]!.json()).toMatchObject({ code: 'UNAVAILABLE' });
    } finally {
      postgres.answerNew();
    }
    expect((await signIn(api)).status).toBe(400);
    expect((await ask(api, dashboards)).status).toBe(200);
    expect(await stop(api)).toBe(0);
  });

  it('a connection that fell silent inside a transaction is not used again', async () => {
    const one = new URL(postgres.url);
    one.searchParams.set('connection_limit', '1');
    const db = createPrismaClient({ url: one.toString(), queryTimeoutMs: 1000 });
    try {
      const cut = db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1`;
        postgres.hang();
        await tx.$queryRaw`SELECT 1`;
      });
      expect(isDatabaseUnavailable(await cut.catch((error: unknown) => error))).toBe(true);
      postgres.answerNew();
      expect(await db.$queryRaw`SELECT 1 AS n`).toEqual([{ n: 1 }]);
    } finally {
      postgres.answerNew();
      await db.$disconnect();
    }
  });

  it('without Redis dashboards still load, and nobody can guess passwords', async () => {
    const api = await start('api');
    const traffic = load(async () => (await ask(api, `/workspaces/${ws.slug}/dashboards`)).status);
    try {
      await sleep(300);
      redis.cut();
      await sleep(500);
      for (const refused of [
        // The month's usage is a counter in Redis, so there is no answer to give.
        await ask(api, `/workspaces/${ws.slug}/billing`),
      ]) {
        expect([refused.status, refused.headers.get('retry-after')]).toEqual([503, '5']);
        expect(await refused.json()).toMatchObject({ code: 'UNAVAILABLE' });
      }
      // Counted in this process meanwhile: people can sign in, and guessing still ends.
      const signedAddress = randomAddress();
      const attempts: number[] = [];
      for (let n = 0; n < 11; n += 1) {
        const body = { email: `${n}-${signedAddress}@saas.test`, password: 'not the password' };
        const guess = call({ ...harness, base: api.base }, 'POST', '/auth/sign-in', {
          signedAddress,
          body,
        });
        attempts.push((await guess).status);
      }
      expect(attempts).toEqual([...Array<number>(10).fill(400), 429]);
      // The key is revoked in Postgres; that ingest could not be told is no reason to say no.
      const { id } = (await (
        await ask(api, `/workspaces/${ws.slug}/api-keys`, { name: 'to revoke' })
      ).json()) as { id: string };
      const revoked = await ask(api, `/workspaces/${ws.slug}/api-keys/${id}`, undefined, 'DELETE');
      expect(revoked.status).toBe(204);
    } finally {
      await redis.restore();
    }
    await healthy(api);
    await traffic.end();
    expect(new Set(traffic.statuses)).toEqual(new Set([200]));
    expect((await signIn(api)).status).toBe(400);
    expect(await stop(api)).toBe(0);
  });

  it('the API stops cleanly when Redis is already gone', async () => {
    const api = await start('api');
    redis.cut();
    try {
      await sleep(200);
      expect(await stop(api)).toBe(0);
    } finally {
      await redis.restore();
    }
  });
});

describe('SIGTERM in the middle of the traffic', () => {
  it('the API answers what it has started, and exits with 0', async () => {
    const api = await start('api');
    const traffic = load(async () => {
      const r = await fetch(`${api.base}/workspaces/${ws.slug}/dashboards`, {
        headers: { authorization: bearer(owner) },
      });
      return r.status;
    });
    await sleep(500);
    const code = await stop(api);
    await traffic.end();
    expect(code).toBe(0);
    expect(new Set(traffic.statuses)).toEqual(new Set([200]));
  });

  it.each(['api', 'ingest'] as const)(
    '%s is not held open by a connection nobody used',
    async (name) => {
      const service = await start(name);
      const silent = connect(Number(new URL(service.base).port), '127.0.0.1');
      silent.on('error', () => undefined);
      await once(silent, 'connect');
      expect(await stop(service)).toBe(0);
      silent.destroy();
    },
  );

  it('ingest stores what it accepted, and exits with 0', async () => {
    const ingest = await start('ingest');
    const before = await stored();
    const traffic = load(async () => (await send(ingest)).status);
    await sleep(500);
    const code = await stop(ingest);
    await traffic.end();
    expect(code).toBe(0);
    const accepted = traffic.statuses.filter((status) => status === 202).length;
    expect(accepted).toBeGreaterThan(0);
    expect((await stored()) - before).toBe(accepted);
  });
});

describe('one workspace whose rollups fail', () => {
  it('does not hold back the others', async () => {
    const stranger = await newUser(harness.db, 'poison-owner');
    const other = await newWorkspace(harness, stranger, 'poison');
    // Not the shared one: a pass in an earlier test may have moved its watermark past a
    // minute ago, and this event would be behind it.
    const fine = await newWorkspace(harness, stranger, 'fine');
    // Two amounts whose sum is above the largest double. Ingest refuses them now, but
    // an event stored before that would still be here.
    await harness.db.$executeRaw`
      INSERT INTO events (tenant_id, id, at, ingested_at, event, user_hash, properties)
      SELECT ${other.id}::uuid, gen_random_uuid(), now(), now() - INTERVAL '1 minute', 'Paid',
             decode(repeat('00', 16), 'hex'), '{"amount": 1e308}'::jsonb
        FROM generate_series(1, 2)`;
    await harness.db.$executeRaw`
      INSERT INTO events (tenant_id, id, at, ingested_at, event, user_hash)
      SELECT ${fine.id}::uuid, gen_random_uuid(), now(), now() - INTERVAL '1 minute', 'Fine',
             decode(repeat('00', 16), 'hex')`;
    try {
      // Healthy means a pass was completed, with the broken workspace in it.
      const aggregator = await start('aggregator');
      expect(aggregator.output()).toMatch(new RegExp(`${other.id}.*overflow`, 'u'));
      const counted = await harness.db.$queryRaw<{ n: number }[]>`
        SELECT count::int AS n FROM event_hours WHERE tenant_id = ${fine.id}::uuid AND event = 'Fine'`;
      expect(counted).toEqual([{ n: 1 }]);
    } finally {
      await harness.db
        .$executeRaw`DELETE FROM events WHERE tenant_id IN (${other.id}::uuid, ${fine.id}::uuid)`;
      await harness.db.tenant.deleteMany({ where: { id: { in: [other.id, fine.id] } } });
      await harness.db.user.deleteMany({ where: { id: stranger.id } });
    }
  });
});
