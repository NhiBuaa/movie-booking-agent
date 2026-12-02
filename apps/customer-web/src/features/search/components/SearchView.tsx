'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { DiscoveryMovieCard, DiscoveryPage } from '@platform/contracts';
import type { MovieSearchResult } from '../model/types.ts';
import { consumePendingSearchQuery } from '../model/search-handoff.ts';
import {
  AUTH_BROADCAST_CHANNEL,
  CROSS_TAB_SIGNAL_STORAGE_KEY,
} from '../../auth/model/session-state.ts';
import { DiscoveryStatusBanner } from '../../discovery/components/DiscoveryStatusBanner.tsx';
import { PersonalizationControls } from '../../discovery/components/PersonalizationControls.tsx';
import {
  fetchPersonalizationState,
  sendDiscoverySignalIfActive,
  shouldAcceptDiscoveryResponse,
} from '../../discovery/model/personalization-context.ts';
import { SearchHeroNav } from './SearchHeroNav.tsx';
import { SearchSummary } from './SearchSummary.tsx';
import {
  FilterBar,
  type FacetOption,
  type SearchFilterFacetState,
} from './FilterBar.tsx';
import { MovieResultGrid } from './MovieResultGrid.tsx';
import { SearchEmptyState } from './SearchEmptyState.tsx';
import { SearchErrorState } from './SearchErrorState.tsx';
import { SearchLoadingState } from './SearchLoadingState.tsx';
import panelStyles from '../../discovery/styles/discovery-panels.module.css';
import styles from '../styles/search-view.module.css';

interface SearchViewProps {
  initialPage: DiscoveryPage;
  cinemas: FacetOption[];
  genres: FacetOption[];
  formats: FacetOption[];
  dates: FacetOption[];
}

const MINIMIZED_TOPIC_PII_RE = /@|https?:\/\/|\b\d{6,}\b/i;

function toSafeMinimizedTopic(raw: string): string | undefined {
  const cleaned = raw.trim().slice(0, 64);
  if (!cleaned || MINIMIZED_TOPIC_PII_RE.test(cleaned)) return undefined;
  return cleaned;
}

function mapCardToResult(card: DiscoveryMovieCard): MovieSearchResult {
  const parts = [`${card.durationMinutes} phút`];
  if (card.ratingSummary?.averageScore != null) {
    parts.push(`★ ${card.ratingSummary.averageScore.toFixed(1)}`);
  }
  if (card.nextShowtime) {
    parts.push(`Suất gần ${card.nextShowtime.localTime}`);
  }
  return {
    id: card.slug,
    title: card.title,
    posterUrl: card.posterUrl ?? '',
    genre: card.genres.join(', ') || 'Đang cập nhật',
    genres: card.genres,
    durationMinutes: card.durationMinutes,
    durationLabel: parts.join(' · '),
    formats: card.formats,
    cinemas: card.nextShowtime ? [card.nextShowtime.cinemaName] : [],
    dates: card.nextShowtime ? [card.nextShowtime.localDate] : [],
  };
}

const DEFAULT_FILTERS: SearchFilterFacetState = {
  genre: '',
  cinemaId: '',
  format: '',
  localDate: '',
  timeFrom: '',
  timeTo: '',
};

export function SearchView({
  initialPage,
  cinemas,
  genres,
  formats,
  dates,
}: SearchViewProps) {
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState<SearchFilterFacetState>(DEFAULT_FILTERS);
  const [page, setPage] = useState<DiscoveryPage>(initialPage);
  const [items, setItems] = useState<DiscoveryMovieCard[]>(initialPage.items);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [clearTimeNotice, setClearTimeNotice] = useState<string | null>(null);

  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const activeScopeMarkerRef = useRef(initialPage.scopeMarker);
  const activeRevisionRef = useRef(initialPage.stateRevision);
  const activeModeRef = useRef<'ON' | 'OFF'>(
    initialPage.personalizationApplied ? 'ON' : 'OFF',
  );
  const personalizationSyncedRef = useRef(false);
  const signalStateRef = useRef<Awaited<ReturnType<typeof fetchPersonalizationState>>>(null);
  const resultsRegionRef = useRef<HTMLDivElement>(null);
  const latestQueryRef = useRef(query);
  const latestFiltersRef = useRef(filters);
  latestQueryRef.current = query;
  latestFiltersRef.current = filters;

  const runSearch = useCallback(
    async (
      nextQuery: string,
      nextFilters: SearchFilterFacetState,
      cursor?: string,
      append = false,
    ) => {
      const seq = ++requestSeqRef.current;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setIsLoading(true);
      setErrorMessage(null);

      try {
        if (!personalizationSyncedRef.current) {
          const freshState = await fetchPersonalizationState();
          if (controller.signal.aborted || seq !== requestSeqRef.current) return;
          if (freshState) {
            signalStateRef.current = freshState;
            activeScopeMarkerRef.current = freshState.scopeMarker;
            activeRevisionRef.current = Math.max(
              activeRevisionRef.current,
              freshState.stateRevision,
            );
            activeModeRef.current = freshState.mode;
            personalizationSyncedRef.current = true;
          }
        }

        const res = await fetch('/api/discovery/search', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            ...(nextQuery.trim() ? { query: nextQuery.trim() } : {}),
            ...(nextFilters.genre ? { genre: nextFilters.genre } : {}),
            ...(nextFilters.cinemaId ? { cinemaId: nextFilters.cinemaId } : {}),
            ...(nextFilters.format ? { format: nextFilters.format } : {}),
            ...(nextFilters.localDate ? { localDate: nextFilters.localDate } : {}),
            ...(nextFilters.localDate && nextFilters.timeFrom
              ? { timeFrom: nextFilters.timeFrom }
              : {}),
            ...(nextFilters.localDate && nextFilters.timeTo
              ? { timeTo: nextFilters.timeTo }
              : {}),
            ...(cursor ? { cursor } : {}),
            limit: 12,
          }),
        });

        const json = (await res.json().catch(() => null)) as {
          success?: boolean;
          data?: DiscoveryPage;
          error?: { code?: string; message?: string };
        } | null;

        // Drop stale out-of-order response
        if (controller.signal.aborted || seq !== requestSeqRef.current) return;

        if (!res.ok || !json?.success || !json.data) {
          setErrorMessage(
            json?.error?.message ?? 'Không thể tải kết quả tìm kiếm ngay lúc này.',
          );
          if (!append) {
            setItems([]);
          }
          return;
        }

        // Late-response guard: ignore response from older personalization scope/revision
        if (
          !shouldAcceptDiscoveryResponse({
            active: {
              scopeMarker: activeScopeMarkerRef.current,
              stateRevision: activeRevisionRef.current,
              mode: activeModeRef.current,
            },
            response: json.data,
          })
        ) {
          return;
        }
        activeScopeMarkerRef.current = json.data.scopeMarker;
        activeRevisionRef.current = Math.max(
          activeRevisionRef.current,
          json.data.stateRevision,
        );

        setPage(json.data);
        setItems((prev) =>
          append && !json.data!.cursorResetReason
            ? [...prev, ...json.data!.items]
            : json.data!.items,
        );
        if (json.data.cursorResetReason) {
          resultsRegionRef.current?.focus();
        }
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
        if (seq !== requestSeqRef.current) return;
        setErrorMessage('Không thể kết nối dịch vụ tìm kiếm. Vui lòng thử lại.');
      } finally {
        if (seq === requestSeqRef.current) {
          setIsLoading(false);
        }
      }
    },
    [],
  );

  // Consume ephemeral query handed off from Home SearchBar without reading URL query params
  useEffect(() => {
    const initialQ = consumePendingSearchQuery();
    if (initialQ) {
      setQuery(initialQ);
      void runSearch(initialQ, DEFAULT_FILTERS);
    }
    return () => {
      abortRef.current?.abort();
    };
  }, [runSearch]);

  // Sync cross-tab auth / personalization transitions cleanly
  useEffect(() => {
    const syncAndRefresh = async () => {
      const latest = await fetchPersonalizationState();
      signalStateRef.current = latest;
      if (!latest) return;
      const scopeChanged =
        latest.scopeMarker !== activeScopeMarkerRef.current ||
        latest.stateRevision > activeRevisionRef.current ||
        latest.mode !== activeModeRef.current;
      activeScopeMarkerRef.current = latest.scopeMarker;
      activeRevisionRef.current = Math.max(
        activeRevisionRef.current,
        latest.stateRevision,
      );
      activeModeRef.current = latest.mode;
      personalizationSyncedRef.current = true;
      if (scopeChanged) {
        void runSearch(latestQueryRef.current, latestFiltersRef.current);
      }
    };

    let authChannel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      authChannel = new BroadcastChannel(AUTH_BROADCAST_CHANNEL);
      authChannel.onmessage = () => {
        void syncAndRefresh();
      };
    }
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === CROSS_TAB_SIGNAL_STORAGE_KEY) {
        void syncAndRefresh();
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('storage', onStorage);
      authChannel?.close();
    };
  }, [runSearch]);

  const handleFilterChange = (patch: Partial<SearchFilterFacetState>) => {
    const hadTimeWindow = Boolean(filters.timeFrom || filters.timeTo);
    const nextFilters = { ...filters, ...patch };
    if (!nextFilters.localDate) {
      nextFilters.timeFrom = '';
      nextFilters.timeTo = '';
      if (hadTimeWindow && 'localDate' in patch) {
        setClearTimeNotice(
          'Đã tự động bỏ chọn khoảng giờ vì bạn vừa xóa ngày chiếu.',
        );
      }
    } else if ('localDate' in patch) {
      setClearTimeNotice(null);
    }
    if (patch.format) {
      void sendDiscoverySignalIfActive({
        personalization: signalStateRef.current,
        signalType: 'FORMAT_SELECT',
        format: patch.format,
      });
    }
    if (patch.cinemaId) {
      void sendDiscoverySignalIfActive({
        personalization: signalStateRef.current,
        signalType: 'CINEMA_VIEW',
        cinemaId: patch.cinemaId,
      });
    }
    setFilters(nextFilters);
    void runSearch(query, nextFilters);
  };

  const handleResetFilters = () => {
    setClearTimeNotice(null);
    setFilters(DEFAULT_FILTERS);
    void runSearch(query, DEFAULT_FILTERS);
  };

  const handleClearQuery = () => {
    setQuery('');
    void runSearch('', filters);
  };

  const unconfirmedEmpty = items.length === 0 && page.issues.includes('RESULT_INCOMPLETE');
  const summaryText = (() => {
    if (isLoading && items.length === 0) return 'Đang tìm kiếm danh sách phim phù hợp...';
    if (unconfirmedEmpty) return 'Chưa thể xác nhận đầy đủ kết quả tìm kiếm.';
    const modeNote =
      page.executionMode === 'SOURCE_FALLBACK'
        ? ' · Đang đối chiếu trực tiếp từ nguồn chính'
        : page.executionMode === 'LEXICAL'
          ? ' · Khớp từ khóa'
          : page.executionMode === 'HYBRID'
            ? ' · Tìm kiếm kết hợp'
            : '';
    return `Tìm thấy ${items.length} phim${page.nextCursor ? '+' : ''}${
      query.trim() ? ` cho “${query.trim()}”` : ''
    }${modeNote}`;
  })();

  return (
    <div
      className={styles.searchPageRoot}
      data-node-id="456:8"
      data-name="S02 — Kết Quả Tìm Kiếm & Bộ Lọc"
    >
      <main className={styles.mainContent}>
        <SearchHeroNav
          query={query}
          onQueryChange={setQuery}
          onSearchSubmit={(overrideQuery) => {
            const q = overrideQuery !== undefined ? overrideQuery : query;
            const topic = toSafeMinimizedTopic(q);
            if (topic) {
              void sendDiscoverySignalIfActive({
                personalization: signalStateRef.current,
                signalType: 'SEARCH_QUERY_MINIMIZED',
              });
            }
            void runSearch(q, filters);
          }}
          onClearQuery={handleClearQuery}
        />

        <DiscoveryStatusBanner issues={page.issues} compact />

        <PersonalizationControls
          compact
          onStateChanged={(next) => {
            signalStateRef.current = next;
            const changed =
              next.scopeMarker !== activeScopeMarkerRef.current ||
              next.stateRevision > activeRevisionRef.current ||
              next.mode !== activeModeRef.current;
            activeScopeMarkerRef.current = next.scopeMarker;
            activeRevisionRef.current = Math.max(
              activeRevisionRef.current,
              next.stateRevision,
            );
            activeModeRef.current = next.mode;
            personalizationSyncedRef.current = true;
            if (changed) {
              void runSearch(latestQueryRef.current, latestFiltersRef.current);
            }
          }}
        />

        {clearTimeNotice && (
          <div role="status" aria-live="polite" className={panelStyles.searchNotice}>
            {clearTimeNotice}
          </div>
        )}

        {page.cursorResetReason && (
          <div className={panelStyles.searchNotice} role="status" aria-live="polite">
            <span>
              Danh sách kết quả vừa thay đổi nên hệ thống đã tự làm mới lại từ trang đầu.
            </span>
            <button
              type="button"
              onClick={() => void runSearch(query, filters)}
              className={panelStyles.btnSecondary}
              style={{ marginLeft: 12 }}
            >
              Tải lại từ trang đầu
            </button>
          </div>
        )}

        {errorMessage && (
          <div role="alert" className={panelStyles.searchAlert}>
            {errorMessage}
          </div>
        )}

        <SearchSummary summaryText={summaryText} />

        <FilterBar
          filters={filters}
          genres={genres}
          cinemas={cinemas}
          formats={formats}
          dates={dates}
          onFilterChange={handleFilterChange}
          onResetFilters={handleResetFilters}
        />

        <div ref={resultsRegionRef} tabIndex={-1} style={{ outline: 'none' }}>
          {isLoading && items.length === 0 ? (
            <SearchLoadingState />
          ) : (errorMessage || unconfirmedEmpty) && items.length === 0 ? (
            <SearchErrorState onRetry={() => void runSearch(query, filters)} />
          ) : items.length > 0 ? (
            <>
              <MovieResultGrid
                movies={items.map(mapCardToResult)}
                onSelectMovie={(selected) => {
                  const matchedCard = items.find((c) => c.slug === selected.id);
                  if (matchedCard) {
                    void sendDiscoverySignalIfActive({
                      personalization: signalStateRef.current,
                      signalType: 'MOVIE_VIEW',
                      movieId: matchedCard.movieId,
                      genre: matchedCard.genres[0],
                    });
                  }
                }}
              />
              {page.nextCursor && (
                <div className={panelStyles.loadMoreWrap}>
                  <button
                    type="button"
                    disabled={isLoading}
                    onClick={() => void runSearch(query, filters, page.nextCursor!, true)}
                    className={panelStyles.btnSecondary}
                  >
                    {isLoading ? 'Đang tải thêm...' : 'Xem thêm phim phù hợp'}
                  </button>
                </div>
              )}
            </>
          ) : (
            <SearchEmptyState
              onResetFilters={handleResetFilters}
              onClearQuery={handleClearQuery}
            />
          )}
        </div>
      </main>
    </div>
  );
}
