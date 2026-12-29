/**
 * The database, as two narrow doors instead of one wide one.
 *
 * - `tenant(tenantId, fn)`: every tenant table, inside withTenant, so row-level
 *   security scopes every statement `fn` runs. The only way a feature reaches
 *   dashboards, members, keys or events.
 * - `global`: the tables that have no tenant (users, the webhook ledger) and the
 *   audited SECURITY DEFINER functions that answer a question before a tenant is
 *   known. Typed as exactly those, so a feature cannot reach `tenants` or
 *   `dashboards` through it.
 *
 * The client itself is private. A feature that wants to "just query" has no
 * handle to do it with; that is the point. It connects as saas_app
 * (boot.ts refuses anything else), so even a raw query that slipped through
 * would see no tenant's rows without a tenant context.
 */
import { Inject, Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import {
  createPrismaClient,
  pingDatabase,
  withTenant,
  type PrismaClient,
  type TenantTx,
} from '@saas/db';

import { APP_ROLE, BootError } from '../config/boot';
import { API_CONFIG, type ApiConfig } from '../config/config';

const SLOW_TIMEOUT_MS = 60_000;

export interface WorkspaceRow {
  tenant_id: string;
  slug: string;
  name: string;
  role: string;
  plan: string;
  subscription_status: string | null;
  branding: unknown;
}

export interface GlobalDb {
  readonly user: PrismaClient['user'];
  readonly webhookEvent: PrismaClient['webhookEvent'];
  userWorkspaces(userId: string): Promise<WorkspaceRow[]>;
  inviteByToken(tokenHash: string): Promise<
    {
      tenant_id: string;
      invite_id: string;
      email: string;
      role: string;
      expires_at: Date;
      accepted_at: Date | null;
      workspace_name: string;
    }[]
  >;
  tenantForCustomer(customerId: string): Promise<string | null>;
  ping(): Promise<void>;
}

@Injectable()
export class PrismaService implements OnModuleInit, OnApplicationShutdown {
  private readonly client: PrismaClient;
  /** One connection whose statements may take a minute. It opens when it is first used. */
  private readonly slowClient: PrismaClient;
  readonly global: GlobalDb;

  constructor(@Inject(API_CONFIG) config: ApiConfig) {
    this.client = createPrismaClient({ url: config.databaseUrl });
    this.slowClient = createPrismaClient({
      url: config.databaseUrl,
      queryTimeoutMs: SLOW_TIMEOUT_MS,
      maxConnections: 1,
    });
    const c = this.client;
    this.global = {
      user: c.user,
      webhookEvent: c.webhookEvent,
      userWorkspaces: (userId) =>
        c.$queryRaw<WorkspaceRow[]>`SELECT * FROM user_workspaces(${userId})`,
      inviteByToken: (tokenHash) => c.$queryRaw`SELECT * FROM invite_by_token(${tokenHash})`,
      tenantForCustomer: async (customerId) => {
        const rows = await c.$queryRaw<
          { t: string | null }[]
        >`SELECT tenant_for_customer(${customerId}) AS t`;
        return rows[0]?.t ?? null;
      },
      ping: () => pingDatabase(c),
    };
  }

  /** Run `fn` with row-level security scoped to `tenantId`. */
  tenant<T>(
    tenantId: string,
    fn: (tx: TenantTx) => Promise<T>,
    options?: { timeoutMs?: number },
  ): Promise<T> {
    return withTenant(this.client, tenantId, fn, options);
  }

  /**
   * The same for work whose single statements can outlast the usual limit, such as
   * deleting every event of a workspace. Apart, so that it never holds up a page.
   */
  slowTenant<T>(tenantId: string, fn: (tx: TenantTx) => Promise<T>): Promise<T> {
    return withTenant(this.slowClient, tenantId, fn, { timeoutMs: SLOW_TIMEOUT_MS });
  }

  /**
   * Ask at boot, so a database that is down stops the process with the reason
   * instead of failing the first request. `$connect()` would not: it opens nothing.
   *
   * The role is asked for as well. boot.ts reads the name in DATABASE_URL, but the
   * `pg` driver lets a `?user=` in that URL win over it, and only the server knows
   * whether the role can bypass row-level security.
   */
  async onModuleInit(): Promise<void> {
    await pingDatabase(this.client);
    const [role] = await this.client.$queryRaw<{ name: string; bypass: boolean }[]>`
      SELECT rolname::text AS name, rolsuper OR rolbypassrls AS bypass
        FROM pg_roles WHERE rolname = current_user`;
    if (role?.name !== APP_ROLE || role.bypass) {
      throw new BootError(
        `Connected to Postgres as ${role?.name ?? 'an unknown role'}, not as a ${APP_ROLE} that row-level security binds.`,
      );
    }
  }

  /** Not `onModuleDestroy`: that runs while requests are still being answered. */
  async onApplicationShutdown(): Promise<void> {
    await Promise.all([this.client.$disconnect(), this.slowClient.$disconnect()]);
  }
}
