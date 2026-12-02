'use client';

import React, { useState, useRef, useEffect } from 'react';
import { ChevronDown, Check, RotateCcw } from 'lucide-react';
import panelStyles from '../../discovery/styles/discovery-panels.module.css';
import styles from '../styles/filter-bar.module.css';

export interface FacetOption {
  id: string;
  label: string;
}

export interface SearchFilterFacetState {
  genre: string;
  cinemaId: string;
  format: string;
  localDate: string;
  timeFrom: string;
  timeTo: string;
}

interface FilterBarProps {
  filters: SearchFilterFacetState;
  genres: FacetOption[];
  cinemas: FacetOption[];
  formats: FacetOption[];
  dates: FacetOption[];
  onFilterChange: (patch: Partial<SearchFilterFacetState>) => void;
  onResetFilters: () => void;
}

const TIME_SLOTS = [
  '08:00',
  '10:00',
  '12:00',
  '14:00',
  '16:00',
  '18:00',
  '20:00',
  '22:00',
  '23:59',
];

export function FilterBar({
  filters,
  genres,
  cinemas,
  formats,
  dates,
  onFilterChange,
  onResetFilters,
}: FilterBarProps) {
  const [openCategory, setOpenCategory] = useState<'genre' | 'cinema' | 'format' | 'date' | null>(null);
  const barRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handleOutside(e: MouseEvent) {
      if (barRef.current && !barRef.current.contains(e.target as Node)) {
        setOpenCategory(null);
      }
    }
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  const hasTimeWindow = Boolean(filters.timeFrom || filters.timeTo);
  const isFilterActive = Boolean(
    filters.genre ||
      filters.cinemaId ||
      filters.format ||
      filters.localDate ||
      hasTimeWindow,
  );

  const cinemaLabel =
    cinemas.find((c) => c.id === filters.cinemaId)?.label ?? 'Tất cả cụm rạp';

  const dropdowns: Array<{
    key: 'genre' | 'cinema' | 'format' | 'date';
    title: string;
    activeValue: string;
    displayLabel: string;
    options: FacetOption[];
    onSelect: (id: string) => void;
  }> = [
    {
      key: 'genre',
      title: 'Thể loại',
      activeValue: filters.genre,
      displayLabel: filters.genre || 'Thể loại: Tất cả',
      options: [{ id: '', label: 'Tất cả thể loại' }, ...genres],
      onSelect: (id) => onFilterChange({ genre: id }),
    },
    {
      key: 'cinema',
      title: 'Rạp chiếu',
      activeValue: filters.cinemaId,
      displayLabel: `Rạp: ${cinemaLabel}`,
      options: [{ id: '', label: 'Tất cả cụm rạp' }, ...cinemas],
      onSelect: (id) => onFilterChange({ cinemaId: id }),
    },
    {
      key: 'format',
      title: 'Định dạng',
      activeValue: filters.format,
      displayLabel: filters.format || 'Định dạng: Tất cả',
      options: [{ id: '', label: 'Tất cả định dạng' }, ...formats],
      onSelect: (id) => onFilterChange({ format: id }),
    },
    {
      key: 'date',
      title: 'Ngày chiếu',
      activeValue: filters.localDate,
      displayLabel: filters.localDate ? `Ngày: ${filters.localDate}` : 'Ngày chiếu: Bất kỳ',
      options: [{ id: '', label: 'Tất cả các ngày' }, ...dates],
      onSelect: (id) =>
        onFilterChange(
          id
            ? { localDate: id }
            : { localDate: '', timeFrom: '', timeTo: '' },
        ),
    },
  ];

  const hasDate = Boolean(filters.localDate);

  return (
    <div className={panelStyles.filterStack} ref={barRef}>
      <div className={styles.filterBarContainer}>
        <div className={styles.dropdownsGroup}>
          {dropdowns.map((item) => {
            const isOpen = openCategory === item.key;
            const isCategoryActive = Boolean(item.activeValue);

            return (
              <div key={item.key} className={styles.dropdownWrapper}>
                <button
                  type="button"
                  aria-expanded={isOpen}
                  className={`${styles.filterTrigger} ${
                    isOpen ? styles.filterTriggerOpen : ''
                  } ${isCategoryActive ? styles.filterTriggerActive : ''}`}
                  onClick={() => setOpenCategory(isOpen ? null : item.key)}
                >
                  <span className={styles.triggerLabel}>{item.displayLabel}</span>
                  <span className={`${styles.chevronIcon} ${isOpen ? styles.chevronIconRotated : ''}`}>
                    <ChevronDown size={14} aria-hidden="true" />
                  </span>
                </button>

                {isOpen && (
                  <div className={styles.dropdownPopover} role="listbox" aria-label={item.title}>
                    {item.options.map((opt) => {
                      const isSelected = item.activeValue === opt.id;
                      return (
                        <button
                          key={opt.id || '__all'}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          className={`${styles.optionItem} ${
                            isSelected ? styles.optionItemSelected : ''
                          }`}
                          onClick={() => {
                            item.onSelect(opt.id);
                            setOpenCategory(null);
                          }}
                        >
                          <span>{opt.label}</span>
                          {isSelected && (
                            <span className={styles.checkIcon}>
                              <Check size={14} aria-hidden="true" />
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <button
          type="button"
          disabled={!isFilterActive}
          onClick={onResetFilters}
          className={`${styles.resetButton} ${
            isFilterActive ? styles.resetButtonActive : styles.resetButtonDisabled
          }`}
        >
          <RotateCcw size={14} aria-hidden="true" />
          <span>Xóa bộ lọc</span>
        </button>
      </div>

      {/* Khung giờ chiếu: bắt buộc chọn ngày trước khi lọc theo khoảng giờ */}
      <div className={panelStyles.timeWindowBar}>
        <div className={panelStyles.timeFieldGroup}>
          <label htmlFor="search-time-from" className={panelStyles.timeLabel}>
            Từ giờ
          </label>
          <select
            id="search-time-from"
            disabled={!hasDate}
            value={filters.timeFrom}
            onChange={(e) => onFilterChange({ timeFrom: e.target.value })}
            className={panelStyles.timeSelect}
          >
            <option value="">Bất kỳ</option>
            {TIME_SLOTS.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </div>

        <div className={panelStyles.timeFieldGroup}>
          <label htmlFor="search-time-to" className={panelStyles.timeLabel}>
            Đến giờ
          </label>
          <select
            id="search-time-to"
            disabled={!hasDate}
            value={filters.timeTo}
            onChange={(e) => onFilterChange({ timeTo: e.target.value })}
            className={panelStyles.timeSelect}
          >
            <option value="">Bất kỳ</option>
            {TIME_SLOTS.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </div>

        {!hasDate ? (
          <p className={panelStyles.timeGuidance}>
            Chọn ngày trước khi lọc theo khoảng giờ.
          </p>
        ) : (
          <p className={panelStyles.timeGuidanceActive}>
            Đang lọc các suất chiếu thuộc riêng ngày {filters.localDate} theo múi giờ rạp.
          </p>
        )}
      </div>
    </div>
  );
}
