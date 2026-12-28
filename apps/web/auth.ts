/**
 * The session, and the one place a password passes through this app.
 *
 * The split with `apps/api` is why this file is short. The API owns the user
 * table, the scrypt hash and the constant-time comparison, and answers
 * `POST /auth/sign-in` with a `SessionUser` or an `INVALID`. This file owns the
 * cookie: it forwards a credential once and keeps the answer.
 *
 * A JWT session, not a database one: a database session would need this app to
 * hold a Postgres connection, and the web tier talks to the API and to nothing
 * else.
 *
 * `trustHost: true` because the app is reached only on the host it is configured
 * with (`AUTH_URL`). Without it Auth.js refuses to run outside Vercel with a 500
 * and no useful message.
 */
import { sessionUserSchema, signInSchema, type SessionUser } from '@saas/shared';
import NextAuth, { CredentialsSignin } from 'next-auth';
import Credentials from 'next-auth/providers/credentials';

import { ApiError, apiFetch } from './lib/api';

/** The password was not checked at all, for a reason the person can be told. */
export class SignInRefused extends CredentialsSignin {
  constructor(override readonly code: 'limited' | 'unavailable') {
    super();
  }
}

/**
 * `null` becomes a generic `CredentialsSignin`, so the reason never reaches the
 * browser, which is correct: "no such account" and "wrong password" are one answer
 * to anyone who is not the account holder.
 */
async function verifyCredentials(raw: unknown): Promise<SessionUser | null> {
  const parsed = signInSchema.safeParse(raw);
  if (!parsed.success) return null;

  try {
    return await apiFetch(null, '/auth/sign-in', sessionUserSchema, {
      method: 'POST',
      body: parsed.data,
    });
  } catch (error) {
    // A 400 is a wrong password. Nothing else says anything about the password, so
    // it must not read as one: the form tells these two apart (signInAction).
    if (error instanceof ApiError && error.status === 429) throw new SignInRefused('limited');
    if (error instanceof ApiError && error.code === 'INVALID') return null;
    console.error('[web] sign-in could not be completed:', error);
    throw new SignInRefused('unavailable');
  }
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  trustHost: true,
  session: { strategy: 'jwt' },
  // Auth.js's own pages are never rendered; an unstyled framework page is a seam.
  pages: { signIn: '/sign-in', error: '/sign-in' },
  providers: [
    Credentials({
      credentials: {
        email: { label: 'Email', type: 'email' },
        password: { label: 'Password', type: 'password' },
      },
      authorize: (raw) => verifyCredentials(raw),
    }),
  ],
  callbacks: {
    /**
     * `user` is present only on the sign-in pass. Parsed rather than cast: a
     * response that drifted from the contract produces no session instead of one
     * whose `id` is undefined, and the id is not cosmetic here -- it is the `sub`
     * of every service token, and so the member every workspace request is checked against.
     */
    jwt({ token, user }) {
      if (!user) return token;
      const parsed = sessionUserSchema.safeParse(user);
      if (!parsed.success) return null;
      token.saas = parsed.data;
      return token;
    },
    session({ session, token }) {
      const parsed = sessionUserSchema.safeParse(token.saas);
      // No user rather than a half-built one; every caller reads a missing user as
      // "signed out", which is the safe reading.
      if (!parsed.success) return { ...session, user: undefined as never };
      return { ...session, user: parsed.data };
    },
  },
});
