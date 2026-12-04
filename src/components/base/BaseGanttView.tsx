import React, { useState, useMemo, useRef, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import {
  Calendar,
  ChevronDown,
  ChevronUp,
  GripVertical,
  Link2,
  PanelLeft,
  Plus,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import type { FrontmatterProperty, GanttLink, GanttLinkType, GanttZoomLevel } from '../../../shared/types';
import { normalizeGanttLinks } from '../../../shared/markdownUtils';
import type { BaseQueryResult, BaseRecord } from '../../base/baseEngine';
import { getPropertyValue } from '../../base/baseEngine';
import {
  normalizeBoardCardColor,
  type BaseViewConfig,
  type BoardCardColor,
} from '../../base/baseConfig';
import {
  addDays,
  computeCascadeShift,
  createDefaultTargetResolver,
  DEFAULT_GANTT_LINK_OFFSET,
  diffDays,
  formatCalendarDate,
  getReachableDescendants,
  parseCalendarDate,
  recalculateOffsetsAfterSingleMove,
  type GanttTaskInput,
} from '../../base/ganttEngine';
import { isDoneStatus } from '../../base/ganttStatusSync';
import { useTranslation } from '../../i18n';
import { api } from '../../api';
import { useIsMobile } from '../BottomSheet';
import { GanttTaskModal, type GanttTaskModalSavePayload } from './GanttTaskModal';

export interface BaseGanttViewProps {
  queryResult: BaseQueryResult;
  view: BaseViewConfig;
  onSelectNote: (path: string) => void;
  onCellChange?: (notePath: string, key: string, value: any) => Promise<void>;
  onUpdateConfig?: (updatedView: BaseViewConfig) => void;
  readOnly?: boolean;
}

interface GanttNoteOverride {
  start?: string | null;
  due?: string | null;
  gantt_links?: GanttLink[] | null;
  progress?: number | null;
  status?: string | null;
  cardColor?: string | null;
}

interface UndoEntry {
  snapshots: Array<{
    path: string;
    start?: string | null;
    due?: string | null;
    gantt_links?: GanttLink[] | null;
    progress?: number | null;
    status?: string | null;
    cardColor?: string | null;
  }>;
}

interface ScheduledGanttItem {
  record: BaseRecord;
  path: string;
  name: string;
  start: string;
  due: string;
  startInt: number;
  dueInt: number;
  duration: number;
  progress: number;
  status: string;
  links: GanttLink[];
  isDone: boolean;
  cardColor: BoardCardColor;
  colorClass: string;
}

interface LinkPopoverState {
  successorPath: string;
  linkIndex: number;
  link: GanttLink;
  x: number;
  y: number;
}

const ROW_HEIGHT = 42;
const MAX_UNDO_STEPS = 20;

const ZOOM_DAY_WIDTH: Record<GanttZoomLevel, number> = {
  day: 36,
  week: 18,
  month: 7,
};

function getTodayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getDayOfWeekUtc(dayInt: number): number {
  return new Date(dayInt * 86_400_000).getUTCDay(); // 0 = Sun, 6 = Sat
}

function getMonthLabel(dayInt: number, lang: string): string {
  const d = new Date(dayInt * 86_400_000);
  try {
    return d.toLocaleDateString(lang === 'de' ? 'de-DE' : 'en-US', {
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    });
  } catch {
    return formatCalendarDate(dayInt).slice(0, 7);
  }
}

function formatShortDay(dayInt: number): string {
  const d = new Date(dayInt * 86_400_000);
  return String(d.getUTCDate());
}

function resolveColorClass(rawColor: unknown): string {
  if (typeof rawColor !== 'string') return '';
  const lower = rawColor.trim().toLowerCase();
  if (['red', 'green', 'yellow', 'blue', 'orange'].includes(lower)) {
    return `gantt-bar-color-${lower}`;
  }
  return '';
}

export const BaseGanttView: React.FC<BaseGanttViewProps> = ({
  queryResult,
  view,
  onSelectNote,
  onCellChange,
  onUpdateConfig,
  readOnly = false,
}) => {
  const { t, language } = useTranslation();
  const isMobile = useIsMobile();

  const [zoom, setZoom] = useState<GanttZoomLevel>(view.gantt?.zoom || 'day');
  const [rowOrder, setRowOrder] = useState<string[]>(() => view.gantt?.rowOrder || []);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState<boolean>(false);
  const [draggingRowPath, setDraggingRowPath] = useState<string | null>(null);
  const [dragOverRowPath, setDragOverRowPath] = useState<string | null>(null);
  const [cascadeEnabled, setCascadeEnabled] = useState<boolean>(false);
  const [overrides, setOverrides] = useState<Record<string, GanttNoteOverride>>({});
  const [undoStack, setUndoStack] = useState<UndoEntry[]>([]);
  const [selectedTaskPath, setSelectedTaskPath] = useState<string | null>(null);
  const [modalRecordPath, setModalRecordPath] = useState<string | null>(null);
  const [linkPopover, setLinkPopover] = useState<LinkPopoverState | null>(null);
  const [insertMenu, setInsertMenu] = useState<{
    x: number;
    y: number;
    targetDate: string;
  } | null>(null);
  const insertMenuRef = useRef<HTMLDivElement>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  // Drag / resize state
  const [dragPreview, setDragPreview] = useState<Map<string, { start: string; due: string }> | null>(null);
  const [draggingBarPath, setDraggingBarPath] = useState<string | null>(null);

  // Link creation drag state
  const [linkDrag, setLinkDrag] = useState<{
    sourcePath: string;
    sourceAnchor: 'start' | 'end';
    startX: number;
    startY: number;
    currentX: number;
    currentY: number;
    blockedTargetPath?: string | null;
  } | null>(null);

  const timelineScrollRef = useRef<HTMLDivElement>(null);
  const timelineCanvasRef = useRef<HTMLDivElement>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    if (view.gantt?.zoom && view.gantt.zoom !== zoom) {
      setZoom(view.gantt.zoom);
    }
  }, [view.gantt?.zoom]);

  useEffect(() => {
    if (Array.isArray(view.gantt?.rowOrder)) {
      setRowOrder(view.gantt.rowOrder);
    }
  }, [view.gantt?.rowOrder]);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      setToastMsg(null);
      toastTimerRef.current = null;
    }, 2800);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  // Close insertable elements menu on outside click or Escape
  useEffect(() => {
    if (!insertMenu) return;
    const handleMouseDown = (e: MouseEvent) => {
      if (insertMenuRef.current && !insertMenuRef.current.contains(e.target as Node)) {
        setInsertMenu(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setInsertMenu(null);
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [insertMenu]);

  const allRecords = useMemo(() => queryResult?.records || [], [queryResult?.records]);

  // Effective field helper (record properties + optimistic overrides)
  const getEffectiveFields = useCallback(
    (rec: BaseRecord) => {
      const ov = overrides[rec.file.path];
      const rawStart =
        ov && 'start' in ov ? ov.start : getPropertyValue(rec, 'start');
      const rawDue =
        ov && 'due' in ov ? ov.due : getPropertyValue(rec, 'due');
      const rawProgress =
        ov && 'progress' in ov ? ov.progress : getPropertyValue(rec, 'progress');
      const rawStatus =
        ov && 'status' in ov ? ov.status : getPropertyValue(rec, 'status');
      const rawLinks =
        ov && 'gantt_links' in ov ? ov.gantt_links : getPropertyValue(rec, 'gantt_links');
      const rawCardColor =
        ov && 'cardColor' in ov
          ? ov.cardColor
          : (getPropertyValue(rec, 'cardColor') ?? getPropertyValue(rec, 'color'));

      const startStr = typeof rawStart === 'string' && parseCalendarDate(rawStart) !== null ? rawStart.trim() : null;
      const dueStr = typeof rawDue === 'string' && parseCalendarDate(rawDue) !== null ? rawDue.trim() : null;
      const progressNum = Number.isFinite(Number(rawProgress))
        ? Math.min(100, Math.max(0, Math.round(Number(rawProgress))))
        : 0;
      const statusStr = rawStatus !== undefined && rawStatus !== null ? String(rawStatus) : '';
      const links = normalizeGanttLinks(rawLinks);
      const cardColor = normalizeBoardCardColor(rawCardColor);

      return {
        start: startStr,
        due: dueStr,
        progress: progressNum,
        status: statusStr,
        links,
        cardColor,
        colorClass: resolveColorClass(cardColor),
      };
    },
    [overrides]
  );

  // Split into scheduled & unscheduled
  const { scheduledItems, unscheduledRecords, allGanttTasks } = useMemo(() => {
    const scheduled: ScheduledGanttItem[] = [];
    const unscheduled: BaseRecord[] = [];
    const tasks: GanttTaskInput[] = [];

    for (const rec of allRecords) {
      const fields = getEffectiveFields(rec);
      const effStart = fields.start ?? fields.due;
      const effDue = fields.due ?? fields.start;

      if (effStart && effDue) {
        const preview = dragPreview?.get(rec.file.path);
        const displayStart = preview ? preview.start : effStart;
        const displayDue = preview ? preview.due : effDue < effStart ? effStart : effDue;
        const sInt = parseCalendarDate(displayStart)!;
        const dInt = Math.max(sInt, parseCalendarDate(displayDue)!);

        scheduled.push({
          record: rec,
          path: rec.file.path,
          name: rec.file.name,
          start: displayStart,
          due: formatCalendarDate(dInt),
          startInt: sInt,
          dueInt: dInt,
          duration: dInt - sInt,
          progress: fields.progress,
          status: fields.status,
          links: fields.links,
          isDone: fields.progress >= 100 || isDoneStatus(fields.status),
          cardColor: fields.cardColor,
          colorClass: fields.colorClass,
        });

        tasks.push({
          path: rec.file.path,
          start: effStart,
          due: effDue < effStart ? effStart : effDue,
          gantt_links: fields.links,
        });
      } else {
        unscheduled.push(rec);
        tasks.push({
          path: rec.file.path,
          start: null,
          due: null,
          gantt_links: fields.links,
        });
      }
    }

    // Sort scheduled items by persisted rowOrder (unlisted items stay at the end in query order)
    if (rowOrder.length > 0) {
      const orderIndex = new Map<string, number>();
      rowOrder.forEach((p, idx) => orderIndex.set(p, idx));
      scheduled.sort((a, b) => {
        const ia = orderIndex.has(a.path) ? orderIndex.get(a.path)! : Number.MAX_SAFE_INTEGER;
        const ib = orderIndex.has(b.path) ? orderIndex.get(b.path)! : Number.MAX_SAFE_INTEGER;
        return ia - ib;
      });
    }

    return {
      scheduledItems: scheduled,
      unscheduledRecords: unscheduled,
      allGanttTasks: tasks,
    };
  }, [allRecords, getEffectiveFields, dragPreview, rowOrder]);

  const resolver = useMemo(() => createDefaultTargetResolver(allGanttTasks), [allGanttTasks]);

  const todayIso = useMemo(() => getTodayIso(), []);
  const todayInt = useMemo(() => parseCalendarDate(todayIso)!, [todayIso]);

  // Compute timeline range
  const { rangeStartInt, totalDays } = useMemo(() => {
    let minDay = todayInt - 14;
    let maxDay = todayInt + 45;
    for (const item of scheduledItems) {
      if (item.startInt - 10 < minDay) minDay = item.startInt - 10;
      if (item.dueInt + 20 > maxDay) maxDay = item.dueInt + 20;
    }
    return {
      rangeStartInt: minDay,
      totalDays: Math.max(60, maxDay - minDay + 1),
    };
  }, [scheduledItems, todayInt]);

  const dayWidth = ZOOM_DAY_WIDTH[zoom];
  const timelineWidth = totalDays * dayWidth;

  // Header month spans & day cells
  const { monthGroups, days } = useMemo(() => {
    const dayArr: { dayInt: number; isWeekend: boolean; isToday: boolean; label: string }[] = [];
    const months: { key: string; label: string; startIdx: number; count: number }[] = [];

    for (let i = 0; i < totalDays; i++) {
      const dInt = rangeStartInt + i;
      const dow = getDayOfWeekUtc(dInt);
      const isWeekend = dow === 0 || dow === 6;
      const isToday = dInt === todayInt;
      dayArr.push({
        dayInt: dInt,
        isWeekend,
        isToday,
        label: formatShortDay(dInt),
      });

      const iso = formatCalendarDate(dInt);
      const ym = iso.slice(0, 7);
      const last = months[months.length - 1];
      if (!last || last.key !== ym) {
        months.push({
          key: ym,
          label: getMonthLabel(dInt, language),
          startIdx: i,
          count: 1,
        });
      } else {
        last.count += 1;
      }
    }

    return { monthGroups: months, days: dayArr };
  }, [rangeStartInt, totalDays, todayInt, language]);

  const scrollToToday = useCallback(() => {
    const el = timelineScrollRef.current;
    if (!el) return;
    const todayX = (todayInt - rangeStartInt) * dayWidth;
    const targetLeft = Math.max(0, todayX - el.clientWidth / 3);
    el.scrollTo({ left: targetLeft, behavior: 'smooth' });
  }, [todayInt, rangeStartInt, dayWidth]);

  // Initial scroll to today on mount
  const hasInitialScrolledRef = useRef(false);
  useEffect(() => {
    if (!hasInitialScrolledRef.current && timelineScrollRef.current) {
      hasInitialScrolledRef.current = true;
      const todayX = (todayInt - rangeStartInt) * dayWidth;
      timelineScrollRef.current.scrollLeft = Math.max(0, todayX - 120);
    }
  }, [todayInt, rangeStartInt, dayWidth]);

  const handleZoomChange = (nextZoom: GanttZoomLevel) => {
    setZoom(nextZoom);
    if (onUpdateConfig) {
      onUpdateConfig({
        ...view,
        gantt: {
          ...(view.gantt || {}),
          zoom: nextZoom,
        },
      });
    }
  };

  // Sequential atomic frontmatter saver
  const persistPatches = useCallback(
    async (
      patches: Array<{
        path: string;
        start?: string | null;
        due?: string | null;
        gantt_links?: GanttLink[] | null;
        progress?: number | null;
        status?: string | null;
        cardColor?: string | null;
      }>,
      options?: { gitCommitReason?: string }
    ) => {
      if (patches.length === 0 || readOnly) return;

      // 1. Optimistic local overrides
      setOverrides((prev) => {
        const next = { ...prev };
        for (const p of patches) {
          next[p.path] = {
            ...(next[p.path] || {}),
            ...(p.start !== undefined ? { start: p.start } : {}),
            ...(p.due !== undefined ? { due: p.due } : {}),
            ...(p.gantt_links !== undefined ? { gantt_links: p.gantt_links } : {}),
            ...(p.progress !== undefined ? { progress: p.progress } : {}),
            ...(p.status !== undefined ? { status: p.status } : {}),
            ...(p.cardColor !== undefined ? { cardColor: p.cardColor } : {}),
          };
        }
        return next;
      });

      // 2. Enqueue sequential vault writes
      const runSave = async () => {
        for (const patch of patches) {
          const rec = allRecords.find((r) => r.file.path === patch.path);
          let notePathToSave = patch.path;
          let noteBodyToSave = '';
          let existingProps: FrontmatterProperty[] = [];

          try {
            const note = await api.getNote(patch.path);
            if (note && typeof note === 'object') {
              notePathToSave = note.path || patch.path;
              noteBodyToSave = note.body ?? '';
              existingProps = Array.isArray(note.properties) ? [...note.properties] : [];
            }
          } catch {
            if (rec && rec.properties) {
              existingProps = Object.entries(rec.properties).map(([k, v]) => ({
                key: k,
                value: v,
                type:
                  k.toLowerCase() === 'gantt_links'
                    ? 'object'
                    : typeof v === 'number'
                      ? 'number'
                      : typeof v === 'boolean'
                        ? 'checkbox'
                        : Array.isArray(v)
                          ? 'list'
                          : 'text',
              }));
            }
          }

          const applyField = (key: string, val: unknown, propType: FrontmatterProperty['type']) => {
            const idx = existingProps.findIndex((p) => p.key.toLowerCase() === key.toLowerCase());
            if (val === null || val === '') {
              if (idx >= 0) existingProps.splice(idx, 1);
            } else if (idx >= 0) {
              existingProps[idx] = { ...existingProps[idx], value: val, type: propType };
            } else {
              existingProps.push({ key, value: val, type: propType });
            }
          };

          if (patch.start !== undefined) applyField('start', patch.start, 'date');
          if (patch.due !== undefined) applyField('due', patch.due, 'date');
          if (patch.gantt_links !== undefined) {
            if (patch.gantt_links === null || patch.gantt_links.length === 0) {
              applyField('gantt_links', null, 'object');
            } else {
              applyField('gantt_links', patch.gantt_links, 'object');
            }
          }
          if (patch.progress !== undefined) applyField('progress', patch.progress, 'number');
          if (patch.status !== undefined) applyField('status', patch.status, 'text');
          if (patch.cardColor !== undefined) applyField('cardColor', patch.cardColor, 'text');

          try {
            await api.saveNote({
              path: notePathToSave,
              body: noteBodyToSave,
              properties: existingProps,
              forceOverwrite: true,
            });
          } catch (err) {
            // Fallback for test environments where only onCellChange is provided
            if (!onCellChange) {
              console.error('Failed to save gantt frontmatter update:', err);
            }
          }

          if (onCellChange) {
            if (patch.start !== undefined) await onCellChange(patch.path, 'start', patch.start).catch(() => {});
            if (patch.due !== undefined) await onCellChange(patch.path, 'due', patch.due).catch(() => {});
            if (patch.gantt_links !== undefined)
              await onCellChange(patch.path, 'gantt_links', patch.gantt_links).catch(() => {});
            if (patch.progress !== undefined)
              await onCellChange(patch.path, 'progress', patch.progress).catch(() => {});
            if (patch.status !== undefined) await onCellChange(patch.path, 'status', patch.status).catch(() => {});
            if (patch.cardColor !== undefined)
              await onCellChange(patch.path, 'cardColor', patch.cardColor ?? '').catch(() => {});
          }
        }

        // Bundled Git commit for multi-file cascade shifts
        if (options?.gitCommitReason && patches.length > 1) {
          try {
            await api.commitGit({ reason: options.gitCommitReason });
          } catch {
            // Ignore when Git is disabled or offline
          }
        }
      };

      saveQueueRef.current = saveQueueRef.current.then(runSave, runSave);
      await saveQueueRef.current;
    },
    [allRecords, onCellChange, readOnly]
  );

  // Capture undo snapshot for a set of paths
  const pushUndoSnapshot = useCallback(
    (paths: string[]) => {
      const uniquePaths = Array.from(new Set(paths));
      const snapshots = uniquePaths.map((p) => {
        const rec = allRecords.find((r) => r.file.path === p);
        if (!rec) {
          return { path: p, start: null, due: null, gantt_links: null, progress: null, status: null };
        }
        const f = getEffectiveFields(rec);
        return {
          path: p,
          start: f.start,
          due: f.due,
          gantt_links: f.links.map((l) => ({ ...l })),
          progress: f.progress,
          status: f.status || null,
          cardColor: f.cardColor === 'default' ? null : f.cardColor,
        };
      });
      setUndoStack((prev) => [...prev.slice(-(MAX_UNDO_STEPS - 1)), { snapshots }]);
    },
    [allRecords, getEffectiveFields]
  );

  const handleUndo = useCallback(async () => {
    if (readOnly || undoStack.length === 0) return;
    const lastEntry = undoStack[undoStack.length - 1];
    setUndoStack((prev) => prev.slice(0, -1));
    await persistPatches(lastEntry.snapshots, {
      gitCommitReason: lastEntry.snapshots.length > 1 ? 'auto: gantt undo' : undefined,
    });
  }, [readOnly, undoStack, persistPatches]);

  // Global Ctrl+Z shortcut for Undo (when no input is focused)
  useEffect(() => {
    if (readOnly) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        const activeEl = document.activeElement as HTMLElement | null;
        const tag = activeEl?.tagName?.toLowerCase();
        if (
          tag === 'input' ||
          tag === 'textarea' ||
          tag === 'select' ||
          activeEl?.isContentEditable
        ) {
          return;
        }
        if (undoStack.length > 0) {
          e.preventDefault();
          void handleUndo();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [readOnly, undoStack.length, handleUndo]);

  // Persist vertical row order in view.gantt.rowOrder
  const commitRowOrder = useCallback(
    (nextOrder: string[]) => {
      setRowOrder(nextOrder);
      if (onUpdateConfig) {
        onUpdateConfig({
          ...view,
          gantt: {
            ...(view.gantt || {}),
            rowOrder: nextOrder,
          },
        });
      }
    },
    [onUpdateConfig, view]
  );

  const handleMoveRow = useCallback(
    (sourcePath: string, targetPath: string) => {
      if (readOnly || sourcePath === targetPath) return;
      const currentOrder = scheduledItems.map((i) => i.path);
      const fromIdx = currentOrder.indexOf(sourcePath);
      const toIdx = currentOrder.indexOf(targetPath);
      if (fromIdx < 0 || toIdx < 0) return;
      const next = [...currentOrder];
      const [movedItem] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, movedItem);
      commitRowOrder(next);
    },
    [readOnly, scheduledItems, commitRowOrder]
  );

  const handleStepRowOrder = useCallback(
    (notePath: string, delta: -1 | 1) => {
      if (readOnly) return;
      const currentOrder = scheduledItems.map((i) => i.path);
      const idx = currentOrder.indexOf(notePath);
      const nextIdx = idx + delta;
      if (idx < 0 || nextIdx < 0 || nextIdx >= currentOrder.length) return;
      const next = [...currentOrder];
      const [movedItem] = next.splice(idx, 1);
      next.splice(nextIdx, 0, movedItem);
      commitRowOrder(next);
    },
    [readOnly, scheduledItems, commitRowOrder]
  );

  // Remove a task from the Gantt chart (clears start & due; note itself is preserved and moves to unscheduled)
  const handleRemoveFromGantt = useCallback(
    async (notePath: string) => {
      if (readOnly) return;
      pushUndoSnapshot([notePath]);
      if (selectedTaskPath === notePath) {
        setSelectedTaskPath(null);
      }
      await persistPatches([{ path: notePath, start: null, due: null }]);
    },
    [readOnly, pushUndoSnapshot, selectedTaskPath, persistPatches]
  );

  // Schedule an unscheduled note (start = targetDate or today, due = start + 1 day) and open modal
  const handleScheduleUnscheduled = async (rec: BaseRecord, startDate?: string) => {
    if (readOnly) return;
    const nextStart = startDate && parseCalendarDate(startDate) !== null ? startDate : todayIso;
    const nextDue = addDays(nextStart, 1);
    pushUndoSnapshot([rec.file.path]);
    await persistPatches([{ path: rec.file.path, start: nextStart, due: nextDue }]);
    setModalRecordPath(rec.file.path);
  };

  const handleOpenInsertMenuAt = (x: number, y: number, targetDate?: string) => {
    if (readOnly) return;
    setLinkPopover(null);
    setInsertMenu({
      x,
      y,
      targetDate: targetDate && parseCalendarDate(targetDate) !== null ? targetDate : todayIso,
    });
  };

  const handleEmptyAreaContextMenu = (e: React.MouseEvent, fromTimeline = false) => {
    if (readOnly) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('.gantt-bar, .gantt-edge-group, .gantt-link-popover')) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();

    let clickedDate = todayIso;
    if (fromTimeline && timelineCanvasRef.current) {
      const rect = timelineCanvasRef.current.getBoundingClientRect();
      const relX = e.clientX - rect.left;
      if (relX >= 0) {
        const dayOffset = Math.floor(relX / dayWidth);
        clickedDate = formatCalendarDate(rangeStartInt + dayOffset);
      }
    }
    handleOpenInsertMenuAt(e.clientX, e.clientY, clickedDate);
  };

  // Handle Bar Drag or Edge Resize (with clean Touch Active-Lock to prevent accidental scrolling)
  const startBarInteraction = (
    e: React.PointerEvent,
    item: ScheduledGanttItem,
    mode: 'move' | 'resize-left' | 'resize-right'
  ) => {
    if (readOnly || (e.pointerType === 'mouse' && e.button !== 0)) return;
    e.stopPropagation();

    const isTouch = e.pointerType === 'touch';
    const wasAlreadySelected = selectedTaskPath === item.path;

    // On touch: first tap on an inactive bar activates it without hijacking scroll.
    // Once active (is-selected), CSS `touch-action: none` + pointer capture locks drag exclusively to the bar!
    if (isTouch && mode === 'move' && !wasAlreadySelected) {
      const tapStartX = e.clientX;
      const tapStartY = e.clientY;
      const handleInitialTouchUp = (upEv: PointerEvent) => {
        window.removeEventListener('pointerup', handleInitialTouchUp);
        window.removeEventListener('pointercancel', handleInitialTouchCancel);
        if (Math.hypot(upEv.clientX - tapStartX, upEv.clientY - tapStartY) < 10) {
          setSelectedTaskPath(item.path);
        }
      };
      const handleInitialTouchCancel = () => {
        window.removeEventListener('pointerup', handleInitialTouchUp);
        window.removeEventListener('pointercancel', handleInitialTouchCancel);
      };
      window.addEventListener('pointerup', handleInitialTouchUp);
      window.addEventListener('pointercancel', handleInitialTouchCancel);
      return;
    }

    if (isTouch) {
      e.preventDefault();
    }

    const captureTarget = e.currentTarget as HTMLElement;
    const pointerId = e.pointerId;
    try {
      captureTarget.setPointerCapture(pointerId);
    } catch {
      // Ignore in jsdom / unsupported environments
    }

    const startClientX = e.clientX;
    const origStart = item.start;
    const origDue = item.due;
    let moved = false;
    let latestStart = origStart;
    let latestDue = origDue;
    let latestCascadeActive = cascadeEnabled || e.ctrlKey || e.metaKey;

    setSelectedTaskPath(item.path);

    const handlePointerMove = (moveEvent: PointerEvent) => {
      if (isTouch) {
        moveEvent.preventDefault();
      }
      const dx = moveEvent.clientX - startClientX;
      if (!moved && Math.abs(dx) < (isTouch ? 6 : 5)) return;
      moved = true;
      setDraggingBarPath(item.path);

      const deltaDays = Math.round(dx / dayWidth);
      latestCascadeActive = cascadeEnabled || moveEvent.ctrlKey || moveEvent.metaKey;

      if (mode === 'move') {
        latestStart = addDays(origStart, deltaDays);
        latestDue = addDays(origDue, deltaDays);
      } else if (mode === 'resize-left') {
        const candidateStart = addDays(origStart, deltaDays);
        latestStart = candidateStart > origDue ? origDue : candidateStart;
        latestDue = origDue;
      } else {
        const candidateDue = addDays(origDue, deltaDays);
        latestStart = origStart;
        latestDue = candidateDue < origStart ? origStart : candidateDue;
      }

      const previewMap = new Map<string, { start: string; due: string }>();
      previewMap.set(item.path, { start: latestStart, due: latestDue });

      if (latestCascadeActive) {
        const cascadeRes = computeCascadeShift(item.path, latestStart, latestDue, allGanttTasks, resolver);
        for (const u of cascadeRes.updates) {
          previewMap.set(u.path, { start: u.start, due: u.due });
        }
      }

      setDragPreview(previewMap);
    };

    const cleanupListeners = () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
      try {
        captureTarget.releasePointerCapture(pointerId);
      } catch {
        // Ignore
      }
      setDraggingBarPath(null);
      setDragPreview(null);
    };

    const handlePointerCancel = () => {
      cleanupListeners();
    };

    const handlePointerUp = async () => {
      cleanupListeners();

      if (!moved) {
        // Click (desktop) or second tap on active bar (touch) -> open unified detail modal/BottomSheet
        if (mode === 'move') {
          setModalRecordPath(item.path);
        }
        return;
      }

      if (latestStart === origStart && latestDue === origDue) return;

      if (latestCascadeActive) {
        const cascadeRes = computeCascadeShift(item.path, latestStart, latestDue, allGanttTasks, resolver);
        if (cascadeRes.hasCycle) {
          showToast(t('gantt.cycleWarning', 'Zyklus erkannt – Kaskade wurde sicher abgebrochen.'));
        }
        if (cascadeRes.updates.length > 0) {
          pushUndoSnapshot(cascadeRes.updates.map((u) => u.path));
          await persistPatches(cascadeRes.updates, {
            gitCommitReason: cascadeRes.updates.length > 1 ? 'auto: gantt cascade shift' : undefined,
          });
        }
      } else {
        const singleUpdates = recalculateOffsetsAfterSingleMove(
          item.path,
          latestStart,
          latestDue,
          allGanttTasks,
          resolver
        );
        if (singleUpdates.length > 0) {
          pushUndoSnapshot(singleUpdates.map((u) => u.path));
          await persistPatches(singleUpdates);
        }
      }
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
  };

  // Helper to get bar geometry in timeline canvas coordinates
  const getBarCoords = useCallback(
    (item: ScheduledGanttItem, rowIndex: number) => {
      const left = (item.startInt - rangeStartInt) * dayWidth;
      const width = item.duration === 0 ? Math.max(18, dayWidth) : Math.max(dayWidth, item.duration * dayWidth);
      const top = rowIndex * ROW_HEIGHT + 7;
      const height = ROW_HEIGHT - 14;
      const centerY = rowIndex * ROW_HEIGHT + ROW_HEIGHT / 2;
      return { left, right: left + width, width, top, height, centerY };
    },
    [rangeStartInt, dayWidth]
  );

  // Start dragging a dependency link from an anchor handle (locked via pointer capture for smooth Touch)
  const startLinkDrag = (
    e: React.PointerEvent,
    sourceItem: ScheduledGanttItem,
    sourceRowIndex: number,
    sourceAnchor: 'start' | 'end'
  ) => {
    if (readOnly || (e.pointerType === 'mouse' && e.button !== 0)) return;
    e.stopPropagation();
    e.preventDefault();

    const captureTarget = e.currentTarget as HTMLElement;
    const pointerId = e.pointerId;
    try {
      captureTarget.setPointerCapture(pointerId);
    } catch {
      // Ignore
    }

    const canvasRect = timelineCanvasRef.current?.getBoundingClientRect();
    if (!canvasRect) return;

    const coords = getBarCoords(sourceItem, sourceRowIndex);
    const startX = sourceAnchor === 'end' ? coords.right : coords.left;
    const startY = coords.centerY;

    setLinkDrag({
      sourcePath: sourceItem.path,
      sourceAnchor,
      startX,
      startY,
      currentX: startX,
      currentY: startY,
      blockedTargetPath: null,
    });

    const handlePointerMove = (moveEvent: PointerEvent) => {
      moveEvent.preventDefault();
      const rect = timelineCanvasRef.current?.getBoundingClientRect();
      if (!rect) return;
      const cx = moveEvent.clientX - rect.left;
      const cy = moveEvent.clientY - rect.top;

      // Check hovered target bar for cycle detection feedback
      const hoveredEl = document.elementFromPoint(moveEvent.clientX, moveEvent.clientY) as HTMLElement | null;
      const targetBarEl = hoveredEl?.closest('[data-gantt-path]') as HTMLElement | null;
      const targetPath = targetBarEl?.getAttribute('data-gantt-path') || null;
      let blocked: string | null = null;
      if (targetPath) {
        if (targetPath === sourceItem.path) {
          blocked = targetPath;
        } else {
          // Adding sourceItem -> targetPath would create a cycle if sourceItem is reachable from targetPath
          const targetDescendants = getReachableDescendants(targetPath, allGanttTasks, resolver);
          if (targetDescendants.has(sourceItem.path)) {
            blocked = targetPath;
          }
        }
      }

      setLinkDrag((prev) =>
        prev
          ? { ...prev, currentX: cx, currentY: cy, blockedTargetPath: blocked }
          : null
      );
    };

    const cleanupLinkListeners = () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
      try {
        captureTarget.releasePointerCapture(pointerId);
      } catch {
        // Ignore
      }
      setLinkDrag(null);
    };

    const handlePointerCancel = () => {
      cleanupLinkListeners();
    };

    const handlePointerUp = async (upEvent: PointerEvent) => {
      cleanupLinkListeners();

      const dropEl = document.elementFromPoint(upEvent.clientX, upEvent.clientY) as HTMLElement | null;
      const targetBarEl = dropEl?.closest('[data-gantt-path]') as HTMLElement | null;
      const targetPath = targetBarEl?.getAttribute('data-gantt-path') || null;
      if (!targetPath) return;

      if (targetPath === sourceItem.path) {
        showToast(t('gantt.cycleBlocked', 'Verbindung nicht möglich: würde einen Zyklus erzeugen.'));
        return;
      }

      const targetDescendants = getReachableDescendants(targetPath, allGanttTasks, resolver);
      if (targetDescendants.has(sourceItem.path)) {
        showToast(t('gantt.cycleBlocked', 'Verbindung nicht möglich: würde einen Zyklus erzeugen.'));
        return;
      }

      const targetItem = scheduledItems.find((i) => i.path === targetPath);
      if (!targetItem) return;

      const linkType: GanttLinkType = sourceAnchor === 'start' ? 'SS' : 'FS';
      const defaultOffset = DEFAULT_GANTT_LINK_OFFSET[linkType];
      const wikiTarget = `[[${sourceItem.name}]]`;

      const existingLinks = [...targetItem.links];
      const alreadyExists = existingLinks.some(
        (l) => resolver(l.target, targetPath) === sourceItem.path && l.type === linkType
      );
      if (alreadyExists) {
        showToast(t('gantt.linkAlreadyExists', 'Diese Verbindung existiert bereits.'));
        return;
      }

      const newLink: GanttLink = { target: wikiTarget, type: linkType, offset: defaultOffset };
      const nextLinks = [...existingLinks, newLink];

      // Build updated task list with the new link and compute cascade for target
      const updatedTasks: GanttTaskInput[] = allGanttTasks.map((tk) =>
        tk.path === targetPath ? { ...tk, gantt_links: nextLinks } : tk
      );
      const cascadeRes = computeCascadeShift(
        sourceItem.path,
        sourceItem.start,
        sourceItem.due,
        updatedTasks,
        resolver
      );

      const affectedPaths = [targetPath, ...cascadeRes.updates.map((u) => u.path)];
      pushUndoSnapshot(affectedPaths);

      const patchMap = new Map<string, { path: string; start?: string; due?: string; gantt_links?: GanttLink[] }>();
      for (const u of cascadeRes.updates) {
        if (u.path !== sourceItem.path) {
          patchMap.set(u.path, { path: u.path, start: u.start, due: u.due });
        }
      }
      const existingTargetPatch = patchMap.get(targetPath) || { path: targetPath };
      patchMap.set(targetPath, { ...existingTargetPatch, gantt_links: nextLinks });

      const patches = Array.from(patchMap.values());
      await persistPatches(patches, {
        gitCommitReason: patches.length > 1 ? 'auto: gantt link cascade' : undefined,
      });

      // Open inline link popover right near the drop coordinates so user can adjust type/offset
      const rect = timelineCanvasRef.current?.getBoundingClientRect();
      if (rect) {
        setLinkPopover({
          successorPath: targetPath,
          linkIndex: nextLinks.length - 1,
          link: newLink,
          x: Math.max(12, upEvent.clientX - rect.left),
          y: Math.max(12, upEvent.clientY - rect.top),
        });
      }
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
  };

  // Save handler for GanttTaskModal (includes unified `cardColor`)
  const handleModalSave = async (payload: GanttTaskModalSavePayload) => {
    const nextCardColor = payload.cardColor === 'default' ? null : payload.cardColor;
    const existingTasksWithLinks: GanttTaskInput[] = allGanttTasks.map((tk) =>
      tk.path === payload.path ? { ...tk, gantt_links: payload.gantt_links } : tk
    );

    if (payload.cascade) {
      const cascadeRes = computeCascadeShift(
        payload.path,
        payload.start,
        payload.due,
        existingTasksWithLinks,
        resolver
      );
      if (cascadeRes.hasCycle) {
        showToast(t('gantt.cycleWarning', 'Zyklus erkannt – Kaskade wurde sicher abgebrochen.'));
      }
      const affectedPaths = [payload.path, ...cascadeRes.updates.map((u) => u.path)];
      pushUndoSnapshot(affectedPaths);

      const patchList: Array<{
        path: string;
        start?: string;
        due?: string;
        gantt_links?: GanttLink[];
        progress?: number;
        status?: string;
        cardColor?: string | null;
      }> = [];

      patchList.push({
        path: payload.path,
        start: payload.start,
        due: payload.due,
        progress: payload.progress,
        ...(payload.status !== undefined ? { status: payload.status } : {}),
        cardColor: nextCardColor,
        gantt_links: payload.gantt_links,
      });

      for (const u of cascadeRes.updates) {
        if (u.path === payload.path) continue;
        patchList.push({ path: u.path, start: u.start, due: u.due });
      }

      await persistPatches(patchList, {
        gitCommitReason: patchList.length > 1 ? 'auto: gantt cascade shift' : undefined,
      });
    } else {
      const singleUpdates = recalculateOffsetsAfterSingleMove(
        payload.path,
        payload.start,
        payload.due,
        existingTasksWithLinks,
        resolver
      );
      const affectedPaths = [payload.path, ...singleUpdates.map((u) => u.path)];
      pushUndoSnapshot(affectedPaths);

      const patchMap = new Map<
        string,
        {
          path: string;
          start?: string;
          due?: string;
          gantt_links?: GanttLink[];
          progress?: number;
          status?: string;
          cardColor?: string | null;
        }
      >();

      for (const u of singleUpdates) {
        patchMap.set(u.path, { ...u });
      }

      const selfPatch = patchMap.get(payload.path) || { path: payload.path };
      patchMap.set(payload.path, {
        ...selfPatch,
        start: payload.start,
        due: payload.due,
        progress: payload.progress,
        ...(payload.status !== undefined ? { status: payload.status } : {}),
        cardColor: nextCardColor,
        gantt_links: selfPatch.gantt_links ?? payload.gantt_links,
      });

      await persistPatches(Array.from(patchMap.values()));
    }
  };

  // Update or delete a single link from the inline Link Popover
  const handleLinkPopoverSave = async (nextType: GanttLinkType, nextOffset: number) => {
    if (!linkPopover) return;
    const item = scheduledItems.find((i) => i.path === linkPopover.successorPath);
    if (!item) return;

    pushUndoSnapshot([item.path]);
    const nextLinks = item.links.map((l, idx) =>
      idx === linkPopover.linkIndex
        ? { ...l, type: nextType, offset: Math.trunc(nextOffset) }
        : l
    );
    await persistPatches([{ path: item.path, gantt_links: nextLinks }]);
    setLinkPopover(null);
  };

  const handleLinkPopoverDelete = async () => {
    if (!linkPopover) return;
    const item = scheduledItems.find((i) => i.path === linkPopover.successorPath);
    if (!item) return;

    pushUndoSnapshot([item.path]);
    const nextLinks = item.links.filter((_, idx) => idx !== linkPopover.linkIndex);
    await persistPatches([{ path: item.path, gantt_links: nextLinks }]);
    setLinkPopover(null);
  };

  // Build SVG dependency edges
  const dependencyEdges = useMemo(() => {
    const indexByPath = new Map<string, { item: ScheduledGanttItem; rowIndex: number }>();
    scheduledItems.forEach((item, rowIndex) => indexByPath.set(item.path, { item, rowIndex }));

    const edges: Array<{
      id: string;
      successorPath: string;
      linkIndex: number;
      link: GanttLink;
      pathD: string;
      labelX: number;
      labelY: number;
      isWarning: boolean;
      warningLabel: string | null;
    }> = [];

    for (const succ of scheduledItems) {
      const succEntry = indexByPath.get(succ.path);
      if (!succEntry) continue;
      const succCoords = getBarCoords(succ, succEntry.rowIndex);

      succ.links.forEach((link, linkIndex) => {
        const predPath = resolver(link.target, succ.path);
        if (!predPath) return;
        const predEntry = indexByPath.get(predPath);
        if (!predEntry) return;
        const pred = predEntry.item;
        const predCoords = getBarCoords(pred, predEntry.rowIndex);

        const startX = link.type === 'SS' ? predCoords.left : predCoords.right;
        const startY = predCoords.centerY;
        const endX = succCoords.left;
        const endY = succCoords.centerY;

        // Clean orthogonal routing
        const stub = 12;
        let pathD: string;
        let labelX: number;
        let labelY: number;

        if (link.type === 'FS' && endX >= startX + stub * 2) {
          const midX = startX + Math.min(20, (endX - startX) / 2);
          pathD = `M ${startX} ${startY} L ${midX} ${startY} L ${midX} ${endY} L ${endX} ${endY}`;
          labelX = midX;
          labelY = (startY + endY) / 2;
        } else {
          const outX = link.type === 'SS' ? Math.min(startX, endX) - stub : startX + stub;
          const midY = startY < endY ? startY + ROW_HEIGHT / 2 : startY - ROW_HEIGHT / 2;
          const inX = endX - stub;
          pathD =
            link.type === 'SS'
              ? `M ${startX} ${startY} L ${outX} ${startY} L ${outX} ${endY} L ${endX} ${endY}`
              : `M ${startX} ${startY} L ${outX} ${startY} L ${outX} ${midY} L ${inX} ${midY} L ${inX} ${endY} L ${endX} ${endY}`;
          labelX = (outX + inX) / 2;
          labelY = link.type === 'SS' ? (startY + endY) / 2 : midY;
        }

        const isOverlap = link.type === 'FS' && diffDays(pred.due, succ.start) < 0;
        const isNegativeOffset = link.offset < 0;
        const isWarning = isNegativeOffset || isOverlap;
        const warningLabel = isWarning
          ? `${link.offset < 0 ? link.offset : diffDays(pred.due, succ.start)}d`
          : null;

        edges.push({
          id: `${pred.path}->${succ.path}:${linkIndex}`,
          successorPath: succ.path,
          linkIndex,
          link,
          pathD,
          labelX,
          labelY,
          isWarning,
          warningLabel,
        });
      });
    }

    return edges;
  }, [scheduledItems, getBarCoords, resolver]);

  const modalRecord = useMemo(
    () => (modalRecordPath ? allRecords.find((r) => r.file.path === modalRecordPath) || null : null),
    [modalRecordPath, allRecords]
  );

  const modalFields = useMemo(() => {
    if (!modalRecord) return null;
    const f = getEffectiveFields(modalRecord);
    const s = f.start ?? f.due ?? todayIso;
    const d = f.due ?? f.start ?? addDays(todayIso, 1);
    return {
      start: s,
      due: d < s ? s : d,
      progress: f.progress,
      status: f.status,
      cardColor: f.cardColor,
      links: f.links,
    };
  }, [modalRecord, getEffectiveFields, todayIso]);

  const todayX = (todayInt - rangeStartInt) * dayWidth;
  const gridBodyHeight = Math.max(ROW_HEIGHT * 2, scheduledItems.length * ROW_HEIGHT);
  const showSidebar = !isMobile || mobileSidebarOpen;

  return (
    <div className="base-gantt-view" data-swipe-ignore="true">
      {/* 1. Gantt Toolbar */}
      <div className="gantt-toolbar" onClick={() => setSelectedTaskPath(null)}>
        <div className="gantt-toolbar-group">
          {isMobile && (
            <button
              type="button"
              className={`gantt-toolbar-btn gantt-mobile-sidebar-toggle ${mobileSidebarOpen ? 'active' : ''}`}
              onClick={(e) => {
                e.stopPropagation();
                setMobileSidebarOpen((v) => !v);
              }}
              title={t('gantt.toggleTaskList', 'Aufgabenliste ein-/ausblenden')}
              aria-label={t('gantt.toggleTaskList', 'Aufgabenliste ein-/ausblenden')}
            >
              <PanelLeft size={15} />
            </button>
          )}
          {isMobile && !readOnly && (
            <button
              type="button"
              className="gantt-toolbar-btn gantt-mobile-add-btn"
              onClick={(e) => {
                e.stopPropagation();
                const rect = e.currentTarget.getBoundingClientRect();
                handleOpenInsertMenuAt(rect.left, rect.bottom + 4, todayIso);
              }}
              title={t('gantt.addTaskTooltip', { count: unscheduledRecords.length })}
              aria-label={t('gantt.insertTaskHeading', 'Aufgabe einplanen')}
            >
              <Plus size={15} />
              {unscheduledRecords.length > 0 && (
                <span className="gantt-add-task-badge">{unscheduledRecords.length}</span>
              )}
            </button>
          )}
          <div className="gantt-zoom-switcher" role="group" aria-label={t('gantt.zoomLabel', 'Zoom')}>
            {(['day', 'week', 'month'] as GanttZoomLevel[]).map((z) => (
              <button
                key={z}
                type="button"
                className={`gantt-toolbar-btn ${zoom === z ? 'active' : ''}`}
                onClick={() => handleZoomChange(z)}
              >
                {z === 'day'
                  ? t('gantt.zoomDay', 'Tag')
                  : z === 'week'
                    ? t('gantt.zoomWeek', 'Woche')
                    : t('gantt.zoomMonth', 'Monat')}
              </button>
            ))}
          </div>

          <button
            type="button"
            className="gantt-toolbar-btn"
            onClick={scrollToToday}
            title={t('gantt.scrollToToday', 'Zu Heute springen')}
            aria-label={t('gantt.today', 'Heute')}
          >
            <Calendar size={14} />
            <span className="gantt-btn-label">{t('gantt.today', 'Heute')}</span>
          </button>
        </div>

        <div className="gantt-toolbar-group">
          <button
            type="button"
            className={`gantt-toolbar-btn gantt-cascade-toggle ${cascadeEnabled ? 'active' : ''}`}
            onClick={() => setCascadeEnabled((c) => !c)}
            title={t('gantt.cascadeTooltip', 'Kaskaden-Modus: Nachfolger beim Verschieben mitbewegen (Desktop: auch per Strg)')}
            aria-label={
              cascadeEnabled
                ? t('gantt.cascadeOn', 'Kaskade: An')
                : t('gantt.cascadeOff', 'Kaskade: Aus')
            }
          >
            <Link2 size={14} />
            <span className="gantt-btn-label">
              {cascadeEnabled
                ? t('gantt.cascadeOn', 'Kaskade: An')
                : t('gantt.cascadeOff', 'Kaskade: Aus')}
            </span>
          </button>

          {!readOnly && (
            <button
              type="button"
              className="gantt-toolbar-btn gantt-undo-btn"
              disabled={undoStack.length === 0}
              onClick={() => void handleUndo()}
              title={t('gantt.undoTooltip', 'Rückgängig (Strg+Z)')}
              aria-label={t('gantt.undo', 'Rückgängig')}
            >
              <Undo2 size={14} />
              <span className="gantt-btn-label">{t('gantt.undo', 'Rückgängig')}</span>
            </button>
          )}
        </div>
      </div>

      {toastMsg && (
        <div className="gantt-toast" role="status">
          {toastMsg}
        </div>
      )}

      {/* 2. Split Timeline Container */}
      <div className="gantt-main-area">
        {/* Mobile Sidebar Backdrop */}
        {isMobile && mobileSidebarOpen && (
          <div
            className="gantt-mobile-sidebar-backdrop"
            onClick={() => setMobileSidebarOpen(false)}
          />
        )}

        {/* Sticky Left Task Column (hidden by default on mobile; toggled via toolbar button) */}
        {showSidebar && (
          <div
            className={`gantt-sidebar ${isMobile ? 'is-mobile-drawer' : ''}`}
            onContextMenu={(e) => handleEmptyAreaContextMenu(e, false)}
          >
            <div className="gantt-sidebar-header">
              <span>{t('gantt.taskColumn', 'Aufgabe')}</span>
              <div className="gantt-sidebar-header-actions">
                {!readOnly && (
                  <button
                    type="button"
                    className="gantt-add-task-btn"
                    title={t('gantt.addTaskTooltip', { count: unscheduledRecords.length })}
                    aria-label={t('gantt.insertTaskHeading', 'Aufgabe einplanen')}
                    onClick={(e) => {
                      e.stopPropagation();
                      const rect = e.currentTarget.getBoundingClientRect();
                      handleOpenInsertMenuAt(rect.left, rect.bottom + 4, todayIso);
                    }}
                  >
                    <Plus size={14} />
                    {unscheduledRecords.length > 0 && (
                      <span className="gantt-add-task-badge">{unscheduledRecords.length}</span>
                    )}
                  </button>
                )}
                {isMobile && (
                  <button
                    type="button"
                    className="gantt-sidebar-close-btn"
                    onClick={() => setMobileSidebarOpen(false)}
                    aria-label={t('common.close', 'Schließen')}
                  >
                    <X size={15} />
                  </button>
                )}
              </div>
            </div>
            <div
              className="gantt-sidebar-rows"
              onClick={(e) => {
                if (e.target === e.currentTarget) setSelectedTaskPath(null);
              }}
            >
              {scheduledItems.length === 0 ? (
                <div className="gantt-sidebar-empty">
                  {t('gantt.noScheduledTasks', 'Keine geplanten Aufgaben')}
                </div>
              ) : (
                scheduledItems.map((item, idx) => (
                  <div
                    key={item.path}
                    draggable={!readOnly}
                    onDragStart={(e) => {
                      if (readOnly) return;
                      setDraggingRowPath(item.path);
                      e.dataTransfer.effectAllowed = 'move';
                      e.dataTransfer.setData('text/plain', item.path);
                    }}
                    onDragOver={(e) => {
                      if (!draggingRowPath || draggingRowPath === item.path) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = 'move';
                      setDragOverRowPath(item.path);
                    }}
                    onDragLeave={() => {
                      if (dragOverRowPath === item.path) setDragOverRowPath(null);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      const sourcePath = draggingRowPath || e.dataTransfer.getData('text/plain');
                      setDraggingRowPath(null);
                      setDragOverRowPath(null);
                      if (sourcePath && sourcePath !== item.path) {
                        handleMoveRow(sourcePath, item.path);
                      }
                    }}
                    onDragEnd={() => {
                      setDraggingRowPath(null);
                      setDragOverRowPath(null);
                    }}
                    className={`gantt-sidebar-row ${selectedTaskPath === item.path ? 'is-selected' : ''} ${
                      dragOverRowPath === item.path ? 'is-row-drag-over' : ''
                    }`}
                    style={{ height: `${ROW_HEIGHT}px` }}
                    onClick={() => {
                      setModalRecordPath(item.path);
                      if (isMobile) setMobileSidebarOpen(false);
                    }}
                    title={`${item.name} (${item.start} – ${item.due})`}
                  >
                    {!readOnly && (
                      <span className="gantt-row-drag-grip" aria-hidden="true">
                        <GripVertical size={13} />
                      </span>
                    )}
                    <span className="gantt-sidebar-task-name">{item.name}</span>
                    {!readOnly && (
                      <div
                        className="gantt-row-reorder-btns"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          className="gantt-row-move-btn"
                          disabled={idx === 0}
                          aria-label={t('gantt.moveRowUp', 'Nach oben verschieben')}
                          title={t('gantt.moveRowUp', 'Nach oben verschieben')}
                          onClick={() => handleStepRowOrder(item.path, -1)}
                        >
                          <ChevronUp size={12} />
                        </button>
                        <button
                          type="button"
                          className="gantt-row-move-btn"
                          disabled={idx === scheduledItems.length - 1}
                          aria-label={t('gantt.moveRowDown', 'Nach unten verschieben')}
                          title={t('gantt.moveRowDown', 'Nach unten verschieben')}
                          onClick={() => handleStepRowOrder(item.path, 1)}
                        >
                          <ChevronDown size={12} />
                        </button>
                      </div>
                    )}
                    <span className="gantt-sidebar-task-progress">{item.progress}%</span>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {/* Scrollable Right Timeline Grid */}
        <div
          className="gantt-timeline-scroll"
          ref={timelineScrollRef}
          data-swipe-ignore="true"
          onClick={(e) => {
            const target = e.target as HTMLElement | null;
            if (!target?.closest('.gantt-bar, .gantt-link-popover')) {
              setSelectedTaskPath(null);
            }
            setLinkPopover(null);
            setInsertMenu(null);
          }}
          onContextMenu={(e) => handleEmptyAreaContextMenu(e, true)}
        >
          <div className="gantt-timeline-inner" style={{ width: `${timelineWidth}px` }}>
            {/* Header Row 1: Months + Row 2: Days */}
            <div className="gantt-timeline-header">
              <div className="gantt-months-row">
                {monthGroups.map((m) => (
                  <div
                    key={m.key}
                    className="gantt-month-cell"
                    style={{ width: `${m.count * dayWidth}px` }}
                  >
                    {m.label}
                  </div>
                ))}
              </div>
              <div className="gantt-days-row">
                {days.map((d) => (
                  <div
                    key={d.dayInt}
                    className={`gantt-day-cell ${d.isWeekend ? 'gantt-weekend' : ''} ${d.isToday ? 'gantt-today-header' : ''}`}
                    style={{ width: `${dayWidth}px` }}
                  >
                    {zoom === 'day' || (zoom === 'week' && (d.dayInt % 2 === 0 || d.isToday)) ? d.label : ''}
                  </div>
                ))}
              </div>
            </div>

            {/* Grid Body */}
            <div
              className="gantt-timeline-canvas"
              ref={timelineCanvasRef}
              style={{ height: `${gridBodyHeight}px` }}
            >
              {/* Weekend vertical stripes */}
              <div className="gantt-grid-columns">
                {days.map((d, idx) =>
                  d.isWeekend ? (
                    <div
                      key={d.dayInt}
                      className="gantt-weekend-col gantt-weekend"
                      style={{ left: `${idx * dayWidth}px`, width: `${dayWidth}px` }}
                    />
                  ) : null
                )}
              </div>

              {/* Horizontal row dividers */}
              {scheduledItems.map((item, idx) => (
                <div
                  key={`row-bg-${item.path}`}
                  className="gantt-grid-row-bg"
                  style={{ top: `${idx * ROW_HEIGHT}px`, height: `${ROW_HEIGHT}px` }}
                />
              ))}

              {/* Today accent vertical line */}
              {todayX >= 0 && todayX <= timelineWidth && (
                <div
                  className="gantt-today-line"
                  style={{ left: `${todayX + dayWidth / 2}px` }}
                  title={`${t('gantt.today', 'Heute')}: ${todayIso}`}
                />
              )}

              {/* SVG Dependency Arrows */}
              <svg
                className="gantt-svg-layer"
                width={timelineWidth}
                height={gridBodyHeight}
              >
                <defs>
                  <marker
                    id="gantt-arrow-default"
                    viewBox="0 0 10 10"
                    refX="9"
                    refY="5"
                    markerWidth="6"
                    markerHeight="6"
                    orient="auto-start-reverse"
                  >
                    <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--text-muted)" />
                  </marker>
                  <marker
                    id="gantt-arrow-warning"
                    viewBox="0 0 10 10"
                    refX="9"
                    refY="5"
                    markerWidth="6"
                    markerHeight="6"
                    orient="auto-start-reverse"
                  >
                    <path d="M 0 1 L 10 5 L 0 9 z" fill="#f97316" />
                  </marker>
                </defs>

                {dependencyEdges.map((edge) => (
                  <g
                    key={edge.id}
                    className={`gantt-edge-group ${edge.isWarning ? 'is-warning' : ''}`}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      if (readOnly) return;
                      setLinkPopover({
                        successorPath: edge.successorPath,
                        linkIndex: edge.linkIndex,
                        link: edge.link,
                        x: edge.labelX,
                        y: edge.labelY,
                      });
                    }}
                  >
                    {/* Wider transparent hit target for easy clicking */}
                    <path d={edge.pathD} className="gantt-edge-hitbox" />
                    <path
                      d={edge.pathD}
                      className="gantt-edge-path"
                      markerEnd={
                        edge.isWarning ? 'url(#gantt-arrow-warning)' : 'url(#gantt-arrow-default)'
                      }
                    />
                    {edge.warningLabel && (
                      <g transform={`translate(${edge.labelX}, ${edge.labelY})`}>
                        <rect
                          x={-16}
                          y={-9}
                          width={32}
                          height={18}
                          rx={4}
                          className="gantt-edge-warning-bg"
                        />
                        <text
                          textAnchor="middle"
                          dominantBaseline="central"
                          className="gantt-edge-warning-text"
                        >
                          {edge.warningLabel}
                        </text>
                      </g>
                    )}
                  </g>
                ))}

                {/* Live drag line when creating a new dependency */}
                {linkDrag && (
                  <line
                    x1={linkDrag.startX}
                    y1={linkDrag.startY}
                    x2={linkDrag.currentX}
                    y2={linkDrag.currentY}
                    className={`gantt-link-drag-line ${linkDrag.blockedTargetPath ? 'is-blocked' : ''}`}
                  />
                )}
              </svg>

              {/* Task Bars */}
              {scheduledItems.map((item, rowIndex) => {
                const coords = getBarCoords(item, rowIndex);
                const isSelected = selectedTaskPath === item.path;
                const isPreview = Boolean(dragPreview?.has(item.path) && draggingBarPath !== item.path);
                const isBlockedTarget = linkDrag?.blockedTargetPath === item.path;
                const isMilestone = item.duration === 0;

                return (
                  <div
                    key={item.path}
                    data-gantt-path={item.path}
                    className={`gantt-bar ${item.colorClass} ${item.isDone ? 'is-done' : ''} ${
                      isSelected ? 'is-selected' : ''
                    } ${isPreview ? 'is-cascade-preview' : ''} ${
                      isBlockedTarget ? 'is-cycle-blocked' : ''
                    } ${isMilestone ? 'is-milestone' : ''}`}
                    style={{
                      left: `${coords.left}px`,
                      top: `${coords.top}px`,
                      width: `${coords.width}px`,
                      height: `${coords.height}px`,
                    }}
                    onPointerDown={(e) => startBarInteraction(e, item, 'move')}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                    }}
                    title={`${item.name}: ${item.start} – ${item.due} (${item.progress}%)`}
                  >
                    {/* Progress fill */}
                    {!isMilestone && (
                      <div
                        className="gantt-bar-progress-fill"
                        style={{ width: `${item.progress}%` }}
                      />
                    )}

                    {/* Milestone diamond */}
                    {isMilestone && <span className="gantt-milestone-diamond" aria-hidden="true" />}

                    {/* Left Resize Handle */}
                    {!readOnly && !isMilestone && (
                      <div
                        className="gantt-resize-handle gantt-resize-left"
                        onPointerDown={(e) => startBarInteraction(e, item, 'resize-left')}
                      />
                    )}

                    {/* Bar Label & Progress % */}
                    <div className="gantt-bar-content">
                      <span className="gantt-bar-label">{item.name}</span>
                      {!isMilestone && coords.width >= 54 && (
                        <span className="gantt-bar-percent">{item.progress}%</span>
                      )}
                    </div>

                    {/* Right Resize Handle */}
                    {!readOnly && !isMilestone && (
                      <div
                        className="gantt-resize-handle gantt-resize-right"
                        onPointerDown={(e) => startBarInteraction(e, item, 'resize-right')}
                      />
                    )}

                    {/* Left & Right Anchor Handles for Dragging Dependencies (Mouse + Touch) */}
                    {!readOnly && (
                      <>
                        <button
                          type="button"
                          className="gantt-anchor-handle gantt-anchor-start"
                          data-anchor="start"
                          aria-label={t('gantt.anchorStart', 'Start-Anker (SS)')}
                          title={t('gantt.anchorStart', 'Start-Anker (Start → Start)')}
                          onPointerDown={(e) => startLinkDrag(e, item, rowIndex, 'start')}
                          onClick={(e) => e.stopPropagation()}
                        />
                        <button
                          type="button"
                          className="gantt-anchor-handle gantt-anchor-end"
                          data-anchor="end"
                          aria-label={t('gantt.anchorEnd', 'Ende-Anker (FS)')}
                          title={t('gantt.anchorEnd', 'Ende-Anker (Ende → Start)')}
                          onPointerDown={(e) => startLinkDrag(e, item, rowIndex, 'end')}
                          onClick={(e) => e.stopPropagation()}
                        />
                      </>
                    )}
                  </div>
                );
              })}

              {/* Inline Link Configuration Popover */}
              {linkPopover && !readOnly && (
                <div
                  className="gantt-link-popover"
                  style={{
                    left: `${Math.min(Math.max(8, linkPopover.x), Math.max(8, timelineWidth - 230))}px`,
                    top: `${Math.max(8, linkPopover.y)}px`,
                  }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="gantt-link-popover-header">
                    <span>{linkPopover.link.target}</span>
                    <button
                      type="button"
                      onClick={() => setLinkPopover(null)}
                      aria-label={t('common.close', 'Schließen')}
                    >
                      <X size={13} />
                    </button>
                  </div>
                  <div className="gantt-link-popover-body">
                    <select
                      value={linkPopover.link.type}
                      onChange={(e) =>
                        setLinkPopover((prev) =>
                          prev
                            ? {
                                ...prev,
                                link: { ...prev.link, type: e.target.value as GanttLinkType },
                              }
                            : null
                        )
                      }
                    >
                      <option value="FS">{t('gantt.linkTypeFS', 'Ende → Start (FS)')}</option>
                      <option value="SS">{t('gantt.linkTypeSS', 'Start → Start (SS)')}</option>
                    </select>
                    <input
                      type="number"
                      step={1}
                      value={linkPopover.link.offset}
                      onChange={(e) => {
                        const n = Number(e.target.value);
                        setLinkPopover((prev) =>
                          prev
                            ? {
                                ...prev,
                                link: { ...prev.link, offset: Number.isFinite(n) ? Math.trunc(n) : 0 },
                              }
                            : null
                        );
                      }}
                    />
                  </div>
                  <div className="gantt-link-popover-actions">
                    <button
                      type="button"
                      className="gantt-link-popover-delete"
                      onClick={() => void handleLinkPopoverDelete()}
                      title={t('common.delete', 'Löschen')}
                    >
                      <Trash2 size={13} />
                    </button>
                    <button
                      type="button"
                      className="base-btn primary-btn"
                      onClick={() =>
                        void handleLinkPopoverSave(linkPopover.link.type, linkPopover.link.offset)
                      }
                    >
                      {t('common.save', 'Speichern')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* 3. Unified Detail Popup / Mobile BottomSheet (Dates, Progress, Color, Links, Remove) */}
      {modalRecord && modalFields && (
        <GanttTaskModal
          isOpen={true}
          onClose={() => setModalRecordPath(null)}
          record={modalRecord}
          filteredRecords={allRecords}
          initialStart={modalFields.start}
          initialDue={modalFields.due}
          initialProgress={modalFields.progress}
          initialStatus={modalFields.status}
          initialColor={modalFields.cardColor}
          initialLinks={modalFields.links}
          allGanttTasks={allGanttTasks}
          onSave={handleModalSave}
          onRemoveFromGantt={handleRemoveFromGantt}
          onOpenNote={onSelectNote}
          readOnly={readOnly}
        />
      )}

      {/* 4. Insertable / Unscheduled Elements Menu (Task "+" button & Empty-Area Right-Click) */}
      {insertMenu && !readOnly && (() => {
        const menuWidth = 260;
        const menuMaxHeight = 320;
        const vw = typeof window !== 'undefined' ? window.innerWidth : 1200;
        const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
        const clampedLeft = Math.max(8, Math.min(insertMenu.x, vw - menuWidth - 8));
        const clampedTop = Math.max(8, Math.min(insertMenu.y, vh - menuMaxHeight - 8));
        const sortedUnscheduled = [...unscheduledRecords].sort((a, b) =>
          a.file.name.localeCompare(b.file.name, undefined, { sensitivity: 'base', numeric: true })
        );

        return createPortal(
          <div
            ref={insertMenuRef}
            className="base-card-context-menu gantt-insert-menu"
            role="menu"
            aria-label={t('gantt.insertTaskHeading', 'Aufgabe einplanen')}
            style={{ left: `${clampedLeft}px`, top: `${clampedTop}px`, width: `${menuWidth}px` }}
            onClick={(e) => e.stopPropagation()}
            onContextMenu={(e) => e.preventDefault()}
          >
            <div className="gantt-insert-menu-header">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                <Plus size={13} />
                <span>{t('gantt.insertTaskHeading', 'Aufgabe einplanen')}</span>
              </span>
              <span className="gantt-insert-menu-date">{insertMenu.targetDate}</span>
            </div>
            <div className="gantt-insert-menu-list">
              {sortedUnscheduled.length === 0 ? (
                <div className="gantt-insert-menu-empty">
                  {t('gantt.allTasksScheduled', 'Alle Aufgaben sind bereits eingeplant.')}
                </div>
              ) : (
                sortedUnscheduled.map((rec) => (
                  <button
                    key={rec.file.path}
                    type="button"
                    role="menuitem"
                    className="base-dropdown-item gantt-insert-menu-item"
                    data-gantt-insert-path={rec.file.path}
                    onClick={async () => {
                      const targetDate = insertMenu.targetDate;
                      setInsertMenu(null);
                      await handleScheduleUnscheduled(rec, targetDate);
                    }}
                  >
                    <Plus size={13} />
                    <span className="gantt-insert-menu-item-name">{rec.file.name}</span>
                  </button>
                ))
              )}
            </div>
          </div>,
          document.body
        );
      })()}
    </div>
  );
};
