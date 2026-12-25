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
import { Redis } from 'ioredis';

import { API_CONFIG, type ApiConfig } from '../config/config';

@Injectable()
export class RedisService implements OnModuleInit, OnApplicationShutdown {
  readonly client: Redis;

  constructor(@Inject(API_CONFIG) config: ApiConfig) {
    this.client = new Redis(config.redisUrl, {
      // Fail rather than queue. The default buffers commands issued before the
      // connection is up and replays them later, which would let `/health` pass
      // against a Redis that is not there.
      enableOfflineQueue: false,
      lazyConnect: true,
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
