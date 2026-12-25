import { Redis } from 'ioredis';
import { Pool } from 'pg';

import { AdmissionControl } from './admission';
import { loadConfig } from './config';
import { INVALIDATE_CHANNEL, KeyDirectory } from './directory';
import { buildServer } from './server';
import { BatchWriter } from './writer';

/** How long a stop waits for the requests in progress. */
const DRAIN_MS = 5000;

async function main(): Promise<void> {
  const config = loadConfig();
  // Writes take up to maxInFlight connections per busy workspace, plus key
  // lookups; a waiting pool.connect() shows up as `connect` in a slow trace.
  const pool = new Pool({ connectionString: config.databaseUrl, max: config.poolMax });
  // Postgres can close a connection at any moment, idle or in use. Without a listener
  // on each, `pg`'s error event ends the process; the query itself still fails.
  pool.on('error', (e) => {
    process.stderr.write(
      `${JSON.stringify({ service: 'ingest', event: 'postgres_connection_lost', error: e.message })}\n`,
    );
  });
  pool.on('connect', (client) => client.on('error', () => undefined));
  const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 1 });
  const subscriber = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
  const directory = new KeyDirectory(pool);
  const writer = new BatchWriter(pool, config.flushRows, config.maxInFlight);

  await subscriber.subscribe(INVALIDATE_CHANNEL);
  subscriber.on('message', (_channel: string, tenantId: string) =>
    directory.invalidateTenant(tenantId),
  );

  const app = buildServer({
    pool,
    redis,
    directory,
    admission: new AdmissionControl(redis),
    writer,
    version: config.version,
  });
  await app.listen({ port: config.port, host: '0.0.0.0' });
  process.stdout.write(
    `${JSON.stringify({ service: 'ingest', event: 'listening', port: config.port })}\n`,
  );

  const shutdown = async () => {
    // Stop taking requests, write what is buffered, then close. Closing waits for every
    // connection, and one that was opened and never used would hold it for good.
    setTimeout(() => {
      app.server.closeAllConnections();
    }, DRAIN_MS).unref();
    await app.close();
    await writer.flushAll();
    await Promise.allSettled([pool.end(), redis.quit(), subscriber.quit()]);
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown());
  process.once('SIGINT', () => void shutdown());
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${JSON.stringify({ service: 'ingest', event: 'fatal', error: String(error) })}\n`,
  );
  process.exit(1);
});
