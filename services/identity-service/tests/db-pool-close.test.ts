import { EventEmitter } from 'node:events';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { closePoolAndWait, trackPoolClients } from '../src/db/client.ts';

class FakePool extends EventEmitter {
  async end(): Promise<void> {
    // Reproduces pg-pool's early resolution before socket FIN / `remove`.
  }
}

describe('db/client closePoolAndWait', () => {
  it('waits until all tracked clients emit remove even when pool.end() resolves early', async () => {
    const fakePool = new FakePool();
    const pool = fakePool as unknown as pg.Pool;
    trackPoolClients(pool);

    const clientA = {} as pg.PoolClient;
    const clientB = {} as pg.PoolClient;
    fakePool.emit('connect', clientA);
    fakePool.emit('connect', clientB);

    let resolved = false;
    const closing = closePoolAndWait(pool).then(() => {
      resolved = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(resolved).toBe(false);

    fakePool.emit('remove', clientA);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(resolved).toBe(false);

    fakePool.emit('remove', clientB);
    await closing;
    expect(resolved).toBe(true);
    expect(fakePool.listenerCount('remove')).toBe(1);
  });

  it('resolves immediately via pool.end() when no tracked clients remain open', async () => {
    const fakePool = new FakePool();
    const pool = fakePool as unknown as pg.Pool;
    trackPoolClients(pool);

    const client = {} as pg.PoolClient;
    fakePool.emit('connect', client);
    fakePool.emit('remove', client);

    await expect(closePoolAndWait(pool)).resolves.toBeUndefined();
    expect(fakePool.listenerCount('remove')).toBe(1);
  });

  it('falls back to pool.end() for untracked pools', async () => {
    const fakePool = new FakePool();
    let endCalled = false;
    fakePool.end = async () => {
      endCalled = true;
    };

    await closePoolAndWait(fakePool as unknown as pg.Pool);
    expect(endCalled).toBe(true);
  });
});
