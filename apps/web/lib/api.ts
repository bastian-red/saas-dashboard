import 'server-only';

/**
 * The server-side client for the API.
 *
 * **The browser never calls `apps/api`.** Server components read through
 * `apiFetch` and server actions write through it. One origin for the browser
 * means no CORS surface on the API and no service token in browser JavaScript.
 *
 * **A fresh token per call, never one cached in module scope.** Service tokens
 * live 120 seconds. A module-level token in a long-lived Node process is valid
 * for two minutes after a deploy and rejected for the rest of the day, which is
 * the hardest shape of bug to reproduce. Minting is one HMAC; it is not worth
 * caching.
 *
 * `import 'server-only'` is the enforcement: a client component that imported
 * this for its types would pull `jsonwebtoken` and `AUTH_SECRET` into the browser
 * bundle, and the build fails instead.
 *
 * Every response is parsed with its `@saas/shared` schema. A page renders
 * whatever it is handed, so an API that drifted would produce a blank region
 * rather than an error, and the failure would be blamed on CSS.
 *
 * **Anonymous calls carry the browser's address, signed.** The API rate-limits
 * sign-in and sign-up per address, and every request it sees comes from this
 * server; without the address everybody in the world would share one budget.
 * It travels twice: `x-forwarded-for` for a proxy-hop count that trusts it
 * (local development), and `x-saas-client-address`, HMAC-signed with
 * AUTH_SECRET, which is the one the API believes on a public host, where anyone
 * can write `x-forwarded-for`. Signed-in calls are limited per user and need
 * nothing extra.
 */
import type { SessionUser } from '@saas/shared';
import { CLIENT_ADDRESS_HEADER, mintServiceToken, signClientAddress } from '@saas/shared/server';
import type { z } from 'zod';

import { headers } from 'next/headers';

import { apiBaseUrl, authSecret } from './config';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Structured `details` from the API: which field was refused, and why. */
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

interface RequestOptions {
  readonly method?: string;
  readonly body?: unknown;
  /** For the one call that may take longer than `API_TIMEOUT_MS`. */
  readonly timeoutMs?: number;
}

/**
 * Longer than the API takes to give up on its own dependencies (10 s for a statement), so
 * its sentence arrives; short enough that nobody waits for ever for an API that hangs.
 */
const API_TIMEOUT_MS = 25_000;

/**
 * The browser's address as this server received it: the last entry of
 * `x-forwarded-for`, which the proxy in front of Next wrote (the ones before it are
 * whatever the visitor sent), else `x-real-ip`.
 * Null when neither exists, which is local development, where the API then sees
 * this server's address -- correct, since there is only one browser.
 */
async function clientAddress(): Promise<string | null> {
  try {
    const incoming = await headers();
    const forwarded = incoming.get('x-forwarded-for')?.split(',').at(-1)?.trim();
    return forwarded || incoming.get('x-real-ip') || null;
  } catch {
    // Outside a request (a build-time render): no browser, no address.
    return null;
  }
}

/**
 * The headers that carry `address`. The signed one is skipped for a value that
 * is not an IP (a misconfigured proxy), which then counts as no address at all
 * on a public host rather than failing the request.
 */
function forwardedAddress(address: string): Record<string, string> {
  try {
    return {
      'x-forwarded-for': address,
      [CLIENT_ADDRESS_HEADER]: signClientAddress(address, authSecret()),
    };
  } catch {
    return { 'x-forwarded-for': address };
  }
}

async function call<T>(
  baseUrl: string,
  user: SessionUser | null,
  path: string,
  schema: z.ZodType<T>,
  options: RequestOptions,
): Promise<T> {
  const address = user === null ? await clientAddress() : null;
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      // `null` for the public routes (auth, status): there is no session,
      // so there is nobody to mint a token for, and the address is forwarded.
      ...(user === null ? {} : { authorization: `Bearer ${mintServiceToken(user, authSecret())}` }),
      ...(address === null ? {} : forwardedAddress(address)),
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    // Every route here is per-session and changes as people type. Next's data
    // cache holding one is a chart missing the last hour of events.
    cache: 'no-store',
    signal: AbortSignal.timeout(options.timeoutMs ?? API_TIMEOUT_MS),
  });

  const text = await response.text();
  let payload: unknown = null;
  try {
    payload = text === '' ? null : JSON.parse(text);
  } catch {
    // A non-JSON body means a proxy or an error page answered instead of the app.
    // Reported below with the status, which is the only useful thing left.
  }

  if (!response.ok) {
    const problem = payload as { code?: unknown; message?: unknown; details?: unknown } | null;
    throw new ApiError(
      response.status,
      typeof problem?.code === 'string' ? problem.code : 'INTERNAL',
      typeof problem?.message === 'string'
        ? problem.message
        : `The server answered ${String(response.status)}.`,
      problem?.details,
    );
  }

  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    // Issues go to the server log, never to the page: they quote the payload back,
    // and the payload can carry a destination URL with a token in it.
    console.error(`[web] ${path} did not match its contract`, parsed.error.issues);
    throw new ApiError(
      500,
      'INTERNAL',
      'The server returned something this app does not understand.',
    );
  }
  return parsed.data;
}

/**
 * One call to `apps/api`, parsed. The schema is a parameter, not a generic with a
 * cast, so there is no overload that returns unparsed JSON.
 */
export function apiFetch<T>(
  user: SessionUser | null,
  path: string,
  schema: z.ZodType<T>,
  options: RequestOptions = {},
): Promise<T> {
  return call(apiBaseUrl, user, path, schema, options);
}

/** A query string from the defined entries only, so `undefined` never becomes the text "undefined". */
export function query(params: Record<string, string | null | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') search.set(key, value);
  }
  const text = search.toString();
  return text === '' ? '' : `?${text}`;
}
