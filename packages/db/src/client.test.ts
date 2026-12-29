import { Client } from 'pg';
import { describe, expect, it, vi } from 'vitest';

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

describe('a hosted DATABASE_URL', () => {
  // `require` checks the certificate in pg 8 and is announced to stop doing so in pg 9.
  // If this fails after an upgrade, every hosted URL needs `sslmode=verify-full` first.
  it.each(['require', 'verify-full'])('sslmode=%s checks the server certificate', (mode) => {
    vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const { ssl } = new Client({ connectionString: `postgresql://u:p@db.test/x?sslmode=${mode}` });
    expect(ssl).toEqual({});
  });
});
