import React, { useState, useMemo, useRef, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Check, X } from 'lucide-react';

export interface SearchableSelectOption {
  value: string;
  label: string;
  sublabel?: string;
  searchText?: string;
}

export interface SearchableSelectProps {
  options: SearchableSelectOption[];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  emptyText?: string;
  allowCustomValue?: boolean;
  stripLeadingHash?: boolean;
  sortOptions?: boolean;
  pinnedTopOption?: SearchableSelectOption;
  className?: string;
  inputClassName?: string;
  ariaLabel?: string;
  disabled?: boolean;
  onCustomValueNormalize?: (raw: string) => string;
}

/**
 * Sorts options alphabetically (case-insensitive, locale-aware for Umlauts & numbers).
 */
export function sortSearchableOptions(
  options: SearchableSelectOption[]
): SearchableSelectOption[] {
  return [...options].sort((a, b) =>
    a.label.localeCompare(b.label, undefined, {
      sensitivity: 'base',
      numeric: true,
    })
  );
}

/**
 * Filters options in real time using case-insensitive substring matching.
 * Supports optional leading '#' stripping for tags.
 */
export function filterSearchableOptions(
  options: SearchableSelectOption[],
  query: string,
  stripLeadingHash = false
): SearchableSelectOption[] {
  const trimmed = (query || '').trim();
  if (!trimmed) return options;

  const normalizedQuery = (
    stripLeadingHash ? trimmed.replace(/^#+/, '') : trimmed
  ).toLowerCase();

  if (!normalizedQuery) return options;

  return options.filter((opt) => {
    const labelNorm = (
      stripLeadingHash ? opt.label.replace(/^#+/, '') : opt.label
    ).toLowerCase();
    const valueNorm = (
      stripLeadingHash ? opt.value.replace(/^#+/, '') : opt.value
    ).toLowerCase();
    const sublabelNorm = (opt.sublabel || '').toLowerCase();
    const extraNorm = (opt.searchText || '').toLowerCase();

    return (
      labelNorm.includes(normalizedQuery) ||
      valueNorm.includes(normalizedQuery) ||
      sublabelNorm.includes(normalizedQuery) ||
      extraNorm.includes(normalizedQuery)
    );
  });
}

export const SearchableSelect: React.FC<SearchableSelectProps> = ({
  options,
  value,
  onChange,
  placeholder = '',
  emptyText = 'Keine Treffer',
  allowCustomValue = true,
  stripLeadingHash = false,
  sortOptions = true,
  pinnedTopOption,
  className = '',
  inputClassName = '',
  ariaLabel,
  disabled = false,
  onCustomValueNormalize,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const listIdRef = useRef(`searchable-select-list-${Math.random().toString(36).slice(2, 9)}`);

  const [isOpen, setIsOpen] = useState(false);
  const [isSearching, setIsSearching] = useState(false);
  const [activeIndex, setActiveIndex] = useState<number>(-1);
  const [dropdownRect, setDropdownRect] = useState<{
    top: number;
    left: number;
    width: number;
    openUpward: boolean;
  } | null>(null);

  const sortedOptions = useMemo(() => {
    const base = sortOptions ? sortSearchableOptions(options) : [...options];
    if (pinnedTopOption) {
      return [pinnedTopOption, ...base];
    }
    return base;
  }, [options, sortOptions, pinnedTopOption]);

  const getDisplayForValue = useCallback(
    (val: string): string => {
      const matched = sortedOptions.find((o) => o.value === val);
      if (matched) return matched.label;
      return val;
    },
    [sortedOptions]
  );

  const [inputText, setInputText] = useState<string>(() => getDisplayForValue(value));

  // Keep inputText synced with external value changes when not actively typing
  useEffect(() => {
    if (!isSearching) {
      setInputText(getDisplayForValue(value));
    }
  }, [value, isSearching, getDisplayForValue]);

  const filteredOptions = useMemo(() => {
    if (!isSearching) return sortedOptions;
    return filterSearchableOptions(sortedOptions, inputText, stripLeadingHash);
  }, [sortedOptions, isSearching, inputText, stripLeadingHash]);

  // Keep activeIndex within bounds when filtered list changes
  useEffect(() => {
    if (!isOpen) {
      setActiveIndex(-1);
      return;
    }
    if (filteredOptions.length === 0) {
      setActiveIndex(-1);
    } else if (activeIndex >= filteredOptions.length) {
      setActiveIndex(0);
    }
  }, [isOpen, filteredOptions.length, activeIndex]);

  const updateDropdownPosition = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1200;
    const estimatedHeight = 240;
    const spaceBelow = vh - rect.bottom;
    const openUpward = spaceBelow < estimatedHeight && rect.top > spaceBelow;
    const width = Math.max(rect.width, 180);
    const left = Math.max(8, Math.min(rect.left, vw - width - 8));
    setDropdownRect({
      top: openUpward ? Math.max(8, rect.top - 4) : rect.bottom + 4,
      left,
      width,
      openUpward,
    });
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    updateDropdownPosition();

    const handleOutsideMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        containerRef.current?.contains(target) ||
        dropdownRef.current?.contains(target)
      ) {
        return;
      }
      setIsOpen(false);
      setIsSearching(false);
      if (!allowCustomValue) {
        setInputText(getDisplayForValue(value));
      }
    };

    const handleScrollOrResize = () => updateDropdownPosition();

    document.addEventListener('mousedown', handleOutsideMouseDown);
    window.addEventListener('resize', handleScrollOrResize);
    window.addEventListener('scroll', handleScrollOrResize, true);
    return () => {
      document.removeEventListener('mousedown', handleOutsideMouseDown);
      window.removeEventListener('resize', handleScrollOrResize);
      window.removeEventListener('scroll', handleScrollOrResize, true);
    };
  }, [isOpen, updateDropdownPosition, allowCustomValue, value, getDisplayForValue]);

  const commitOption = useCallback(
    (opt: SearchableSelectOption) => {
      setIsSearching(false);
      setInputText(opt.label);
      setIsOpen(false);
      onChange(opt.value);
    },
    [onChange]
  );

  const commitCustomValue = useCallback(
    (raw: string) => {
      const nextVal = onCustomValueNormalize ? onCustomValueNormalize(raw) : raw.trim();
      setIsSearching(false);
      setIsOpen(false);
      onChange(nextVal);
      setInputText(getDisplayForValue(nextVal));
    },
    [onChange, onCustomValueNormalize, getDisplayForValue]
  );

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const raw = e.target.value;
    setInputText(raw);
    setIsSearching(true);
    setIsOpen(true);
    setActiveIndex(0);
    if (allowCustomValue) {
      const normalized = onCustomValueNormalize ? onCustomValueNormalize(raw) : raw;
      onChange(normalized);
    }
  };

  const handleFocus = () => {
    if (disabled) return;
    setIsOpen(true);
    setIsSearching(false);
    updateDropdownPosition();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!isOpen) {
        setIsOpen(true);
        setActiveIndex(0);
      } else if (filteredOptions.length > 0) {
        setActiveIndex((prev) => (prev + 1) % filteredOptions.length);
      }
      return;
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!isOpen) {
        setIsOpen(true);
        setActiveIndex(Math.max(0, filteredOptions.length - 1));
      } else if (filteredOptions.length > 0) {
        setActiveIndex((prev) =>
          prev <= 0 ? filteredOptions.length - 1 : prev - 1
        );
      }
      return;
    }

    if (e.key === 'Enter') {
      if (!isOpen) return;
      e.preventDefault();
      if (filteredOptions.length > 0) {
        const idx = activeIndex >= 0 && activeIndex < filteredOptions.length ? activeIndex : 0;
        commitOption(filteredOptions[idx]);
      } else if (allowCustomValue) {
        commitCustomValue(inputText);
      } else {
        setIsOpen(false);
        setIsSearching(false);
        setInputText(getDisplayForValue(value));
      }
      return;
    }

    if (e.key === 'Escape') {
      if (isOpen) {
        e.preventDefault();
        e.stopPropagation();
        setIsOpen(false);
        setIsSearching(false);
        if (!allowCustomValue) {
          setInputText(getDisplayForValue(value));
        }
      }
    }
  };

  const showCustomHint =
    allowCustomValue &&
    isSearching &&
    inputText.trim() !== '' &&
    !filteredOptions.some(
      (o) =>
        o.value.toLowerCase() ===
          (onCustomValueNormalize ? onCustomValueNormalize(inputText) : inputText.trim()).toLowerCase() ||
        o.label.toLowerCase() === inputText.trim().toLowerCase()
    );

  const dropdownNode =
    isOpen && dropdownRect ? (
      <div
        ref={dropdownRef}
        id={listIdRef.current}
        role="listbox"
        className={`searchable-select-dropdown ${dropdownRect.openUpward ? 'is-upward' : ''}`}
        style={{
          left: `${dropdownRect.left}px`,
          top: `${dropdownRect.top}px`,
          width: `${dropdownRect.width}px`,
          transform: dropdownRect.openUpward ? 'translateY(-100%)' : undefined,
        }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {filteredOptions.length === 0 && !showCustomHint ? (
          <div className="searchable-select-empty">{emptyText}</div>
        ) : (
          <>
            {filteredOptions.map((opt, idx) => {
              const isSelected = opt.value === value;
              const isHighlighted = idx === activeIndex;
              return (
                <button
                  key={`${opt.value}-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  data-option-value={opt.value}
                  className={`searchable-select-option ${isSelected ? 'is-selected' : ''} ${
                    isHighlighted ? 'is-highlighted' : ''
                  }`}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    commitOption(opt);
                  }}
                >
                  <div className="searchable-select-option-text">
                    <span className="searchable-select-option-label">{opt.label}</span>
                    {opt.sublabel && opt.sublabel !== opt.label && (
                      <span className="searchable-select-option-sublabel">{opt.sublabel}</span>
                    )}
                  </div>
                  {isSelected && <Check size={13} className="searchable-select-check" />}
                </button>
              );
            })}
            {showCustomHint && (
              <button
                type="button"
                role="option"
                aria-selected={false}
                className="searchable-select-option searchable-select-custom-option"
                onMouseDown={(e) => {
                  e.preventDefault();
                  commitCustomValue(inputText);
                }}
              >
                <span className="searchable-select-option-label">
                  &ldquo;{onCustomValueNormalize ? onCustomValueNormalize(inputText) : inputText.trim()}&rdquo;
                </span>
              </button>
            )}
          </>
        )}
      </div>
    ) : null;

  return (
    <div
      ref={containerRef}
      className={`searchable-select ${isOpen ? 'is-open' : ''} ${className}`}
    >
      <div className="searchable-select-input-wrap">
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded={isOpen}
          aria-controls={listIdRef.current}
          aria-autocomplete="list"
          aria-label={ariaLabel}
          disabled={disabled}
          className={`searchable-select-input ${inputClassName}`}
          placeholder={placeholder}
          value={inputText}
          onFocus={handleFocus}
          onClick={() => {
            if (!disabled && !isOpen) {
              setIsOpen(true);
              updateDropdownPosition();
            }
          }}
          onChange={handleInputChange}
          onKeyDown={handleKeyDown}
        />
        {inputText && !disabled && (
          <button
            type="button"
            tabIndex={-1}
            className="searchable-select-clear-btn"
            aria-label="Clear"
            onMouseDown={(e) => {
              e.preventDefault();
              setInputText('');
              setIsSearching(true);
              setIsOpen(true);
              if (allowCustomValue) onChange('');
              inputRef.current?.focus();
            }}
          >
            <X size={12} />
          </button>
        )}
        <button
          type="button"
          tabIndex={-1}
          disabled={disabled}
          className="searchable-select-toggle-btn"
          aria-label="Toggle options"
          onMouseDown={(e) => {
            e.preventDefault();
            if (isOpen) {
              setIsOpen(false);
              setIsSearching(false);
            } else {
              setIsOpen(true);
              setIsSearching(false);
              updateDropdownPosition();
              inputRef.current?.focus();
            }
          }}
        >
          <ChevronDown size={13} />
        </button>
      </div>
      {dropdownNode &&
        (typeof document !== 'undefined'
          ? createPortal(dropdownNode, document.body)
          : dropdownNode)}
    </div>
  );
};
