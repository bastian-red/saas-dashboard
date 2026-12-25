import type { Pool, PoolClient } from 'pg';

import type { Row } from './normalise';

/** What makes an event the same one: the table's primary key inside a workspace. */
const keyOf = (r: Pick<Row, 'id' | 'at'>): string => `${r.id} ${String(r.at.getTime())}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/**
 * Group-committed, durable writes.
 *
 * A workspace's writes go out in at most `maxInFlight` transactions at a time
 * (default 2): set the tenant context, insert everything with ON CONFLICT DO
 * NOTHING, commit. When a slot is free, a request's events are written at once
 * (after one microtask, so requests that arrived in the same tick share it);
 * while every slot is busy, everything that arrives waits and goes out together
 * in the next transaction, up to `flushRows` per transaction. Every request
 * is answered with its own share of the result only after the commit, so
 * `202 Accepted` means the events are on disk.
 *
 * Why more than one slot: with a single transaction per workspace, a slow
 * COMMIT (an fsync stall on a shared CI disk) made every request behind it wait
 * for the whole commit before its own write even started. The CI load test saw
 * 102 batches over 200 ms, 68 of them spent queued behind the previous write.
 * A second slot lets the next batch insert and commit while the first is still
 * flushing, so one stall costs one batch, not the queue. Two is enough to hide
 * a single stall without turning group commit into one transaction per request.
 *
 * Concurrent transactions for one workspace stay correct: rows are independent
 * (no ordering contract), and when two batches carry the same client id, the
 * unique index makes the second ON CONFLICT insert wait for the first to commit
 * and then skip the row, so exactly one request reports it as new.
 *
 * Group commit rather than a timer: an idle workspace pays no waiting at all,
 * and a busy one batches exactly as much as arrived during the previous write.
 * The first version flushed on a 50 ms timer, which put a 50 ms floor under
 * every request's latency; scripts/loadtest.sh measured p50 at 72 ms.
 *
 * One transaction per WORKSPACE, never one mixing workspaces: the insert runs
 * under row-level security, and `WITH CHECK` refuses any row whose tenant_id
 * is not the one set for the transaction. A batch that mixed tenants could not
 * be written at all, which is the property working, not a limitation.
 *
 * The two `SET LOCAL ... timeout`s are part of the aggregator's correctness: it
 * reads up to "now minus 5 seconds", which is safe only if no write transaction
 * can stay open longer than that and commit rows with an older ingested_at. A
 * statement cannot run, and the transaction cannot sit idle, for more than
 * WRITE_TIMEOUT_MS (2 s), well inside SAFE_LAG_MS.
 */

export const WRITE_TIMEOUT_MS = 2000;

/** Where one write's time went, in ms: the trace a slow batch logs (server.ts). */
export interface WriteTiming {
  /** Waiting behind this workspace's previous transaction (group commit). */
  queued: number;
  connect: number;
  setup: number;
  insert: number;
  commit: number;
  /** Events in the transaction this request's events went out in. */
  rows: number;
}

export interface WriteResult {
  inserted: number;
  timing: WriteTiming;
}

interface Waiter {
  rows: Row[];
  queuedAt: number;
  resolve: (r: WriteResult) => void;
  reject: (e: unknown) => void;
}

interface Lane {
  waiting: Waiter[];
  /** Write loops in progress for this workspace (at most maxInFlight). */
  running: Set<Promise<void>>;
}

export class BatchWriter {
  private readonly lanes = new Map<string, Lane>();

  constructor(
    private readonly pool: Pool,
    /** At most this many events in one transaction; the rest go in the next. */
    private readonly flushRows: number,
    /** At most this many concurrent transactions per workspace. */
    private readonly maxInFlight = 2,
  ) {
    if (!Number.isInteger(maxInFlight) || maxInFlight < 1) {
      throw new RangeError(`maxInFlight must be a positive integer, got ${String(maxInFlight)}`);
    }
  }

  /** Resolves with how many of `rows` were new (the rest were retries). */
  write(tenantId: string, rows: Row[]): Promise<WriteResult> {
    return new Promise((resolve, reject) => {
      let lane = this.lanes.get(tenantId);
      if (lane === undefined) {
        lane = { waiting: [], running: new Set() };
        this.lanes.set(tenantId, lane);
      }
      lane.waiting.push({ rows, queuedAt: performance.now(), resolve, reject });
      if (lane.running.size < this.maxInFlight) this.start(tenantId, lane);
    });
  }

  /** Wait until every workspace's queue is written (graceful shutdown). */
  async flushAll(): Promise<void> {
    while (this.lanes.size > 0) {
      await Promise.all([...this.lanes.values()].flatMap((l) => [...l.running]));
    }
  }

  private start(tenantId: string, lane: Lane): void {
    const loop = (async () => {
      // One microtask: requests parsed in the same tick join this transaction.
      await Promise.resolve();
      while (lane.waiting.length > 0) {
        const take: Waiter[] = [];
        let count = 0;
        while (
          lane.waiting.length > 0 &&
          (take.length === 0 || count + lane.waiting[0]!.rows.length <= this.flushRows)
        ) {
          const w = lane.waiting.shift()!;
          take.push(w);
          count += w.rows.length;
        }
        await this.flush(tenantId, take);
      }
    })();
    lane.running.add(loop);
    void loop.finally(() => {
      lane.running.delete(loop);
      // A new loop may have started meanwhile; only an idle, empty lane goes.
      if (lane.running.size === 0 && lane.waiting.length === 0) this.lanes.delete(tenantId);
    });
  }

  private async flush(tenantId: string, waiters: Waiter[]): Promise<void> {
    const rows = waiters.flatMap((w) => w.rows);
    const t0 = performance.now();
    let client: PoolClient | undefined;
    let t1: number;
    let t2: number;
    let t3: number;
    let insertedKeys: Set<string>;
    try {
      client = await this.pool.connect();
      t1 = performance.now();
      // BEGIN, both timeouts and the tenant context in ONE round trip (the
      // simple protocol runs several statements per message; parameters would
      // need the extended protocol, one statement each). Measured: five
      // sequential round trips were 6.5 ms of a 13.5 ms idle request. The
      // tenant id is inlined, so it is re-validated here even though it comes
      // from the key directory (a uuid column), never from the client.
      if (!UUID.test(tenantId)) throw new Error(`not a tenant id: ${tenantId}`);
      await client.query(
        `BEGIN; SET LOCAL statement_timeout = ${String(WRITE_TIMEOUT_MS)}; ` +
          `SET LOCAL idle_in_transaction_session_timeout = ${String(WRITE_TIMEOUT_MS)}; ` +
          `SELECT set_config('app.tenant_id', '${tenantId}', true)`,
      );
      t2 = performance.now();
      // ON CONFLICT only when a row can conflict: one with a client-sent id (a
      // retried batch). Server-generated ids are fresh v4 UUIDs, and the
      // speculative insertion ON CONFLICT needs measured at twice the cost of a
      // plain insert (2.2 ms against 1.2 ms for 25 rows).
      const retryable = rows.some((r) => r.clientId);
      const result = await client.query<{ id: string; at: Date }>(
        `INSERT INTO events (tenant_id, id, at, event, user_hash, properties)
         SELECT $1::uuid, u.id, u.at, u.event, u.user_hash, u.properties
           FROM unnest($2::uuid[], $3::timestamptz[], $4::text[], $5::bytea[], $6::jsonb[])
                AS u(id, at, event, user_hash, properties)
         ${retryable ? 'ON CONFLICT DO NOTHING' : ''}
         RETURNING id, at`,
        [
          tenantId,
          rows.map((r) => r.id),
          rows.map((r) => r.at),
          rows.map((r) => r.event),
          rows.map((r) => r.userHash),
          rows.map((r) => JSON.stringify(r.properties)),
        ],
      );
      t3 = performance.now();
      await client.query('COMMIT');
      insertedKeys = new Set(result.rows.map(keyOf));
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      client?.release();
      for (const w of waiters) w.reject(error);
      return;
    }
    client.release();
    // Each stored event is claimed by exactly one waiter: two requests in one flush
    // carrying the same event stored one row, and only one of them may report
    // it as new, or the duplicate's quota would never be refunded.
    const t4 = performance.now();
    for (const w of waiters) {
      let inserted = 0;
      for (const r of w.rows) if (insertedKeys.delete(keyOf(r))) inserted += 1;
      w.resolve({
        inserted,
        timing: {
          queued: t0 - w.queuedAt,
          connect: t1 - t0,
          setup: t2 - t1,
          insert: t3 - t2,
          commit: t4 - t3,
          rows: rows.length,
        },
      });
    }
  }
}
