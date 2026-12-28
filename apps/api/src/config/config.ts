/**
 * Every environment variable the API reads, parsed once, at the edge.
 *
 * Not `@nestjs/config`. That module makes `configService.get('FOO')` reachable
 * from everywhere, which is the problem rather than the feature: a typo is
 * `undefined` at a call site three layers below the boot, and the failure arrives
 * as a request that 500s instead of a process that refused to start. One typed
 * object, built here, injected as a value.
 *
 * **Every read is spelled `env.NAME` literally.** `scripts/env-contract.mjs`
 * finds the names this process needs by scanning the source for that shape and
 * checks them against `turbo.json` and `.env.example` in all four directions. A
 * computed lookup -- `env[name]` -- is invisible to it, and turbo 2 runs in
 * strict env mode, so an undeclared name is stripped silently rather than
 * reported. The gate would then have to be weakened to stay green, which is how
 * a check stops meaning anything.
 *
 * `PORT` before `API_PORT`, matching what every container runtime injects. `.env.example` ships `PORT` empty because a
 * host running `pnpm dev` needs the two services on different ports.
 */
import { z } from 'zod';

const port = z
  .string()
  .trim()
  .regex(/^\d+$/u, 'must be a whole number')
  .transform(Number)
  .pipe(z.number().int().min(1).max(65535));

/**
 * An absolute http(s) URL.
 *
 * The protocol check is the load-bearing half; see the note on `appBaseUrl`.
 */
const httpUrl = z
  .string()
  .trim()
  .url()
  .refine(
    (value) => value.startsWith('http://') || value.startsWith('https://'),
    'must be an http:// or https:// URL',
  );

const positiveInt = z
  .string()
  .trim()
  .regex(/^\d+$/u, 'must be a whole number')
  .transform(Number)
  .pipe(z.number().int().positive());

export interface ApiConfig {
  nodeEnv: string;
  appVersion: string;
  port: number;
  databaseUrl: string;
  redisUrl: string;
  authSecret: string;
  appBaseUrl: string;
  /** Shown to users in the "send your first event" snippet. */
  ingestPublicUrl: string;
  /** Where this API reaches the other services for GET /status. */
  ingestInternalUrl: string;
  aggregatorInternalUrl: string;
  rateLimitGlobal: number;
  rateLimitAuth: number;
  /** Sign-ins to one account, from anywhere, per fifteen minutes. */
  rateLimitAccount: number;
  rateLimitInvite: number;
  /**
   * Proxies in front of this API whose `x-forwarded-for` entries are trusted,
   * which decides `req.ip`: the address an anonymous call is limited by when
   * the web server has not vouched for a browser address (`common/throttle.ts`).
   * Set it to the host's OWN proxies, so `req.ip` is the address the host saw
   * connect. Locally the web server is the only hop (1). Trusting more lets a
   * direct caller pick its own address by writing the header.
   *
   * Measured on Render (2026-11-02) with forged-header sign-in probes: its edge
   * appends two entries after the caller's, so 3 lands on the real caller. At
   * 1 or 2 the counter keyed on rotating proxy addresses and never filled; at 4
   * a direct caller chose its own address.
   */
  trustProxyHops: number;
  /**
   * Accounts that may not leave a workspace: the hosted demo publishes one
   * read-only login, and if one visitor made it leave, the next visitor's
   * sign-in would land in an empty account. Lowercased emails; empty locally.
   */
  demoPinnedUsers: readonly string[];
  billingDriver: string;
  stripeSecretKey: string;
  stripeWebhookSecret: string;
  billingMockSecret: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** Config key back to the variable name a reader can grep for. Written out per key. */
const ENV_NAMES: Record<string, string> = {
  nodeEnv: 'NODE_ENV',
  appVersion: 'APP_VERSION',
  port: 'PORT / API_PORT',
  databaseUrl: 'DATABASE_URL',
  redisUrl: 'REDIS_URL',
  authSecret: 'AUTH_SECRET',
  appBaseUrl: 'APP_BASE_URL',
  ingestPublicUrl: 'INGEST_PUBLIC_URL',
  ingestInternalUrl: 'INGEST_INTERNAL_URL',
  aggregatorInternalUrl: 'AGGREGATOR_INTERNAL_URL',
  rateLimitGlobal: 'RATE_LIMIT_GLOBAL',
  rateLimitAuth: 'RATE_LIMIT_AUTH',
  rateLimitAccount: 'RATE_LIMIT_ACCOUNT',
  rateLimitInvite: 'RATE_LIMIT_INVITE',
  trustProxyHops: 'TRUST_PROXY_HOPS',
  demoPinnedUsers: 'DEMO_PINNED_USERS',
  billingDriver: 'BILLING_DRIVER',
  stripeSecretKey: 'STRIPE_SECRET_KEY',
  stripeWebhookSecret: 'STRIPE_WEBHOOK_SECRET',
  billingMockSecret: 'BILLING_MOCK_SECRET',
};

function blankToUndefined(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === '' ? undefined : value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const schema = z.object({
    nodeEnv: z.string().default('development'),
    appVersion: z.string().default('0.0.0'),
    port,
    databaseUrl: z.string().url(),
    redisUrl: z.string().url(),
    // At least 16 characters, the same floor `scripts/dev.sh` enforces before it
    // execs turbo. One secret, two processes: the web app mints a service token
    // with it and this API verifies it. A mismatch is not a broken sign-in, it is
    // every authenticated call failing at once.
    authSecret: z.string().min(16, 'AUTH_SECRET must be at least 16 characters'),
    // A URL, and specifically an http(s) one. `z.string().url()` alone is not
    // enough: `new URL('localhost:3000')` PARSES -- protocol `localhost:`, path
    // `3000` -- so `.url()` accepts it, and the CORS origin would then be
    // `localhost:`, which no browser ever sends. Measured, not assumed:
    // `z.string().url().safeParse('localhost:3000').success` is `true`.
    appBaseUrl: httpUrl,
    ingestPublicUrl: httpUrl.transform((v) => v.replace(/\/+$/u, '')),
    ingestInternalUrl: httpUrl.transform((v) => v.replace(/\/+$/u, '')),
    aggregatorInternalUrl: httpUrl.transform((v) => v.replace(/\/+$/u, '')),
    rateLimitGlobal: positiveInt,
    rateLimitAuth: positiveInt,
    rateLimitAccount: positiveInt.default(20),
    rateLimitInvite: positiveInt,
    trustProxyHops: positiveInt.pipe(z.number().max(5, 'more than 5 hops is a misconfiguration')),
    demoPinnedUsers: z
      .string()
      .transform((v) =>
        v
          .split(',')
          .map((e) => e.trim().toLowerCase())
          .filter((e) => e !== ''),
      )
      .pipe(z.array(z.string().email('must be a comma-separated list of emails'))),
    billingDriver: z.enum(['stripe', 'mock']),
    stripeSecretKey: z.string().default(''),
    stripeWebhookSecret: z.string().default(''),
    billingMockSecret: z.string().default(''),
  });

  const values = {
    nodeEnv: env.NODE_ENV,
    appVersion: env.APP_VERSION,
    port: env.PORT !== undefined && env.PORT.trim() !== '' ? env.PORT : env.API_PORT,
    databaseUrl: env.DATABASE_URL,
    redisUrl: env.REDIS_URL,
    authSecret: env.AUTH_SECRET,
    appBaseUrl: env.APP_BASE_URL,
    ingestPublicUrl: env.INGEST_PUBLIC_URL,
    ingestInternalUrl: env.INGEST_INTERNAL_URL,
    aggregatorInternalUrl: env.AGGREGATOR_INTERNAL_URL,
    rateLimitGlobal: env.RATE_LIMIT_GLOBAL,
    rateLimitAuth: env.RATE_LIMIT_AUTH,
    rateLimitAccount: env.RATE_LIMIT_ACCOUNT,
    rateLimitInvite: env.RATE_LIMIT_INVITE,
    trustProxyHops: blankToUndefined(env.TRUST_PROXY_HOPS) ?? '1',
    demoPinnedUsers: env.DEMO_PINNED_USERS ?? '',
    billingDriver: blankToUndefined(env.BILLING_DRIVER) ?? 'mock',
    stripeSecretKey: env.STRIPE_SECRET_KEY?.trim() ?? '',
    stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET?.trim() ?? '',
    billingMockSecret: env.BILLING_MOCK_SECRET?.trim() ?? '',
  };
  // zod's own text for a missing name is "expected string, received undefined".
  const parsed = schema.safeParse(values, {
    error: (issue) => (issue.input === undefined ? 'Required' : undefined),
  });

  if (!parsed.success) {
    // Every failing name in one message. Starting a process five times to
    // discover five missing variables is the common experience on a fresh clone,
    // and it is the one this avoids.
    const lines = parsed.error.issues.map(
      (issue) => `  ${ENV_NAMES[String(issue.path[0])] ?? issue.path.join('.')}: ${issue.message}`,
    );
    throw new ConfigError(`Cannot start the API. Fix these in .env:\n${lines.join('\n')}`);
  }

  return parsed.data;
}

/** The injection token. A value provider, so nothing can construct a second config. */
export const API_CONFIG = 'API_CONFIG';
