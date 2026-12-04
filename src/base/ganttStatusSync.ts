export interface GanttStatusSettings {
  doneStatusKeywords: string[]; // Default: ['erledigt', 'fertig', 'done']
  reopenFallbackStatus: string; // Default: 'inWork'
}

export const GANTT_SETTINGS_STORAGE_KEY = 'zuber_gantt_settings';

export const DEFAULT_GANTT_STATUS_SETTINGS: GanttStatusSettings = {
  doneStatusKeywords: ['erledigt', 'fertig', 'done'],
  reopenFallbackStatus: 'inWork',
};

function sanitizeKeywords(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [...DEFAULT_GANTT_STATUS_SETTINGS.doneStatusKeywords];
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const item of raw) {
    const str = String(item ?? '').trim();
    if (!str) continue;
    const lower = str.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    cleaned.push(str);
  }
  return cleaned;
}

export function getGanttStatusSettings(): GanttStatusSettings {
  try {
    if (typeof localStorage === 'undefined') {
      return {
        doneStatusKeywords: [...DEFAULT_GANTT_STATUS_SETTINGS.doneStatusKeywords],
        reopenFallbackStatus: DEFAULT_GANTT_STATUS_SETTINGS.reopenFallbackStatus,
      };
    }
    const raw = localStorage.getItem(GANTT_SETTINGS_STORAGE_KEY);
    if (!raw) {
      return {
        doneStatusKeywords: [...DEFAULT_GANTT_STATUS_SETTINGS.doneStatusKeywords],
        reopenFallbackStatus: DEFAULT_GANTT_STATUS_SETTINGS.reopenFallbackStatus,
      };
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return {
        doneStatusKeywords: [...DEFAULT_GANTT_STATUS_SETTINGS.doneStatusKeywords],
        reopenFallbackStatus: DEFAULT_GANTT_STATUS_SETTINGS.reopenFallbackStatus,
      };
    }
    const doneStatusKeywords = Array.isArray(parsed.doneStatusKeywords)
      ? sanitizeKeywords(parsed.doneStatusKeywords)
      : [...DEFAULT_GANTT_STATUS_SETTINGS.doneStatusKeywords];
    const reopenFallbackStatus =
      typeof parsed.reopenFallbackStatus === 'string' && parsed.reopenFallbackStatus.trim()
        ? parsed.reopenFallbackStatus.trim()
        : DEFAULT_GANTT_STATUS_SETTINGS.reopenFallbackStatus;
    return {
      doneStatusKeywords,
      reopenFallbackStatus,
    };
  } catch {
    return {
      doneStatusKeywords: [...DEFAULT_GANTT_STATUS_SETTINGS.doneStatusKeywords],
      reopenFallbackStatus: DEFAULT_GANTT_STATUS_SETTINGS.reopenFallbackStatus,
    };
  }
}

export function saveGanttStatusSettings(settings: GanttStatusSettings): GanttStatusSettings {
  const normalized: GanttStatusSettings = {
    doneStatusKeywords: sanitizeKeywords(settings.doneStatusKeywords),
    reopenFallbackStatus:
      typeof settings.reopenFallbackStatus === 'string' && settings.reopenFallbackStatus.trim()
        ? settings.reopenFallbackStatus.trim()
        : DEFAULT_GANTT_STATUS_SETTINGS.reopenFallbackStatus,
  };
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(GANTT_SETTINGS_STORAGE_KEY, JSON.stringify(normalized));
    }
  } catch {
    // Ignore storage quota / SSR errors
  }
  return normalized;
}

/**
 * Case-insensitive check whether a status value matches one of the configured "Done" keywords.
 */
export function isDoneStatus(
  status: unknown,
  settings: GanttStatusSettings = getGanttStatusSettings()
): boolean {
  if (status === null || status === undefined) return false;
  const normalized = String(status).trim().toLowerCase();
  if (!normalized) return false;
  const keywords = Array.isArray(settings.doneStatusKeywords)
    ? settings.doneStatusKeywords
    : DEFAULT_GANTT_STATUS_SETTINGS.doneStatusKeywords;
  return keywords.some((kw) => String(kw).trim().toLowerCase() === normalized);
}

/**
 * Applies a progress update (clamped to 0..100) to a frontmatter dictionary
 * and synchronizes `status` bidirectionally:
 * - If progress === 100 and current status is not a Done keyword -> set status to first Done keyword (or 'erledigt').
 * - If progress < 100 and current status IS a Done keyword -> set status to reopenFallbackStatus.
 */
export function applyProgressChange<T extends Record<string, unknown>>(
  frontmatter: T,
  newProgress: number,
  settings: GanttStatusSettings = getGanttStatusSettings()
): T & { progress: number; status?: unknown } {
  const num = Number(newProgress);
  const clamped = Number.isFinite(num) ? Math.min(100, Math.max(0, Math.round(num))) : 0;

  const result: Record<string, unknown> = {
    ...frontmatter,
    progress: clamped,
  };

  const currentStatus = frontmatter.status;
  if (clamped === 100) {
    if (!isDoneStatus(currentStatus, settings)) {
      const firstDone = settings.doneStatusKeywords.find((k) => String(k).trim().length > 0);
      result.status = firstDone ? firstDone.trim() : 'erledigt';
    }
  } else if (clamped < 100) {
    if (isDoneStatus(currentStatus, settings)) {
      result.status =
        settings.reopenFallbackStatus?.trim() || DEFAULT_GANTT_STATUS_SETTINGS.reopenFallbackStatus;
    }
  }

  return result as T & { progress: number; status?: unknown };
}

/**
 * Applies a status update to a frontmatter dictionary and synchronizes `progress`:
 * - If isDoneStatus(newStatus) === true -> set progress = 100.
 * - If isDoneStatus(newStatus) === false and Number(frontmatter.progress) >= 100 -> set progress = 90
 *   (prevents ping-pong back to Done).
 */
export function applyStatusChange<T extends Record<string, unknown>>(
  frontmatter: T,
  newStatus: string,
  settings: GanttStatusSettings = getGanttStatusSettings()
): T & { status: string; progress?: unknown } {
  const result: Record<string, unknown> = {
    ...frontmatter,
    status: newStatus,
  };

  if (isDoneStatus(newStatus, settings)) {
    result.progress = 100;
  } else {
    const rawProgress = frontmatter.progress;
    if (rawProgress !== undefined && rawProgress !== null && rawProgress !== '') {
      const currentProgress = Number(rawProgress);
      if (Number.isFinite(currentProgress) && currentProgress >= 100) {
        result.progress = 90;
      }
    }
  }

  return result as T & { status: string; progress?: unknown };
}
