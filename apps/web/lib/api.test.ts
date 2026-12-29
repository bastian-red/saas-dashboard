import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';

import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { z } from 'zod';

vi.mock('server-only', () => ({}));
vi.mock('next/headers', () => ({ headers: () => Promise.resolve(new Headers()) }));
const config = vi.hoisted(() => ({ apiBaseUrl: '', authSecret: () => 'x'.repeat(40) }));
vi.mock('./config', () => config);

/** Takes the request and never answers, as an API whose own dependency hangs would. */
const silent = createServer((socket) => void socket.on('error', () => undefined).resume());

beforeAll(async () => {
  await once(silent.listen(0, '127.0.0.1'), 'listening');
  config.apiBaseUrl = `http://127.0.0.1:${String((silent.address() as AddressInfo).port)}`;
});
afterAll(() => {
  silent.close();
});

it('gives up on an API that takes the request and never answers', async () => {
  const { apiFetch } = await import('./api');
  const limit = vi.spyOn(AbortSignal, 'timeout');
  await expect(apiFetch(null, '/x', z.null(), { timeoutMs: 50 })).rejects.toThrow(/timeout/u);

  limit.mockReturnValueOnce(AbortSignal.abort(new Error('the usual limit')));
  await expect(apiFetch(null, '/x', z.null())).rejects.toThrow('the usual limit');
  expect(limit.mock.calls).toEqual([[50], [25_000]]);
});
