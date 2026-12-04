import type { GanttLink, GanttLinkType } from '../../shared/types';
import { normalizeGanttLinks } from '../../shared/markdownUtils';

export type { GanttLink, GanttLinkType };

const MS_PER_DAY = 86_400_000;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export const DEFAULT_GANTT_LINK_OFFSET: Readonly<Record<GanttLinkType, number>> = {
  FS: 1,
  SS: 0,
};

export interface GanttTaskInput {
  path: string;
  start?: string | null;
  due?: string | null;
  gantt_links?: GanttLink[] | unknown;
  aliases?: string[];
}

export interface GanttDateUpdate {
  path: string;
  start: string;
  due: string;
}

export interface GanttCascadeResult {
  updates: GanttDateUpdate[];
  warnings: string[];
  hasCycle: boolean;
}

export interface GanttSingleMoveUpdate {
  path: string;
  start?: string;
  due?: string;
  gantt_links?: GanttLink[];
}

export type GanttTargetResolver = (target: string, fromPath: string) => string | null;

// ============================================================================
// 1. Timezone-free Calendar Day Arithmetic (YYYY-MM-DD)
// ============================================================================

/**
 * Parses a strict YYYY-MM-DD calendar date string into an integer day number
 * since the Unix epoch (1970-01-01 = 0). Uses Date.UTC exclusively so local
 * timezones and DST transitions can never cause ±1 day shifts.
 * Returns null for invalid or non-existent dates (e.g. 2026-02-30).
 */
export function parseCalendarDate(dateStr: string | null | undefined): number | null {
  if (typeof dateStr !== 'string') return null;
  const trimmed = dateStr.trim();
  const m = ISO_DATE_RE.exec(trimmed);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const utcMs = Date.UTC(year, month - 1, day);
  const check = new Date(utcMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return Math.floor(utcMs / MS_PER_DAY);
}

/**
 * Formats an integer day number (since 1970-01-01) back into YYYY-MM-DD.
 */
export function formatCalendarDate(dayInt: number): string {
  const safeDay = Math.trunc(dayInt);
  const d = new Date(safeDay * MS_PER_DAY);
  const yyyy = String(d.getUTCFullYear()).padStart(4, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Returns the signed calendar day difference (toDate - fromDate).
 * Example: diffDays('2026-12-04', '2026-12-05') === 1
 * Example: diffDays('2026-12-08', '2026-12-06') === -2
 */
export function diffDays(fromDate: string, toDate: string): number {
  const fromInt = parseCalendarDate(fromDate);
  const toInt = parseCalendarDate(toDate);
  if (fromInt === null || toInt === null) {
    throw new Error(`Invalid calendar date in diffDays("${fromDate}", "${toDate}")`);
  }
  return toInt - fromInt;
}

/**
 * Adds a signed integer number of calendar days to a YYYY-MM-DD date string.
 */
export function addDays(dateStr: string, days: number): string {
  const dayInt = parseCalendarDate(dateStr);
  if (dayInt === null) {
    throw new Error(`Invalid calendar date in addDays("${dateStr}", ${days})`);
  }
  return formatCalendarDate(dayInt + Math.trunc(days));
}

/**
 * Calculates the duration of a task in calendar days (excluding the start day).
 * 2026-12-04 to 2026-12-05 = 1 day.
 * 2026-12-04 to 2026-12-04 = 0 days (milestone).
 * Always clamped to >= 0.
 */
export function durationDays(start: string, due: string): number {
  return Math.max(0, diffDays(start, due));
}

/**
 * Calculates the constrained start date of a successor based on a predecessor
 * and a GanttLink (FS or SS, including negative offsets).
 */
export function calculateLinkStart(
  predecessor: { start: string; due: string },
  link: Pick<GanttLink, 'type' | 'offset'>
): string {
  const offset = Number.isFinite(link.offset) ? Math.trunc(link.offset) : DEFAULT_GANTT_LINK_OFFSET[link.type];
  if (link.type === 'SS') {
    return addDays(predecessor.start, offset);
  }
  return addDays(predecessor.due, offset);
}

// ============================================================================
// 2. Link Target Resolution (Wiki-Links & Vault Paths)
// ============================================================================

function stripWikiTarget(rawTarget: string): string {
  let clean = rawTarget.trim();
  if (clean.startsWith('[[') && clean.endsWith(']]')) {
    clean = clean.slice(2, -2).trim();
  }
  clean = clean.split('|')[0].split('#')[0].trim();
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // keep raw
  }
  return clean.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function getFolderOf(relPath: string): string {
  const idx = relPath.lastIndexOf('/');
  return idx >= 0 ? relPath.slice(0, idx) : '';
}

function getBasenameNoExt(relPath: string): string {
  const name = relPath.split('/').pop() || relPath;
  return name.replace(/\.md$/i, '');
}

/**
 * Creates a default target resolver over a list of GanttTaskInput items.
 * Supports [[Wiki-Links]], [[Folder/Note|Alias]], relative paths, and .md paths.
 */
export function createDefaultTargetResolver(tasks: GanttTaskInput[]): GanttTargetResolver {
  const lowerPathMap = new Map<string, string>();
  const basenameMap = new Map<string, string[]>();
  const aliasMap = new Map<string, string>();

  for (const task of tasks) {
    const normPath = task.path.replace(/\\/g, '/').replace(/^\/+/, '');
    const lowerPath = normPath.toLowerCase();
    const lowerNoExt = lowerPath.replace(/\.md$/i, '');
    lowerPathMap.set(lowerPath, task.path);
    lowerPathMap.set(lowerNoExt, task.path);

    const baseLower = getBasenameNoExt(normPath).toLowerCase();
    const existing = basenameMap.get(baseLower) || [];
    existing.push(task.path);
    basenameMap.set(baseLower, existing);

    if (Array.isArray(task.aliases)) {
      for (const alias of task.aliases) {
        const cleanAlias = String(alias || '').trim().toLowerCase();
        if (cleanAlias && !aliasMap.has(cleanAlias)) {
          aliasMap.set(cleanAlias, task.path);
        }
      }
    }
  }

  for (const list of basenameMap.values()) {
    list.sort((a, b) => a.length - b.length || a.localeCompare(b));
  }

  return (rawTarget: string, fromPath: string): string | null => {
    const clean = stripWikiTarget(rawTarget);
    if (!clean) return null;
    const lower = clean.toLowerCase();
    const lowerNoExt = lower.replace(/\.md$/i, '');

    // 0. Relative to source note's folder
    if (fromPath) {
      const fromFolder = getFolderOf(fromPath.replace(/\\/g, '/'));
      if (fromFolder) {
        const relCandidate = `${fromFolder}/${clean}`.toLowerCase();
        const relMatch = lowerPathMap.get(relCandidate) || lowerPathMap.get(relCandidate.replace(/\.md$/i, ''));
        if (relMatch) return relMatch;
      }
    }

    // 1. Exact path match (with or without .md)
    const exact = lowerPathMap.get(lower) || lowerPathMap.get(lowerNoExt);
    if (exact) return exact;

    // 2. Basename match (prefer same folder if ambiguous, else shortest path)
    const candidates = basenameMap.get(lowerNoExt);
    if (candidates && candidates.length > 0) {
      if (fromPath && candidates.length > 1) {
        const fromFolder = getFolderOf(fromPath.replace(/\\/g, '/')).toLowerCase();
        const sameFolder = candidates.find(
          (c) => getFolderOf(c.replace(/\\/g, '/')).toLowerCase() === fromFolder
        );
        if (sameFolder) return sameFolder;
      }
      return candidates[0];
    }

    // 3. Suffix match (e.g. "Sub/Note" matching "Root/Sub/Note.md")
    for (const [k, origPath] of lowerPathMap.entries()) {
      if (k.endsWith(`/${lower}`) || k.endsWith(`/${lowerNoExt}`)) {
        return origPath;
      }
    }

    // 4. Alias match
    const aliasMatch = aliasMap.get(lower);
    if (aliasMatch) return aliasMatch;

    return null;
  };
}

// ============================================================================
// 3. Dependency Graph & Cycle Detection
// ============================================================================

interface NormalizedTask {
  path: string;
  start: string | null;
  due: string | null;
  links: GanttLink[];
}

function normalizeTaskList(tasks: GanttTaskInput[]): Map<string, NormalizedTask> {
  const map = new Map<string, NormalizedTask>();
  for (const t of tasks) {
    const startValid = parseCalendarDate(t.start) !== null ? t.start!.trim() : null;
    const dueValid = parseCalendarDate(t.due) !== null ? t.due!.trim() : null;
    const effectiveStart = startValid;
    const effectiveDue = startValid ? (dueValid ?? startValid) : null;
    map.set(t.path, {
      path: t.path,
      start: effectiveStart,
      due: effectiveDue,
      links: normalizeGanttLinks(t.gantt_links),
    });
  }
  return map;
}

/**
 * Builds an adjacency list mapping predecessorPath -> Set<successorPath>.
 */
function buildSuccessorAdjacency(
  taskMap: Map<string, NormalizedTask>,
  resolver: GanttTargetResolver
): Map<string, Set<string>> {
  const adj = new Map<string, Set<string>>();
  for (const task of taskMap.values()) {
    for (const link of task.links) {
      const predPath = resolver(link.target, task.path);
      if (!predPath || !taskMap.has(predPath)) continue;
      let set = adj.get(predPath);
      if (!set) {
        set = new Set<string>();
        adj.set(predPath, set);
      }
      set.add(task.path);
    }
  }
  return adj;
}

/**
 * Returns all successor paths reachable from `notePath` (excluding `notePath` itself).
 * Safe against cycles via visited set. Used by the UI to disable invalid predecessor
 * choices that would introduce a dependency cycle.
 */
export function getReachableDescendants(
  notePath: string,
  tasks: GanttTaskInput[],
  resolveTarget?: GanttTargetResolver
): Set<string> {
  const taskMap = normalizeTaskList(tasks);
  const resolver = resolveTarget ?? createDefaultTargetResolver(tasks);
  const adj = buildSuccessorAdjacency(taskMap, resolver);

  const descendants = new Set<string>();
  const stack: string[] = Array.from(adj.get(notePath) ?? []);

  while (stack.length > 0) {
    const curr = stack.pop()!;
    if (curr === notePath || descendants.has(curr)) continue;
    descendants.add(curr);
    const nextSet = adj.get(curr);
    if (nextSet) {
      for (const next of nextSet) {
        if (next !== notePath && !descendants.has(next)) {
          stack.push(next);
        }
      }
    }
  }

  return descendants;
}

// ============================================================================
// 4. Cascade Shift (Ctrl + Drag / Ctrl + Resize)
// ============================================================================

/**
 * Computes cascading date updates for all reachable successors when a task is moved
 * or resized with Ctrl held.
 *
 * Rules:
 * - Traverses reachable successors in topological order with cycle detection
 *   (visiting/visited sets; cycles are broken cleanly and reported in warnings).
 * - For each successor N with at least one valid predecessor, computes all candidate
 *   start dates across all valid N.gantt_links and applies the strict max() rule
 *   (both for forward and backward shifts).
 * - Preserves each successor's existing duration: newDue = addDays(newStart, oldDuration).
 * - Returns only tasks whose start or due actually changed.
 */
export function computeCascadeShift(
  movedNotePath: string,
  newStart: string,
  newDue: string,
  tasks: GanttTaskInput[],
  resolveTarget?: GanttTargetResolver
): GanttCascadeResult {
  const startInt = parseCalendarDate(newStart);
  const dueInt = parseCalendarDate(newDue);
  if (startInt === null || dueInt === null) {
    throw new Error(`Invalid new dates for "${movedNotePath}": start="${newStart}", due="${newDue}"`);
  }

  const normalizedStart = formatCalendarDate(startInt);
  const normalizedDue = formatCalendarDate(Math.max(startInt, dueInt));

  const taskMap = normalizeTaskList(tasks);
  const resolver = resolveTarget ?? createDefaultTargetResolver(tasks);
  const adj = buildSuccessorAdjacency(taskMap, resolver);

  const warnings: string[] = [];
  let hasCycle = false;

  // Working dates map (path -> { start, due, duration })
  const currentDates = new Map<string, { start: string; due: string; duration: number }>();
  for (const [p, t] of taskMap.entries()) {
    if (t.start && t.due) {
      currentDates.set(p, {
        start: t.start,
        due: t.due,
        duration: durationDays(t.start, t.due),
      });
    }
  }

  // Apply the root move to working dates
  const origMoved = taskMap.get(movedNotePath);
  currentDates.set(movedNotePath, {
    start: normalizedStart,
    due: normalizedDue,
    duration: durationDays(normalizedStart, normalizedDue),
  });

  // DFS with visiting/visited sets to compute topological order of reachable descendants
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const postOrder: string[] = [];

  const dfs = (nodePath: string) => {
    visiting.add(nodePath);
    const children = adj.get(nodePath);
    if (children) {
      for (const child of children) {
        if (visiting.has(child)) {
          hasCycle = true;
          warnings.push(`Cycle detected: "${nodePath}" -> "${child}"`);
          continue;
        }
        if (!visited.has(child)) {
          dfs(child);
        }
      }
    }
    visiting.delete(nodePath);
    visited.add(nodePath);
    postOrder.push(nodePath);
  };

  dfs(movedNotePath);
  // Reverse post-order yields topological order (predecessors before successors)
  const topoOrder = postOrder.reverse();

  const updates: GanttDateUpdate[] = [];
  if (!origMoved || origMoved.start !== normalizedStart || origMoved.due !== normalizedDue) {
    updates.push({
      path: movedNotePath,
      start: normalizedStart,
      due: normalizedDue,
    });
  }

  for (const nodePath of topoOrder) {
    if (nodePath === movedNotePath) continue;
    const task = taskMap.get(nodePath);
    if (!task || task.links.length === 0) continue;

    const existing = currentDates.get(nodePath);
    const oldDuration = existing ? existing.duration : 0;

    let maxStartDay: number | null = null;
    for (const link of task.links) {
      const predPath = resolver(link.target, nodePath);
      if (!predPath) continue;
      const predDates = currentDates.get(predPath);
      if (!predDates) continue;

      const candidateStart = calculateLinkStart(predDates, link);
      const candidateDay = parseCalendarDate(candidateStart);
      if (candidateDay === null) continue;
      if (maxStartDay === null || candidateDay > maxStartDay) {
        maxStartDay = candidateDay;
      }
    }

    if (maxStartDay === null) continue;

    const nextStart = formatCalendarDate(maxStartDay);
    const nextDue = addDays(nextStart, oldDuration);

    currentDates.set(nodePath, {
      start: nextStart,
      due: nextDue,
      duration: oldDuration,
    });

    if (task.start !== nextStart || task.due !== nextDue) {
      updates.push({
        path: nodePath,
        start: nextStart,
        due: nextDue,
      });
    }
  }

  return { updates, warnings, hasCycle };
}

// ============================================================================
// 5. Single Move Offset Recalculation (Normal Drag / Resize WITHOUT Ctrl)
// ============================================================================

/**
 * Recalculates stored link offsets when a single task X is moved or resized
 * WITHOUT Ctrl (all successors remain on their current dates).
 *
 * - Outgoing connections (successor B whose gantt_links reference X):
 *   - FS: link.offset = diffDays(X.due, B.start)
 *   - SS: link.offset = diffDays(X.start, B.start)
 * - Incoming connections (X.gantt_links referencing predecessor A):
 *   - FS: link.offset = diffDays(A.due, X.start)
 *   - SS: link.offset = diffDays(A.start, X.start)
 *
 * Returns all tasks whose start/due or gantt_links changed.
 */
export function recalculateOffsetsAfterSingleMove(
  movedNotePath: string,
  newStart: string,
  newDue: string,
  tasks: GanttTaskInput[],
  resolveTarget?: GanttTargetResolver
): GanttSingleMoveUpdate[] {
  const startInt = parseCalendarDate(newStart);
  const dueInt = parseCalendarDate(newDue);
  if (startInt === null || dueInt === null) {
    throw new Error(`Invalid new dates for "${movedNotePath}": start="${newStart}", due="${newDue}"`);
  }

  const normalizedStart = formatCalendarDate(startInt);
  const normalizedDue = formatCalendarDate(Math.max(startInt, dueInt));

  const taskMap = normalizeTaskList(tasks);
  const resolver = resolveTarget ?? createDefaultTargetResolver(tasks);

  const updatesByPath = new Map<string, GanttSingleMoveUpdate>();

  const movedTask = taskMap.get(movedNotePath);
  const movedDatesChanged =
    !movedTask || movedTask.start !== normalizedStart || movedTask.due !== normalizedDue;

  // 1. Update incoming links on X (X.gantt_links -> predecessor A)
  let updatedMovedLinks: GanttLink[] | undefined;
  if (movedTask && movedTask.links.length > 0) {
    let incomingChanged = false;
    const nextLinks: GanttLink[] = movedTask.links.map((link) => {
      const predPath = resolver(link.target, movedNotePath);
      if (!predPath || predPath === movedNotePath) return link;
      const predTask = taskMap.get(predPath);
      if (!predTask || !predTask.start || !predTask.due) return link;

      const nextOffset =
        link.type === 'SS'
          ? diffDays(predTask.start, normalizedStart)
          : diffDays(predTask.due, normalizedStart);

      if (nextOffset !== link.offset) {
        incomingChanged = true;
        return { ...link, offset: nextOffset };
      }
      return link;
    });

    if (incomingChanged) {
      updatedMovedLinks = nextLinks;
    }
  }

  if (movedDatesChanged || updatedMovedLinks) {
    const update: GanttSingleMoveUpdate = {
      path: movedNotePath,
      start: normalizedStart,
      due: normalizedDue,
    };
    if (updatedMovedLinks) {
      update.gantt_links = updatedMovedLinks;
    }
    updatesByPath.set(movedNotePath, update);
  }

  // 2. Update outgoing links on successors B (B.gantt_links referencing X)
  for (const task of taskMap.values()) {
    if (task.path === movedNotePath) continue;
    if (!task.start || task.links.length === 0) continue;

    let outgoingChanged = false;
    const nextLinks: GanttLink[] = task.links.map((link) => {
      const predPath = resolver(link.target, task.path);
      if (predPath !== movedNotePath) return link;

      const nextOffset =
        link.type === 'SS'
          ? diffDays(normalizedStart, task.start!)
          : diffDays(normalizedDue, task.start!);

      if (nextOffset !== link.offset) {
        outgoingChanged = true;
        return { ...link, offset: nextOffset };
      }
      return link;
    });

    if (outgoingChanged) {
      updatesByPath.set(task.path, {
        path: task.path,
        gantt_links: nextLinks,
      });
    }
  }

  return Array.from(updatesByPath.values());
}
