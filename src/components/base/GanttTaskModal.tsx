import React, { useState, useMemo, useEffect } from 'react';
import { ExternalLink, Plus, X, Link2, Calendar, Palette, Check, Trash2 } from 'lucide-react';
import type { GanttLink, GanttLinkType } from '../../../shared/types';
import type { BaseRecord } from '../../base/baseEngine';
import { normalizeBoardCardColor, type BoardCardColor } from '../../base/baseConfig';
import {
  addDays,
  createDefaultTargetResolver,
  DEFAULT_GANTT_LINK_OFFSET,
  durationDays,
  getReachableDescendants,
  parseCalendarDate,
  type GanttTaskInput,
} from '../../base/ganttEngine';
import { applyProgressChange, getGanttStatusSettings } from '../../base/ganttStatusSync';
import { useTranslation } from '../../i18n';
import { BottomSheet, useIsMobile } from '../BottomSheet';
import { SearchableSelect, type SearchableSelectOption } from './SearchableSelect';

const GANTT_MODAL_COLOR_OPTIONS: {
  value: BoardCardColor;
  labelKey: string;
  fallback: string;
}[] = [
  { value: 'default', labelKey: 'board.colorDefault', fallback: 'Gray (Default)' },
  { value: 'red', labelKey: 'board.colorRed', fallback: 'Red' },
  { value: 'green', labelKey: 'board.colorGreen', fallback: 'Green' },
  { value: 'yellow', labelKey: 'board.colorYellow', fallback: 'Yellow' },
  { value: 'blue', labelKey: 'board.colorBlue', fallback: 'Blue' },
  { value: 'orange', labelKey: 'board.colorOrange', fallback: 'Orange' },
];

export interface GanttTaskModalSavePayload {
  path: string;
  start: string;
  due: string;
  progress: number;
  status?: string;
  cardColor: BoardCardColor;
  gantt_links: GanttLink[];
  cascade: boolean;
}

export interface GanttTaskModalProps {
  isOpen: boolean;
  onClose: () => void;
  record: BaseRecord;
  filteredRecords: BaseRecord[];
  initialStart: string;
  initialDue: string;
  initialProgress: number;
  initialStatus: string;
  initialColor?: BoardCardColor;
  initialLinks: GanttLink[];
  allGanttTasks: GanttTaskInput[];
  onSave: (payload: GanttTaskModalSavePayload) => Promise<void> | void;
  onRemoveFromGantt?: (path: string) => Promise<void> | void;
  onOpenNote: (path: string) => void;
  readOnly?: boolean;
}

interface EditableGanttLinkRow {
  id: string;
  target: string;
  type: GanttLinkType;
  offset: number;
}

function formatWikiLinkTarget(rec: BaseRecord, basenameCounts: Map<string, number>): string {
  const baseLower = rec.file.name.toLowerCase();
  if ((basenameCounts.get(baseLower) || 0) > 1) {
    const noExt = rec.file.path.replace(/\.md$/i, '');
    return `[[${noExt}]]`;
  }
  return `[[${rec.file.name}]]`;
}

export const GanttTaskModal: React.FC<GanttTaskModalProps> = ({
  isOpen,
  onClose,
  record,
  filteredRecords,
  initialStart,
  initialDue,
  initialProgress,
  initialStatus,
  initialColor = 'default',
  initialLinks,
  allGanttTasks,
  onSave,
  onRemoveFromGantt,
  onOpenNote,
  readOnly = false,
}) => {
  const { t } = useTranslation();
  const isMobile = useIsMobile();

  const [start, setStart] = useState(initialStart);
  const [due, setDue] = useState(initialDue);
  const [duration, setDuration] = useState<number>(() =>
    parseCalendarDate(initialStart) !== null && parseCalendarDate(initialDue) !== null
      ? durationDays(initialStart, initialDue)
      : 0
  );
  const [progress, setProgress] = useState<number>(() =>
    Math.min(100, Math.max(0, Math.round(Number(initialProgress) || 0)))
  );
  const [cardColor, setCardColor] = useState<BoardCardColor>(() =>
    normalizeBoardCardColor(initialColor)
  );
  const [cascade, setCascade] = useState<boolean>(false);
  const [links, setLinks] = useState<EditableGanttLinkRow[]>(() =>
    initialLinks.map((l, idx) => ({
      id: `link-${idx}-${l.target}`,
      target: l.target,
      type: l.type,
      offset: l.offset,
    }))
  );
  const [saving, setSaving] = useState(false);

  // Reset form when opening a different record
  useEffect(() => {
    if (!isOpen) return;
    setStart(initialStart);
    setDue(initialDue);
    setDuration(
      parseCalendarDate(initialStart) !== null && parseCalendarDate(initialDue) !== null
        ? durationDays(initialStart, initialDue)
        : 0
    );
    setProgress(Math.min(100, Math.max(0, Math.round(Number(initialProgress) || 0))));
    setCardColor(normalizeBoardCardColor(initialColor));
    setCascade(false);
    setLinks(
      initialLinks.map((l, idx) => ({
        id: `link-${idx}-${l.target}`,
        target: l.target,
        type: l.type,
        offset: l.offset,
      }))
    );
  }, [isOpen, record.file.path, initialStart, initialDue, initialProgress, initialColor, initialLinks]);

  // Escape key on desktop
  useEffect(() => {
    if (!isOpen || isMobile) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isMobile, onClose]);

  const resolver = useMemo(() => createDefaultTargetResolver(allGanttTasks), [allGanttTasks]);

  // Compute forbidden predecessor paths (self + all reachable descendants to prevent cycles)
  const forbiddenPaths = useMemo(() => {
    const descendants = getReachableDescendants(record.file.path, allGanttTasks, resolver);
    descendants.add(record.file.path);
    return descendants;
  }, [record.file.path, allGanttTasks, resolver]);

  const basenameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of filteredRecords) {
      const k = r.file.name.toLowerCase();
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    return counts;
  }, [filteredRecords]);

  // Strictly filtered predecessor options: ONLY filteredRecords minus self & descendants
  const predecessorOptions: SearchableSelectOption[] = useMemo(() => {
    return filteredRecords
      .filter((r) => !forbiddenPaths.has(r.file.path))
      .map((r) => {
        const wikiValue = formatWikiLinkTarget(r, basenameCounts);
        return {
          value: wikiValue,
          label: r.file.name,
          sublabel: r.file.folder || undefined,
          searchText: `${r.file.name} ${r.file.path}`,
        };
      });
  }, [filteredRecords, forbiddenPaths, basenameCounts]);

  // Normalize existing link targets to match option values when possible
  const resolveOptionValue = (rawTarget: string): string => {
    const exactOpt = predecessorOptions.find((o) => o.value === rawTarget);
    if (exactOpt) return exactOpt.value;
    const resolvedPath = resolver(rawTarget, record.file.path);
    if (resolvedPath) {
      const rec = filteredRecords.find((r) => r.file.path === resolvedPath);
      if (rec) {
        return formatWikiLinkTarget(rec, basenameCounts);
      }
    }
    return rawTarget;
  };

  const handleStartChange = (nextStart: string) => {
    setStart(nextStart);
    if (parseCalendarDate(nextStart) !== null) {
      const safeDur = Math.max(0, Math.trunc(duration));
      setDue(addDays(nextStart, safeDur));
    }
  };

  const handleDueChange = (nextDue: string) => {
    if (parseCalendarDate(start) !== null && parseCalendarDate(nextDue) !== null) {
      const nextDur = durationDays(start, nextDue);
      if (nextDue < start) {
        setDue(start);
        setDuration(0);
      } else {
        setDue(nextDue);
        setDuration(nextDur);
      }
    } else {
      setDue(nextDue);
    }
  };

  const handleDurationChange = (rawDur: string) => {
    const parsed = Number(rawDur);
    const safeDur = Number.isFinite(parsed) ? Math.max(0, Math.trunc(parsed)) : 0;
    setDuration(safeDur);
    if (parseCalendarDate(start) !== null) {
      setDue(addDays(start, safeDur));
    }
  };

  const handleProgressChange = (rawVal: number) => {
    const clamped = Number.isFinite(rawVal) ? Math.min(100, Math.max(0, Math.round(rawVal))) : 0;
    setProgress(clamped);
  };

  const handleAddLink = () => {
    const defaultTarget = predecessorOptions[0]?.value || '';
    setLinks((prev) => [
      ...prev,
      {
        id: `link-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        target: defaultTarget,
        type: 'FS',
        offset: DEFAULT_GANTT_LINK_OFFSET.FS,
      },
    ]);
  };

  const handleUpdateLink = (id: string, patch: Partial<EditableGanttLinkRow>) => {
    setLinks((prev) =>
      prev.map((row) => {
        if (row.id !== id) return row;
        return { ...row, ...patch };
      })
    );
  };

  const handleRemoveLink = (id: string) => {
    setLinks((prev) => prev.filter((row) => row.id !== id));
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (readOnly || saving) return;
    if (parseCalendarDate(start) === null || parseCalendarDate(due) === null) return;

    setSaving(true);
    try {
      const settings = getGanttStatusSettings();
      const synced = applyProgressChange(
        { status: initialStatus, progress: initialProgress },
        progress,
        settings
      );

      const cleanedLinks: GanttLink[] = links
        .filter((l) => l.target.trim().length > 0)
        .map((l) => ({
          target: l.target.trim(),
          type: l.type === 'SS' ? 'SS' : 'FS',
          offset: Number.isFinite(l.offset) ? Math.trunc(l.offset) : DEFAULT_GANTT_LINK_OFFSET[l.type],
        }));

      await onSave({
        path: record.file.path,
        start,
        due: due < start ? start : due,
        progress: synced.progress,
        status: typeof synced.status === 'string' ? synced.status : undefined,
        cardColor,
        gantt_links: cleanedLinks,
        cascade,
      });
      onClose();
    } finally {
      setSaving(false);
    }
  };

  if (!isOpen) return null;

  const openNoteButton = (
    <button
      type="button"
      className="gantt-modal-open-note-btn"
      onClick={() => {
        onClose();
        onOpenNote(record.file.path);
      }}
      title={t('gantt.openNote', 'Notiz öffnen ↗')}
    >
      <span>{t('gantt.openNote', 'Notiz öffnen')}</span>
      <ExternalLink size={13} />
    </button>
  );

  const formBody = (
    <form id="gantt-task-modal-form" className="gantt-task-modal-form" onSubmit={handleSubmit}>
      {/* Dates & Duration */}
      <div className="gantt-modal-section">
        <div className="gantt-modal-dates-grid">
          <label className="gantt-modal-field">
            <span>{t('gantt.startDate', 'Startdatum')}</span>
            <input
              type="date"
              aria-label={t('gantt.startDate', 'Startdatum')}
              value={start}
              disabled={readOnly}
              onChange={(e) => handleStartChange(e.target.value)}
              required
            />
          </label>
          <label className="gantt-modal-field">
            <span>{t('gantt.dueDate', 'Enddatum / Due')}</span>
            <input
              type="date"
              aria-label={t('gantt.dueDate', 'Enddatum / Due')}
              value={due}
              min={start}
              disabled={readOnly}
              onChange={(e) => handleDueChange(e.target.value)}
              required
            />
          </label>
          <label className="gantt-modal-field">
            <span>{t('gantt.durationDays', 'Dauer (Tage)')}</span>
            <input
              type="number"
              aria-label={t('gantt.durationDays', 'Dauer (Tage)')}
              min={0}
              step={1}
              value={duration}
              disabled={readOnly}
              onChange={(e) => handleDurationChange(e.target.value)}
            />
          </label>
        </div>

        <label className="gantt-modal-checkbox-row">
          <input
            type="checkbox"
            checked={cascade}
            disabled={readOnly}
            onChange={(e) => setCascade(e.target.checked)}
          />
          <span>{t('gantt.cascadeOnSave', 'Nachfolger mitverschieben (Kaskade)')}</span>
        </label>
      </div>

      {/* Progress (0–100%) */}
      <div className="gantt-modal-section">
        <div className="gantt-modal-section-header">
          <span>{t('gantt.progress', 'Fortschritt')}</span>
          <span className="gantt-modal-progress-badge">{progress}%</span>
        </div>
        <div className="gantt-modal-progress-controls">
          <input
            type="range"
            aria-label={t('gantt.progressSlider', 'Fortschritt Regler')}
            min={0}
            max={100}
            step={5}
            value={progress}
            disabled={readOnly}
            onChange={(e) => handleProgressChange(Number(e.target.value))}
          />
          <input
            type="number"
            aria-label={t('gantt.progressNumber', 'Fortschritt Prozent')}
            min={0}
            max={100}
            step={1}
            value={progress}
            disabled={readOnly}
            onChange={(e) => handleProgressChange(Number(e.target.value))}
          />
        </div>
      </div>

      {/* Bar / Card Color (shared `cardColor` with Kanban Board) */}
      <div className="gantt-modal-section">
        <div className="gantt-modal-section-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
            <Palette size={14} />
            <span>{t('board.cardColor', 'Farbe')}</span>
          </span>
        </div>
        <div className="gantt-modal-color-grid" role="radiogroup" aria-label={t('board.cardColor', 'Farbe')}>
          {GANTT_MODAL_COLOR_OPTIONS.map((opt) => {
            const isActive = cardColor === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={isActive}
                disabled={readOnly}
                className={`base-card-color-option gantt-modal-color-option ${isActive ? 'is-active' : ''}`}
                data-gantt-color-option={opt.value}
                onClick={() => setCardColor(opt.value)}
              >
                <span className={`base-card-color-swatch base-card-color-swatch--${opt.value}`} />
                <span className="base-card-color-label">{t(opt.labelKey, opt.fallback)}</span>
                {isActive && <Check size={12} className="base-card-color-check" />}
              </button>
            );
          })}
        </div>
      </div>

      {/* Predecessors (gantt_links) */}
      <div className="gantt-modal-section">
        <div className="gantt-modal-section-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
            <Link2 size={14} />
            <span>{t('gantt.predecessors', 'Vorgänger')}</span>
          </span>
          {!readOnly && (
            <button
              type="button"
              className="gantt-modal-add-link-btn"
              onClick={handleAddLink}
              disabled={predecessorOptions.length === 0}
            >
              <Plus size={13} />
              <span>{t('gantt.addPredecessor', 'Vorgänger hinzufügen')}</span>
            </button>
          )}
        </div>

        {links.length === 0 ? (
          <div className="gantt-modal-empty-links">
            {t('gantt.noPredecessors', 'Keine Vorgänger verknüpft.')}
          </div>
        ) : (
          <div className="gantt-modal-links-list">
            {links.map((row) => (
              <div key={row.id} className="gantt-modal-link-row">
                <div className="gantt-modal-link-target">
                  <SearchableSelect
                    options={predecessorOptions}
                    value={resolveOptionValue(row.target)}
                    onChange={(val) => handleUpdateLink(row.id, { target: val })}
                    placeholder={t('gantt.selectPredecessor', 'Vorgänger wählen…')}
                    emptyText={t('gantt.noMatchingNotes', 'Keine passenden Notizen')}
                    allowCustomValue={false}
                    disabled={readOnly}
                    ariaLabel={t('gantt.selectPredecessor', 'Vorgänger wählen…')}
                  />
                </div>
                <select
                  className="gantt-modal-link-type"
                  aria-label={t('gantt.linkType', 'Verbindungstyp')}
                  value={row.type}
                  disabled={readOnly}
                  onChange={(e) =>
                    handleUpdateLink(row.id, { type: e.target.value as GanttLinkType })
                  }
                >
                  <option value="FS">{t('gantt.linkTypeFS', 'Ende → Start (FS)')}</option>
                  <option value="SS">{t('gantt.linkTypeSS', 'Start → Start (SS)')}</option>
                </select>
                <input
                  type="number"
                  className="gantt-modal-link-offset"
                  aria-label={t('gantt.linkOffset', 'Versatz (Tage)')}
                  step={1}
                  value={row.offset}
                  disabled={readOnly}
                  onChange={(e) => {
                    const n = Number(e.target.value);
                    handleUpdateLink(row.id, { offset: Number.isFinite(n) ? Math.trunc(n) : 0 });
                  }}
                  title={t('gantt.linkOffsetTitle', 'Versatz in Kalendertagen (negativ erlaubt, z. B. -2)')}
                />
                {!readOnly && (
                  <button
                    type="button"
                    className="gantt-modal-link-remove"
                    aria-label={t('gantt.removePredecessor', 'Vorgänger entfernen')}
                    onClick={() => handleRemoveLink(row.id)}
                  >
                    <X size={14} />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </form>
  );

  const footerActions = (
    <div className="gantt-modal-footer">
      <div className="gantt-modal-footer-left">
        {!readOnly && onRemoveFromGantt && (
          <button
            type="button"
            className="base-btn gantt-modal-remove-btn"
            disabled={saving}
            onClick={async () => {
              setSaving(true);
              try {
                await onRemoveFromGantt(record.file.path);
                onClose();
              } finally {
                setSaving(false);
              }
            }}
            title={t('gantt.removeFromGanttTooltip', 'Start- und Enddatum entfernen (Notiz bleibt erhalten)')}
          >
            <Trash2 size={14} />
            <span>{t('gantt.removeFromGantt', 'Aus Gantt entfernen')}</span>
          </button>
        )}
      </div>
      <div className="gantt-modal-footer-right">
        <button type="button" className="base-btn secondary-btn" onClick={onClose}>
          {t('common.cancel', 'Abbrechen')}
        </button>
        {!readOnly && (
          <button
            type="submit"
            form="gantt-task-modal-form"
            className="base-btn primary-btn"
            disabled={saving || parseCalendarDate(start) === null || parseCalendarDate(due) === null}
          >
            {t('common.save', 'Speichern')}
          </button>
        )}
      </div>
    </div>
  );

  if (isMobile) {
    return (
      <BottomSheet
        isOpen={isOpen}
        onClose={onClose}
        title={record.file.name}
        headerActions={openNoteButton}
        footer={footerActions}
      >
        {formBody}
      </BottomSheet>
    );
  }

  return (
    <div className="modal-backdrop gantt-modal-backdrop" onClick={onClose}>
      <div
        className="modal-box gantt-task-modal"
        role="dialog"
        aria-modal="true"
        aria-label={record.file.name}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="gantt-task-modal-header">
          <div className="gantt-task-modal-title-group">
            <Calendar size={16} />
            <h3>{record.file.name}</h3>
          </div>
          <div className="gantt-task-modal-header-actions">
            {openNoteButton}
            <button
              type="button"
              className="gantt-modal-close-btn"
              onClick={onClose}
              aria-label={t('common.close', 'Schließen')}
            >
              <X size={16} />
            </button>
          </div>
        </div>
        <div className="gantt-task-modal-body">{formBody}</div>
        {footerActions}
      </div>
    </div>
  );
};
