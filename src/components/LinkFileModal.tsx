import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Database,
  File,
  FileImage,
  FileText,
  GitBranch,
  Link2,
  Search,
  X,
} from 'lucide-react';
import { useTranslation } from '../i18n';
import { stripZencExt } from '../crypto/folderCrypto';

export interface LinkableVaultFile {
  path: string;
  name: string;
  basename?: string;
  extension?: string;
}

export interface LinkFileModalProps {
  isOpen: boolean;
  selectedText: string;
  files: LinkableVaultFile[];
  onSelect: (file: LinkableVaultFile) => void;
  onClose: () => void;
}

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif']);

function getFileExtension(file: LinkableVaultFile): string {
  if (file.extension) return file.extension.toLowerCase();
  const clean = stripZencExt(file.path);
  const dot = clean.lastIndexOf('.');
  return dot >= 0 ? clean.slice(dot + 1).toLowerCase() : '';
}

function renderFileIcon(ext: string) {
  if (ext === 'md') return <FileText size={15} className="link-file-icon is-md" />;
  if (ext === 'canvas') return <GitBranch size={15} className="link-file-icon is-canvas" />;
  if (ext === 'base') return <Database size={15} className="link-file-icon is-base" />;
  if (IMAGE_EXTS.has(ext)) return <FileImage size={15} className="link-file-icon is-image" />;
  return <File size={15} className="link-file-icon is-other" />;
}

export const LinkFileModal: React.FC<LinkFileModalProps> = ({
  isOpen,
  selectedText,
  files,
  onSelect,
  onClose,
}) => {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (isOpen) {
      setQuery('');
      setActiveIndex(0);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
    }
  }, [isOpen]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const mapped = files.map((file) => {
      const cleanPath = stripZencExt(file.path);
      const lastSlash = cleanPath.lastIndexOf('/');
      const folder = lastSlash >= 0 ? cleanPath.slice(0, lastSlash) : '';
      const displayName =
        lastSlash >= 0 ? cleanPath.slice(lastSlash + 1) : cleanPath;
      const ext = getFileExtension(file);
      return { file, cleanPath, folder, displayName, ext };
    });

    if (!q) {
      return mapped.slice(0, 80);
    }

    const scored: Array<{
      item: (typeof mapped)[number];
      score: number;
    }> = [];

    for (const item of mapped) {
      const nameLower = item.displayName.toLowerCase();
      const pathLower = item.cleanPath.toLowerCase();
      if (nameLower === q || nameLower.replace(/\.md$/i, '') === q) {
        scored.push({ item, score: 100 });
      } else if (nameLower.startsWith(q)) {
        scored.push({ item, score: 80 });
      } else if (nameLower.includes(q)) {
        scored.push({ item, score: 60 });
      } else if (pathLower.includes(q)) {
        scored.push({ item, score: 30 });
      }
    }

    scored.sort(
      (a, b) =>
        b.score - a.score ||
        a.item.displayName.localeCompare(b.item.displayName, undefined, { sensitivity: 'base' })
    );

    return scored.slice(0, 80).map((s) => s.item);
  }, [files, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (!isOpen || !listRef.current) return;
    const activeEl = listRef.current.querySelector<HTMLElement>('[data-active="true"]');
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, isOpen]);

  if (!isOpen) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filtered.length > 0) {
        setActiveIndex((prev) => (prev + 1) % filtered.length);
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filtered.length > 0) {
        setActiveIndex((prev) => (prev - 1 + filtered.length) % filtered.length);
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const chosen = filtered[activeIndex];
      if (chosen) {
        onSelect(chosen.file);
      }
    }
  };

  const modalNode = (
    <div
      className="modal-backdrop link-file-backdrop"
      style={{ zIndex: 10000 }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className="link-file-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('editor.linkToFileTitle')}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div className="link-file-header">
          <div className="link-file-title-row">
            <Link2 size={16} />
            <span>{t('editor.linkToFileTitle')}</span>
          </div>
          <button
            type="button"
            className="modal-close-btn"
            onClick={onClose}
            aria-label={t('common.close')}
          >
            <X size={16} />
          </button>
        </div>

        {selectedText.trim() && (
          <div className="link-file-selection-preview">
            <span className="link-file-selection-label">{t('editor.linkToFileSelection')}:</span>
            <span className="link-file-selection-text" title={selectedText.trim()}>
              {selectedText.trim()}
            </span>
          </div>
        )}

        <div className="link-file-search-wrap">
          <Search size={15} className="link-file-search-icon" />
          <input
            ref={inputRef}
            type="text"
            className="link-file-search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('editor.linkToFilePlaceholder')}
            autoFocus
          />
        </div>

        <div ref={listRef} className="link-file-results" role="listbox">
          {filtered.length === 0 ? (
            <div className="link-file-empty">{t('editor.linkToFileEmpty')}</div>
          ) : (
            filtered.map((item, idx) => {
              const isActive = idx === activeIndex;
              return (
                <button
                  key={item.file.path}
                  type="button"
                  role="option"
                  aria-selected={isActive}
                  data-active={isActive ? 'true' : 'false'}
                  className={`link-file-row ${isActive ? 'is-active' : ''}`}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => onSelect(item.file)}
                >
                  {renderFileIcon(item.ext)}
                  <span className="link-file-row-text">
                    <span className="link-file-row-name">{item.displayName}</span>
                    {item.folder && (
                      <span className="link-file-row-folder">{item.folder}</span>
                    )}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' && document.body
    ? createPortal(modalNode, document.body)
    : modalNode;
};
