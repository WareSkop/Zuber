import React, { useRef } from 'react';
import { ExternalLink, FileText, Folder, MoreVertical } from 'lucide-react';
import type { BaseRecord } from '../../base/baseEngine';
import { getPropertyValue, formatDateTime } from '../../base/baseEngine';
import { normalizeBoardCardColor, type BasePropertyConfig, type BoardCardColor } from '../../base/baseConfig';
import { resolveCellLink } from '../../base/baseCellFormat';

export interface BaseBoardCardProps {
  record: BaseRecord;
  columns: string[];
  displayNames: Record<string, string>;
  propertyConfigs?: Record<string, BasePropertyConfig>;
  groupByProp: string;
  swimlaneProp?: string;
  cardColor?: BoardCardColor;
  isMobile?: boolean;
  readOnly?: boolean;
  isDragging?: boolean;
  onSelectNote: (path: string) => void;
  onDragStart: (path: string, e: React.DragEvent) => void;
  onDragEnd: () => void;
  onOpenMoveSheet?: (record: BaseRecord) => void;
  onOpenContextMenu?: (record: BaseRecord, position?: { x: number; y: number } | null) => void;
}

export const BaseBoardCard: React.FC<BaseBoardCardProps> = ({
  record,
  columns,
  displayNames,
  propertyConfigs,
  cardColor,
  isMobile = false,
  readOnly = false,
  isDragging = false,
  onSelectNote,
  onDragStart,
  onDragEnd,
  onOpenMoveSheet,
  onOpenContextMenu,
}) => {
  const cardRef = useRef<HTMLDivElement>(null);
  const noteName = record.file.name ? record.file.name.replace(/\.md$/i, '') : record.file.path;
  const effectiveColor: BoardCardColor =
    cardColor ?? normalizeBoardCardColor(getPropertyValue(record, 'cardColor'));

  const handleDragStart = (e: React.DragEvent) => {
    try {
      e.dataTransfer?.setData('text/plain', record.file.path);
    } catch {}
    if (e.currentTarget) {
      e.currentTarget.classList.add('is-dragging');
      (e.currentTarget as HTMLElement).style.opacity = '0.5';
    }
    onDragStart(record.file.path, e);
  };

  const handleDragEnd = (e: React.DragEvent) => {
    if (e.currentTarget) {
      e.currentTarget.classList.remove('is-dragging');
      (e.currentTarget as HTMLElement).style.opacity = '1';
    }
    if (cardRef.current) {
      cardRef.current.classList.remove('is-dragging');
      cardRef.current.style.opacity = '1';
    }
    onDragEnd();
  };

  const handleTriggerMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (onOpenContextMenu) {
      const rect = e.currentTarget.getBoundingClientRect();
      onOpenContextMenu(record, { x: rect.right, y: rect.bottom + 4 });
    } else if (onOpenMoveSheet) {
      onOpenMoveSheet(record);
    }
  };

  const handleContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    if (readOnly || !onOpenContextMenu) return;
    e.preventDefault();
    e.stopPropagation();
    onOpenContextMenu(record, { x: e.clientX, y: e.clientY });
  };

  // Middle Zone: configured properties in exact user order, excluding fixed top (file.name) and bottom (tags)
  const middleFields = columns.filter((c) => c !== 'file.name' && c !== 'tags');
  const renderedMiddleRows = middleFields
    .map((c) => {
      const val = getPropertyValue(record, c);
      if (val === undefined || val === null || val === '') return null;
      const dName = displayNames[c] || c;

      const isDateProp =
        c === 'created' ||
        c === 'file.ctime' ||
        c === 'ctime' ||
        c === 'file.mtime' ||
        c === 'mtime' ||
        (typeof val === 'number' && val > 1000000000000);

      let displayVal: string;
      if (typeof val === 'boolean') {
        displayVal = val ? '✓' : '✗';
      } else if (isDateProp) {
        displayVal = formatDateTime(val);
      } else if (Array.isArray(val)) {
        displayVal = val.join(', ');
      } else {
        displayVal = String(val);
      }

      if (c === 'file.folder') {
        return (
          <div key={c} className="base-card-prop-row" data-prop-key={c}>
            <span className="base-prop-key">{dName}:</span>
            <span className="base-prop-val base-prop-val-folder" title={displayVal}>
              <Folder size={11} className="folder-icon" />
              <span className="base-prop-val-text">{displayVal}</span>
            </span>
          </div>
        );
      }

      const propConf = propertyConfigs?.[c];
      const resolvedLink = !Array.isArray(val) ? resolveCellLink(val, propConf?.type) : null;

      return (
        <div key={c} className="base-card-prop-row" data-prop-key={c}>
          <span className="base-prop-key">{dName}:</span>
          {resolvedLink ? (
            <a
              href={resolvedLink.href}
              target="_blank"
              rel="noopener noreferrer"
              className="base-prop-val base-cell-link"
              title={resolvedLink.href}
              onClick={(e) => e.stopPropagation()}
            >
              <span className="base-cell-link-label">{resolvedLink.label}</span>
              <ExternalLink size={11} className="base-cell-link-icon" />
            </a>
          ) : (
            <span
              className={`base-prop-val ${propConf?.bold ? 'base-col-bold' : ''} ${propConf?.italic ? 'base-col-italic' : ''} ${propConf?.monospace ? 'base-col-mono' : ''}`.trim()}
              title={displayVal}
            >
              {displayVal}
            </span>
          )}
        </div>
      );
    })
    .filter((row): row is React.ReactElement => row !== null);

  // Bottom Zone: tags only when explicitly enabled in columns, always anchored at the very bottom
  const showTags = columns.includes('tags');
  const tagList: string[] = showTags
    ? record.tags && record.tags.length > 0
      ? record.tags
      : Array.isArray(record.properties?.tags)
      ? record.properties.tags
      : []
    : [];

  const hasMenuTrigger = !readOnly && Boolean(onOpenContextMenu || onOpenMoveSheet);

  return (
    <div
      ref={cardRef}
      className={`base-board-card base-board-card--color-${effectiveColor} ${isDragging ? 'is-dragging' : ''}`}
      data-card-color={effectiveColor}
      draggable={!readOnly}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onContextMenu={handleContextMenu}
      onClick={() => onSelectNote(record.file.path)}
    >
      {/* Zone 1 (Top): Always visible, single-line title with ellipsis + context menu trigger */}
      <div className="base-card-top base-card-zone-top" data-zone="top">
        <div className="base-card-top-row">
          <div
            className="base-card-title-link"
            onClick={(e) => {
              e.stopPropagation();
              onSelectNote(record.file.path);
            }}
            title={noteName}
          >
            <FileText size={14} className="base-card-icon" />
            <span className="base-card-title" title={noteName}>
              {noteName}
            </span>
          </div>
          {hasMenuTrigger && (
            <button
              type="button"
              className="base-card-menu-btn base-card-mobile-move-btn"
              onClick={handleTriggerMenu}
              aria-haspopup="menu"
              aria-label={isMobile ? `Move ${noteName}` : `Card options: ${noteName}`}
              title={noteName}
            >
              <MoreVertical size={15} />
            </button>
          )}
        </div>
      </div>

      {/* Zone 2 (Middle): Configurable & ordered fields */}
      {renderedMiddleRows.length > 0 && (
        <div className="base-card-props base-card-zone-middle" data-zone="middle">
          {renderedMiddleRows}
        </div>
      )}

      {/* Zone 3 (Bottom): Optional tags, always anchored at the bottom */}
      {showTags && tagList.length > 0 && (
        <div className="base-card-tags base-card-zone-bottom" data-zone="bottom">
          {tagList.map((tg: string) => {
            const cleanTag = String(tg).replace(/^#/, '');
            return (
              <span key={cleanTag} className="base-tag-pill" title={`#${cleanTag}`}>
                #{cleanTag}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
};
