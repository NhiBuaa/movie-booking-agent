export type SeatPosition = 'center' | 'aisle' | 'back';
export type ShowtimeSlot = 'morning' | 'afternoon' | 'evening' | 'late';

export interface CinePreferencesState {
  favoriteCinema: string;
  favoriteGenres: string[];
  preferredSlots: ShowtimeSlot[];
  preferredFormats: string[];
  seatPosition: SeatPosition;
  updatedAtIso: string | null;
}

export const CINE_PREFERENCES_STORAGE_KEY = 'cinora.cine_preferences.v1';

export const DEFAULT_CINE_PREFERENCES: CinePreferencesState = {
  favoriteCinema: 'CGV Đồng Khởi (TP.HCM)',
  favoriteGenres: ['Hành động', 'Khoa học viễn tưởng'],
  preferredSlots: ['evening'],
  preferredFormats: ['IMAX Laser'],
  seatPosition: 'center',
  updatedAtIso: null,
};

export const CINEMA_OPTIONS = [
  'CGV Đồng Khởi (TP.HCM)',
  'Lotte Cinema Nam Sài Gòn',
  'Galaxy Nguyễn Du',
  'BHD Star Bitexco',
  'Beta Cinemas Mỹ Đình (Hà Nội)',
] as const;

export const GENRE_OPTIONS = [
  'Hành động',
  'Tâm lý',
  'Kinh dị',
  'Khoa học viễn tưởng',
  'Hoạt hình',
  'Hài hước',
  'Tài liệu',
  'Phiêu lưu',
] as const;

export const SHOWTIME_SLOT_OPTIONS: { id: ShowtimeSlot; label: string; timeRange: string }[] = [
  { id: 'morning', label: 'Sáng sớm', timeRange: '08:00 – 12:00' },
  { id: 'afternoon', label: 'Buổi chiều', timeRange: '12:00 – 17:00' },
  { id: 'evening', label: 'Buổi tối', timeRange: '17:00 – 21:30' },
  { id: 'late', label: 'Suất khuya', timeRange: 'Sau 21:30' },
];

export const FORMAT_OPTIONS = [
  '2D Phụ đề',
  '3D Digital',
  'IMAX Laser',
  '4DX',
] as const;

export const SEAT_POSITION_OPTIONS: { id: SeatPosition; label: string }[] = [
  { id: 'center', label: 'Ghế giữa (Trung tâm)' },
  { id: 'aisle', label: 'Gần lối đi' },
  { id: 'back', label: 'Hàng ghế sau (Trên cao)' },
];

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function getBrowserStorage(override?: StorageLike | null): StorageLike | null {
  if (override !== undefined) return override;
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function cloneDefaultPreferences(): CinePreferencesState {
  return {
    favoriteCinema: DEFAULT_CINE_PREFERENCES.favoriteCinema,
    favoriteGenres: [...DEFAULT_CINE_PREFERENCES.favoriteGenres],
    preferredSlots: [...DEFAULT_CINE_PREFERENCES.preferredSlots],
    preferredFormats: [...DEFAULT_CINE_PREFERENCES.preferredFormats],
    seatPosition: DEFAULT_CINE_PREFERENCES.seatPosition,
    updatedAtIso: DEFAULT_CINE_PREFERENCES.updatedAtIso,
  };
}

export function loadCinePreferences(storage?: StorageLike | null): CinePreferencesState {
  const store = getBrowserStorage(storage);
  if (!store) {
    return cloneDefaultPreferences();
  }
  try {
    const raw = store.getItem(CINE_PREFERENCES_STORAGE_KEY);
    if (!raw) return cloneDefaultPreferences();
    const parsed = JSON.parse(raw) as Partial<CinePreferencesState> | null;
    if (!parsed || typeof parsed !== 'object') return cloneDefaultPreferences();

    const favoriteCinema =
      typeof parsed.favoriteCinema === 'string' && parsed.favoriteCinema.trim().length > 0
        ? parsed.favoriteCinema
        : DEFAULT_CINE_PREFERENCES.favoriteCinema;
    const favoriteGenres = Array.isArray(parsed.favoriteGenres)
      ? parsed.favoriteGenres.filter((x): x is string => typeof x === 'string')
      : [...DEFAULT_CINE_PREFERENCES.favoriteGenres];
    const validSlots = new Set<ShowtimeSlot>(['morning', 'afternoon', 'evening', 'late']);
    const preferredSlots = Array.isArray(parsed.preferredSlots)
      ? parsed.preferredSlots.filter((x): x is ShowtimeSlot => typeof x === 'string' && validSlots.has(x as ShowtimeSlot))
      : [...DEFAULT_CINE_PREFERENCES.preferredSlots];
    const preferredFormats = Array.isArray(parsed.preferredFormats)
      ? parsed.preferredFormats.filter((x): x is string => typeof x === 'string')
      : [...DEFAULT_CINE_PREFERENCES.preferredFormats];
    const seatPosition: SeatPosition =
      parsed.seatPosition === 'center' || parsed.seatPosition === 'aisle' || parsed.seatPosition === 'back'
        ? parsed.seatPosition
        : DEFAULT_CINE_PREFERENCES.seatPosition;
    const updatedAtIso = typeof parsed.updatedAtIso === 'string' ? parsed.updatedAtIso : null;

    return {
      favoriteCinema,
      favoriteGenres,
      preferredSlots,
      preferredFormats,
      seatPosition,
      updatedAtIso,
    };
  } catch {
    return cloneDefaultPreferences();
  }
}

export function saveCinePreferences(
  prefs: CinePreferencesState,
  storage?: StorageLike | null,
  now: Date = new Date()
): CinePreferencesState {
  const next: CinePreferencesState = {
    favoriteCinema: prefs.favoriteCinema,
    favoriteGenres: [...prefs.favoriteGenres],
    preferredSlots: [...prefs.preferredSlots],
    preferredFormats: [...prefs.preferredFormats],
    seatPosition: prefs.seatPosition,
    updatedAtIso: now.toISOString(),
  };
  const store = getBrowserStorage(storage);
  if (store) {
    try {
      store.setItem(CINE_PREFERENCES_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore quota errors in constrained browsers
    }
  }
  return next;
}

export function resetCinePreferences(storage?: StorageLike | null): CinePreferencesState {
  const defaults = cloneDefaultPreferences();
  const store = getBrowserStorage(storage);
  if (store) {
    try {
      store.removeItem(CINE_PREFERENCES_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
  }
  return defaults;
}
