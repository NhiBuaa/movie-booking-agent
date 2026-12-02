'use client';

import React, { useState, useRef, useEffect } from 'react';
import Link from 'next/link';
import { ArrowLeft, X, Search } from 'lucide-react';
import styles from '../styles/search-hero-nav.module.css';

const PUBLIC_DISCOVERY_HINTS: readonly string[] = [
  'Chuyến tàu cuối hè',
  'Thành phố không ngủ',
  'Một ngày ở Đà Lạt',
  'IMAX Laser',
  'Tâm lý',
];

interface SearchHeroNavProps {
  query: string;
  onQueryChange: (value: string) => void;
  onSearchSubmit: (submittedQuery?: string) => void;
  onClearQuery: () => void;
}

export function SearchHeroNav({
  query,
  onQueryChange,
  onSearchSubmit,
  onClearQuery,
}: SearchHeroNavProps) {
  const [showSuggestions, setShowSuggestions] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) {
        setShowSuggestions(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setShowSuggestions(false);
    onSearchSubmit();
  };

  return (
    <div className={styles.searchNavRow} data-name="Search and back navigation">
      <Link href="/" className={styles.homeButton} aria-label="Về trang chủ">
        <ArrowLeft size={16} aria-hidden="true" />
        <span>Trang chủ</span>
      </Link>

      <form
        className={styles.searchForm}
        onSubmit={handleFormSubmit}
      >
        <div className={styles.inputWrapper} ref={wrapperRef}>
          <input
            type="search"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            onFocus={() => setShowSuggestions(true)}
            placeholder="Tìm phim theo tên, diễn viên, mô tả hoặc định dạng..."
            aria-label="Tìm kiếm phim"
            className={styles.searchInput}
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                onClearQuery();
                setShowSuggestions(false);
              }}
              className={styles.clearInputButton}
              aria-label="Xóa từ khóa"
            >
              <X size={16} aria-hidden="true" />
            </button>
          )}

          {showSuggestions && (
            <div className={styles.suggestionsPopover} role="listbox" aria-label="Gợi ý tìm kiếm">
              {PUBLIC_DISCOVERY_HINTS.map((hint) => (
                <button
                  key={hint}
                  type="button"
                  role="option"
                  aria-selected={query === hint}
                  className={styles.suggestionItem}
                  onClick={() => {
                    onQueryChange(hint);
                    setShowSuggestions(false);
                    onSearchSubmit(hint);
                  }}
                >
                  {hint}
                </button>
              ))}
              <button
                type="button"
                className={`${styles.suggestionItem} ${styles.suggestionCloseItem}`}
                onClick={() => setShowSuggestions(false)}
              >
                Đóng gợi ý
              </button>
            </div>
          )}
        </div>

        <button type="submit" className={styles.searchSubmitButton}>
          <Search size={16} aria-hidden="true" />
          <span>Tìm phim</span>
        </button>
      </form>
    </div>
  );
}
