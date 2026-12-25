import { describe, expect, it } from 'vitest';

import { createPrismaClient, pingDatabase } from './client';

describe('pingDatabase', () => {
  it('fails, and says why, when nothing is listening', async () => {
    // `$connect()` resolves here: the driver opens no connection until a query needs one.
    const prisma = createPrismaClient({ url: 'postgresql://nobody@127.0.0.1:1/none' });
    await expect(pingDatabase(prisma)).rejects.toThrow(
      'Cannot reach Postgres: DatabaseNotReachable',
    );
  });
});
