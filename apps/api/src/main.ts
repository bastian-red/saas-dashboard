/**
 * The API's entry point.
 *
 * `loadConfig()` and `assertBootable()` run **before** `NestFactory.create`, and
 * that order is the point. A Nest bootstrap failure is a stack trace with the one
 * useful line somewhere in the middle; a config failure here is a sentence naming
 * the variables to fix. The same values are parsed again inside the module graph,
 * which is free: `loadConfig` is pure.
 */
import 'reflect-metadata';

import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';

import { AppModule } from './app.module';
import { JSON_BODY_LIMIT_BYTES, assertBootable } from './config/boot';
import { loadConfig } from './config/config';

/** How long a stop waits for the requests in progress. */
const DRAIN_MS = 5000;

async function main(): Promise<void> {
  const config = loadConfig();
  assertBootable(config);

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    // Nest's own logger, minus `log` and `verbose`. The API is not the place for
    // a line per request; that is a reverse proxy's job, and in development it is
    // noise that hides the one warning that matters.
    logger: ['error', 'warn'],
    // The body parser is configured below with an explicit ceiling instead.
    bodyParser: false,
    // Keep the exact request bytes on `request.rawBody`: the billing webhook's
    // signature is over those bytes, and re-serialised JSON is not them.
    rawBody: true,
  });

  // An explicit ceiling, checked against MAX_ANSWERS_BYTES by `assertBootable`.
  // Express's default is 100 KB, which a large draft can exceed honestly.
  app.useBodyParser('json', { limit: JSON_BODY_LIMIT_BYTES });

  // Anonymous budgets key on the client address, which the web app forwards in
  // `x-forwarded-for`. Locally one hop is trusted -- the web server -- and not
  // more: trusting every hop means trusting a header the browser can set. A host
  // whose proxy appends another entry sets TRUST_PROXY_HOPS (config.ts says how).
  app.set('trust proxy', config.trustProxyHops);

  // Nest's default is to keep the process alive on SIGTERM. Enabling this is what
  // makes `PrismaService` and `RedisService` close, so a restart returns its
  // connections instead of leaving Postgres to time them out. `useProcessExit` ends
  // with code 0: by default Nest sends itself the signal again, which reads as killed.
  app.enableShutdownHooks([], { useProcessExit: true });

  // Closing waits for every connection, and one that was opened and never used (a
  // proxy keeps some ready) would hold it for good.
  const server = app.getHttpServer();
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      setTimeout(() => {
        server.closeAllConnections();
      }, DRAIN_MS).unref();
    });
  }

  await app.listen(config.port);
  console.warn(`[api] listening on :${String(config.port)}`);
}

main().catch((error: unknown) => {
  // The message alone. `ConfigError` and `BootError` are written to be read by
  // whoever is starting the process, and a stack in front of "fix these in .env"
  // buries the one line that matters.
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
