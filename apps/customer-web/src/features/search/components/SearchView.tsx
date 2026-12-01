'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { DiscoveryMovieCard, DiscoveryPage } from '@platform/contracts';
import type { MovieSearchResult } from '../model/types.ts';
import { consumePendingSearchQuery } from '../model/search-handoff.ts';
import { DiscoveryStatusBanner } from '../../discovery/components/DiscoveryStatusBanner.tsx';
import { PersonalizationControls } from '../../discovery/components/PersonalizationControls.tsx';
import { shouldAcceptDiscoveryResponse } from '../../discovery/model/personalization-context.ts';
import { SearchHeroNav } from './SearchHeroNav.tsx';
import { SearchSummary } from './SearchSummary.tsx';
import {
  FilterBar,
  type FacetOption,
  type SearchFilterFacetState,
} from './FilterBar.tsx';
import { MovieResultGrid } from './MovieResultGrid.tsx';
import { SearchEmptyState } from './SearchEmptyState.tsx';
import panelStyles from '../../discovery/styles/discovery-panels.module.css';
import styles from '../styles/search-view.module.css';

interface SearchViewProps {
  initialPage: DiscoveryPage;
  cinemas: FacetOption[];
  genres: FacetOption[];
  formats: FacetOption[];
  dates: FacetOption[];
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
    posterUrl: card.posterUrl ?? '/images/artworks/poster_chuyen_tau_cuoi_he.png',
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

  const requestSeqRef = useRef(0);
  const activeScopeMarkerRef = useRef(initialPage.scopeMarker);
  const activeRevisionRef = useRef(initialPage.stateRevision);

  const runSearch = useCallback(
    async (
      nextQuery: string,
      nextFilters: SearchFilterFacetState,
      cursor?: string,
      append = false,
    ) => {
      const seq = ++requestSeqRef.current;
      setIsLoading(true);
      setErrorMessage(null);

      try {
        const res = await fetch('/api/discovery/search', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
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
        if (seq !== requestSeqRef.current) return;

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
              mode: page.personalizationApplied ? 'ON' : 'OFF',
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
      } catch {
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
  }, [runSearch]);

  const handleFilterChange = (patch: Partial<SearchFilterFacetState>) => {
    const nextFilters = { ...filters, ...patch };
    if (!nextFilters.localDate) {
      nextFilters.timeFrom = '';
      nextFilters.timeTo = '';
    }
    setFilters(nextFilters);
    void runSearch(query, nextFilters);
  };

  const handleResetFilters = () => {
    setFilters(DEFAULT_FILTERS);
    void runSearch(query, DEFAULT_FILTERS);
  };

  const handleClearQuery = () => {
    setQuery('');
    void runSearch('', filters);
  };

  const summaryText = (() => {
    if (isLoading && items.length === 0) return 'Đang tìm kiếm danh sách phim phù hợp...';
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
            void runSearch(q, filters);
          }}
          onClearQuery={handleClearQuery}
        />

        <DiscoveryStatusBanner issues={page.issues} compact />

        <PersonalizationControls
          compact
          onStateChanged={(next) => {
            const changed =
              next.scopeMarker !== activeScopeMarkerRef.current ||
              next.stateRevision > activeRevisionRef.current;
            activeScopeMarkerRef.current = next.scopeMarker;
            activeRevisionRef.current = Math.max(
              activeRevisionRef.current,
              next.stateRevision,
            );
            if (changed) {
              void runSearch(query, filters);
            }
          }}
        />

        {page.cursorResetReason && (
          <div className={panelStyles.searchNotice}>
            Danh sách kết quả vừa thay đổi nên hệ thống đã tự làm mới lại từ trang đầu.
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

        {items.length > 0 ? (
          <>
            <MovieResultGrid movies={items.map(mapCardToResult)} />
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
      </main>
    </div>
  );
}
