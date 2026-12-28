/**
 * The API's Redis connection.
 *
 * Two jobs: the throttler's storage, and the results cache. Both are
 * rebuildable; neither is a source of truth. One connection is enough because
 * this process never subscribes to anything.
 *
 * The throttler's storage is Redis rather than the default in-memory one because
 * a limit that resets when a process restarts, and that counts separately on each
 * replica, is not a limit.
 */
import { Inject, Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { DomainError } from '@saas/shared';
import { Redis } from 'ioredis';

import { OUTAGE } from '../common/domain-error.filter';
import { API_CONFIG, type ApiConfig } from '../config/config';

const INGEST_INVALIDATE = 'ingest:invalidate';

/** A command lost with its connection would otherwise wait for about 10 s of reconnects. */
const COMMAND_TIMEOUT_MS = 2000;

@Injectable()
export class RedisService implements OnModuleInit, OnApplicationShutdown {
  readonly client: Redis;

  constructor(@Inject(API_CONFIG) config: ApiConfig) {
    this.client = new Redis(config.redisUrl, {
      // Fail rather than queue. The default buffers commands issued before the
      // connection is up and replays them later, which would let `/health` pass
      // against a Redis that is not there.
      enableOfflineQueue: false,
      // A command cut off by a drop is retried once, not for ten seconds.
      maxRetriesPerRequest: 1,
      // Not sent again later either: by then the caller has been told that it failed.
      autoResendUnfulfilledCommands: false,
      lazyConnect: true,
      commandTimeout: COMMAND_TIMEOUT_MS,
    });

    // Attached in the constructor, before anything can connect. ioredis emits
    // `error` on a blip, and an EventEmitter with no `error` listener throws --
    // in Node an uncaught exception that takes the whole API down because Redis
    // hiccuped for 200ms.
    this.client.on('error', (error) => {
      console.error('[api] redis error', error);
    });
  }

  async onModuleInit(): Promise<void> {
    await this.client.connect();
  }

  /** Run a command the request cannot do without: if Redis is away, the answer is 503. */
  async need<T>(command: (redis: Redis) => Promise<T>): Promise<T> {
    try {
      return await command(this.client);
    } catch (error) {
      console.error('[api] redis is not available:', (error as Error).message);
      throw new DomainError('UNAVAILABLE', OUTAGE);
    }
  }

  /**
   * Tell ingest that a workspace's plan or keys changed. The change is already
   * committed, so a failure here must not make it look refused. Ingest accepts
   * nothing while Redis is away, and forgets a cached key after 30 s.
   */
  async evictIngest(tenantId: string): Promise<void> {
    await this.client.publish(INGEST_INVALIDATE, tenantId).catch((error: unknown) => {
      console.error('[api] ingest was not told of a change:', (error as Error).message);
    });
  }

  /** Not `onModuleDestroy`: that runs while requests are still being answered. */
  async onApplicationShutdown(): Promise<void> {
    // `quit`, not `disconnect`: it waits for in-flight replies rather than
    // cutting the socket under one.
    // It rejects when Redis is already gone, and then there is nothing to wait for.
    await this.client.quit().catch(() => {
      this.client.disconnect();
    });
  }
}
