import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as profileTypes from '../src/features/profile/model/profile-types.ts';
import {
  CINE_PREFERENCES_STORAGE_KEY,
  CINEMA_OPTIONS,
  DEFAULT_CINE_PREFERENCES,
  FORMAT_OPTIONS,
  GENRE_OPTIONS,
  SEAT_POSITION_OPTIONS,
  SHOWTIME_SLOT_OPTIONS,
  loadCinePreferences,
  resetCinePreferences,
  saveCinePreferences,
  type StorageLike,
} from '../src/features/profile/model/profile-types.ts';

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem(key) {
      return map.get(key) ?? null;
    },
    setItem(key, value) {
      map.set(key, value);
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

describe('Customer Profile S27 Local CinePreferences Storage (A-04 clean)', () => {
  it('removes mock PII fixtures (DEFAULT_PERSONAL_INFO) while preserving 4 preference option groups', () => {
    assert.equal('DEFAULT_PERSONAL_INFO' in profileTypes, false);
    assert.ok(CINEMA_OPTIONS.length >= 4);
    assert.ok(GENRE_OPTIONS.length >= 4);
    assert.ok(SHOWTIME_SLOT_OPTIONS.length === 4);
    assert.ok(FORMAT_OPTIONS.length >= 3);
    assert.ok(SEAT_POSITION_OPTIONS.length === 3);
    assert.equal(DEFAULT_CINE_PREFERENCES.updatedAtIso, null);
  });

  it('persists, reloads, and resets CinePreferences locally in browser storage without claiming backend AI sync', () => {
    const store = createMemoryStorage();
    const initial = loadCinePreferences(store);
    assert.deepEqual(initial, DEFAULT_CINE_PREFERENCES);

    const fixedNow = new Date('2026-12-01T10:15:00.000Z');
    const saved = saveCinePreferences(
      {
        favoriteCinema: 'BHD Star Bitexco',
        favoriteGenres: ['Kinh dị', 'Tài liệu'],
        preferredSlots: ['late'],
        preferredFormats: ['4DX'],
        seatPosition: 'aisle',
        updatedAtIso: null,
      },
      store,
      fixedNow
    );

    assert.equal(saved.updatedAtIso, '2026-12-01T10:15:00.000Z');
    const reloaded = loadCinePreferences(store);
    assert.deepEqual(reloaded, saved);

    // Corrupt storage falls back cleanly to defaults
    store.setItem(CINE_PREFERENCES_STORAGE_KEY, '{not-valid-json');
    assert.deepEqual(loadCinePreferences(store), DEFAULT_CINE_PREFERENCES);

    saveCinePreferences(saved, store, fixedNow);
    const reset = resetCinePreferences(store);
    assert.deepEqual(reset, DEFAULT_CINE_PREFERENCES);
    assert.equal(store.getItem(CINE_PREFERENCES_STORAGE_KEY), null);
  });
});
