import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';

import type { Row } from './normalise';
import { BatchWriter } from './writer';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

function row(id: string, clientId = false, at = new Date(0)): Row {
  return {
    id,
    clientId,
    at,
    event: 'e',
    userHash: Buffer.alloc(0),
    properties: {},
  } as unknown as Row;
}

/**
 * A pool whose COMMITs finish only when the test says so, so a test can hold
 * a transaction "stuck in fsync" and look at what the writer does meanwhile.
 */
class FakePool {
  open = 0;
  maxOpen = 0;
  readonly txRows: string[][] = [];
  readonly pendingCommits: (() => void)[] = [];
  /** Ids the "database" already holds: INSERT ... RETURNING skips them. */
  readonly stored = new Set<string>();

  connect() {
    this.open += 1;
    this.maxOpen = Math.max(this.maxOpen, this.open);
    let ids: string[] = [];
    const client = {
      query: (sql: string, params?: unknown[]) => {
        if (sql.startsWith('INSERT')) {
          ids = params![1] as string[];
          this.txRows.push(ids);
          const ats = params![2] as Date[];
          const rows = ids.map((id, i) => ({ id, at: ats[i]! }));
          return Promise.resolve({ rows: rows.filter((r) => !this.stored.has(r.id)) });
        }
        if (sql === 'COMMIT') {
          return new Promise<void>((resolve) =>
            this.pendingCommits.push(() => {
              for (const id of ids) this.stored.add(id);
              resolve();
            }),
          );
        }
        return Promise.resolve({ rows: [] });
      },
      release: () => {
        this.open -= 1;
      },
    };
    return Promise.resolve(client);
  }

  /** Let the oldest pending COMMIT finish. */
  async commitNext(): Promise<void> {
    await settle();
    const next = this.pendingCommits.shift();
    if (next === undefined) throw new Error('no commit is pending');
    next();
    await settle();
  }
}

/** Let every queued microtask and resolved promise run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

function writer(pool: FakePool, maxInFlight?: number, flushRows = 1000): BatchWriter {
  return new BatchWriter(pool as unknown as Pool, flushRows, maxInFlight);
}

describe('BatchWriter', () => {
  it('with one slot, a stuck commit holds every later request in the queue', async () => {
    const pool = new FakePool();
    const w = writer(pool, 1);
    const first = w.write(TENANT, [row('a')]);
    await settle();
    void w.write(TENANT, [row('b')]);
    await settle();
    expect(pool.txRows).toEqual([['a']]);
    await pool.commitNext();
    expect((await first).inserted).toBe(1);
    expect(pool.txRows).toEqual([['a'], ['b']]);
    await pool.commitNext();
    await w.flushAll();
  });

  it('with two slots, the next batch writes while the first commit is stuck', async () => {
    const pool = new FakePool();
    const w = writer(pool, 2);
    const first = w.write(TENANT, [row('a')]);
    await settle();
    const second = w.write(TENANT, [row('b')]);
    await settle();
    // Both transactions are in flight before either has committed.
    expect(pool.txRows).toEqual([['a'], ['b']]);
    expect(pool.pendingCommits).toHaveLength(2);
    await pool.commitNext();
    await pool.commitNext();
    expect((await first).inserted).toBe(1);
    expect((await second).inserted).toBe(1);
    await w.flushAll();
  });

  it('never opens more than maxInFlight transactions per workspace', async () => {
    const pool = new FakePool();
    const w = writer(pool, 2);
    const done: Promise<unknown>[] = [];
    for (let i = 0; i < 10; i += 1) {
      done.push(w.write(TENANT, [row(`r${String(i)}`)]));
      await settle();
    }
    expect(pool.maxOpen).toBe(2);
    while (pool.pendingCommits.length > 0) await pool.commitNext();
    await Promise.all(done);
    // Everything that arrived while both slots were busy went out together.
    expect(pool.txRows.length).toBeLessThan(10);
    expect(pool.txRows.flat().sort()).toEqual(
      Array.from({ length: 10 }, (_, i) => `r${String(i)}`).sort(),
    );
    await w.flushAll();
  });

  it('gives each workspace its own slots', async () => {
    const pool = new FakePool();
    const w = writer(pool, 1);
    void w.write(TENANT, [row('a')]);
    void w.write(OTHER, [row('b')]);
    await settle();
    expect(pool.maxOpen).toBe(2);
    await pool.commitNext();
    await pool.commitNext();
    await w.flushAll();
  });

  it('respects flushRows across queued requests', async () => {
    const pool = new FakePool();
    const w = writer(pool, 1, 3);
    void w.write(TENANT, [row('a')]);
    await settle();
    void w.write(TENANT, [row('b'), row('c')]);
    void w.write(TENANT, [row('d'), row('e')]);
    while (pool.pendingCommits.length > 0 || pool.txRows.length < 3) await pool.commitNext();
    expect(pool.txRows).toEqual([['a'], ['b', 'c'], ['d', 'e']]);
    await w.flushAll();
  });

  it('reports a duplicate id as new to exactly one request', async () => {
    const pool = new FakePool();
    const w = writer(pool, 2);
    const a = w.write(TENANT, [row('dup', true)]);
    const b = w.write(TENANT, [row('dup', true)]);
    await settle();
    await pool.commitNext();
    const results = await Promise.all([a, b]);
    expect(results.map((r) => r.inserted).sort()).toEqual([0, 1]);
    await w.flushAll();
  });

  it('counts one id at two timestamps as two events, because both are stored', async () => {
    const pool = new FakePool();
    const w = writer(pool);
    const rows = [row('same', true, new Date(1)), row('same', true, new Date(2))];
    const result = w.write(TENANT, rows);
    await pool.commitNext();
    expect((await result).inserted).toBe(2);
    await w.flushAll();
  });

  it('flushAll waits for every in-flight transaction', async () => {
    const pool = new FakePool();
    const w = writer(pool, 2);
    void w.write(TENANT, [row('a')]);
    await settle();
    void w.write(TENANT, [row('b')]);
    let flushed = false;
    const all = w.flushAll().then(() => {
      flushed = true;
    });
    await settle();
    await pool.commitNext();
    expect(flushed).toBe(false);
    await pool.commitNext();
    await all;
    expect(flushed).toBe(true);
  });

  it('answers the request when Postgres refuses the connection, and keeps working', async () => {
    const pool = new FakePool();
    const connect = pool.connect.bind(pool);
    pool.connect = () => Promise.reject(new Error('ECONNREFUSED'));
    const w = writer(pool, 1);
    await expect(w.write(TENANT, [row('a')])).rejects.toThrow('ECONNREFUSED');
    pool.connect = connect;
    const again = w.write(TENANT, [row('a')]);
    await pool.commitNext();
    expect((await again).inserted).toBe(1);
    await w.flushAll();
  });

  it('rejects a maxInFlight below 1', () => {
    expect(() => writer(new FakePool(), 0)).toThrow(RangeError);
  });
});
