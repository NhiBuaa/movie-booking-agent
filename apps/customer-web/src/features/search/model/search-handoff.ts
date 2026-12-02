'use client';

let pendingSearchQuery: string | null = null;

/**
 * Ephemeral in-memory client handoff between home SearchBar and /search.
 * Never places raw search text into URLs, localStorage, or sessionStorage.
 */
export function setPendingSearchQuery(query: string): void {
  const trimmed = query.trim();
  pendingSearchQuery = trimmed.length > 0 ? trimmed.slice(0, 200) : null;
}

export function consumePendingSearchQuery(): string {
  const val = pendingSearchQuery ?? '';
  pendingSearchQuery = null;
  return val;
}
