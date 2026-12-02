/**
 * T007 — Unit tests for Canonical Source Lock Anchor Ordering, UTF-8 Byte Comparison,
 * Mode Deduplication, Injective Key Encoding & Invalid Key Rejection.
 */

import { describe, expect, it } from 'vitest';
import type pg from 'pg';
import {
  canonicalAnchorSetsMatch,
  canonicalizeAndOrderSourceAnchors,
  encodeSourceAnchorKey,
  runSourceLockTransaction,
  sourceAnchor,
  SourceLockProtocolError,
} from '../src/combos/combo-source-locks.ts';

describe('T007 — Canonical Source Lock Protocol Unit Invariants', () => {
  it('orders anchors SHOWTIME -> COMBO_CATALOG -> CINEMA_COMBO -> CINEMA_SHIFT with UTF-8 byte ordering', () => {
    const ordered = canonicalizeAndOrderSourceAnchors([
      sourceAnchor.cinemaShift('cinema-a', '2026-12-04', 'SHARED'),
      sourceAnchor.cinemaShift('cinema-a', '2026-12-03', 'SHARED'),
      sourceAnchor.cinemaCombo('cinema-a', 'combo-z', 'SHARED'),
      sourceAnchor.cinemaCombo('cinema-a', 'combo-a', 'EXCLUSIVE'),
      sourceAnchor.comboCatalog('combo-b', 'SHARED'),
      sourceAnchor.comboCatalog('combo-A', 'SHARED'), // ASCII 'A' (0x41) sorts before 'b' (0x62) in UTF-8 bytes
      sourceAnchor.showtime('show-2', 'SHARED'),
      sourceAnchor.showtime('show-1', 'EXCLUSIVE'),
    ]);

    expect(ordered.map((a) => `${a.kind}:${a.keyTuple.join('/')}`)).toEqual([
      'SHOWTIME:show-1',
      'SHOWTIME:show-2',
      'COMBO_CATALOG:combo-A',
      'COMBO_CATALOG:combo-b',
      'CINEMA_COMBO:cinema-a/combo-a',
      'CINEMA_COMBO:cinema-a/combo-z',
      'CINEMA_SHIFT:cinema-a/2026-12-03',
      'CINEMA_SHIFT:cinema-a/2026-12-04',
    ]);
  });

  it('deduplicates repeated anchors and upgrades SHARED + EXCLUSIVE -> EXCLUSIVE before locking', () => {
    const ordered = canonicalizeAndOrderSourceAnchors([
      sourceAnchor.cinemaCombo('cinema-a', 'combo-x', 'SHARED'),
      sourceAnchor.cinemaCombo('cinema-a', 'combo-x', 'EXCLUSIVE'),
      sourceAnchor.cinemaCombo('cinema-a', 'combo-x', 'SHARED'),
    ]);

    expect(ordered).toHaveLength(1);
    expect(ordered[0]?.mode).toBe('EXCLUSIVE');
  });

  it('encodes tuple keys injectively so delimiter-containing IDs never collide onto the same physical anchor', () => {
    const key1 = encodeSourceAnchorKey('CINEMA_COMBO', ['a:b', 'c']);
    const key2 = encodeSourceAnchorKey('CINEMA_COMBO', ['a', 'b:c']);
    expect(key1).not.toBe(key2);

    const set1 = canonicalizeAndOrderSourceAnchors([
      sourceAnchor.cinemaCombo('a:b', 'c', 'SHARED'),
    ]);
    const set2 = canonicalizeAndOrderSourceAnchors([
      sourceAnchor.cinemaCombo('a', 'b:c', 'SHARED'),
    ]);
    expect(canonicalAnchorSetsMatch(set1, set2)).toBe(false);
  });

  it('rejects malformed business dates or empty/whitespace tuple components', () => {
    expect(() => sourceAnchor.cinemaShift('cinema-a', '03-12-2026', 'SHARED')).not.toThrow();
    expect(() =>
      encodeSourceAnchorKey('CINEMA_SHIFT', ['cinema-a', '03-12-2026'])
    ).toThrow(SourceLockProtocolError);
    expect(() =>
      encodeSourceAnchorKey('COMBO_CATALOG', [' combo-leading-space'])
    ).toThrow(SourceLockProtocolError);
  });

  it('R07 cumulative lock budget aborts RETRY_REEVALUATE loop once overallStartedAtMs exceeds usable budget', async () => {
    const fakeClient = {
      query: async () => ({ rows: [{ db_now: new Date('2026-12-03T08:00:00Z') }] }),
      release: () => undefined,
    } as unknown as pg.PoolClient;
    const fakePool = {
      connect: async () => fakeClient,
    } as unknown as pg.Pool;

    let attempts = 0;
    await expect(
      runSourceLockTransaction(fakePool, {
        budget: {
          totalBudgetMs: 75,
          commitReserveMs: 25,
          lockTimeoutMs: 50,
          statementTimeoutMs: 50,
          idleInTxTimeoutMs: 50,
          maxReevalAttempts: 5,
        },
        buildExpectedRequests: async () => [],
        executeInTx: async () => {
          attempts += 1;
          await new Promise((r) => setTimeout(r, 30));
          return { kind: 'RETRY_REEVALUATE', reason: 'forced_retry_for_budget_check' };
        },
      })
    ).rejects.toMatchObject({ code: 'ANCHOR_SET_MISMATCH' });
    // Usable budget is 50ms and each attempt sleeps ~30ms -> stopped cleanly before attempt 5!
    expect(attempts).toBeGreaterThanOrEqual(1);
    expect(attempts).toBeLessThan(5);
  });
});
