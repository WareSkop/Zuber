import { describe, it, expect, beforeEach } from 'vitest';
import {
  DEFAULT_GANTT_STATUS_SETTINGS,
  GANTT_SETTINGS_STORAGE_KEY,
  isDoneStatus,
  applyProgressChange,
  applyStatusChange,
  getGanttStatusSettings,
  saveGanttStatusSettings,
  type GanttStatusSettings,
} from './ganttStatusSync';

function installMemoryLocalStorage() {
  const store = new Map<string, string>();
  const mockStorage: Storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
  Object.defineProperty(globalThis, 'localStorage', {
    value: mockStorage,
    configurable: true,
    writable: true,
  });
  return store;
}

describe('Gantt Status ↔ Progress Sync', () => {
  beforeEach(() => {
    installMemoryLocalStorage();
  });

  it('matches done keywords case-insensitively and ignores surrounding whitespace', () => {
    expect(isDoneStatus('erledigt', DEFAULT_GANTT_STATUS_SETTINGS)).toBe(true);
    expect(isDoneStatus('  DONE  ', DEFAULT_GANTT_STATUS_SETTINGS)).toBe(true);
    expect(isDoneStatus('Fertig', DEFAULT_GANTT_STATUS_SETTINGS)).toBe(true);
    expect(isDoneStatus('inWork', DEFAULT_GANTT_STATUS_SETTINGS)).toBe(false);
    expect(isDoneStatus('', DEFAULT_GANTT_STATUS_SETTINGS)).toBe(false);
    expect(isDoneStatus(null, DEFAULT_GANTT_STATUS_SETTINGS)).toBe(false);
  });

  it('clamps progress to 0..100 and updates status when reaching or leaving 100%', () => {
    const customSettings: GanttStatusSettings = {
      doneStatusKeywords: ['Abgeschlossen', 'done'],
      reopenFallbackStatus: 'Offen',
    };

    // Clamping > 100 -> 100 and setting first Done keyword
    const toDone = applyProgressChange({ status: 'inWork', progress: 40 }, 125, customSettings);
    expect(toDone.progress).toBe(100);
    expect(toDone.status).toBe('Abgeschlossen');

    // Already in a valid Done keyword -> keeps existing Done keyword
    const keepDone = applyProgressChange({ status: 'done', progress: 80 }, 100, customSettings);
    expect(keepDone.progress).toBe(100);
    expect(keepDone.status).toBe('done');

    // Lowering below 100% from Done status -> switches to reopenFallbackStatus
    const reopened = applyProgressChange({ status: 'Abgeschlossen', progress: 100 }, 60, customSettings);
    expect(reopened.progress).toBe(60);
    expect(reopened.status).toBe('Offen');

    // Lowering below 0 clamps to 0; non-done status stays unchanged
    const clampedLow = applyProgressChange({ status: 'Waiting', progress: 20 }, -15, customSettings);
    expect(clampedLow.progress).toBe(0);
    expect(clampedLow.status).toBe('Waiting');
  });

  it('syncs status changes to progress and prevents ping-pong from 100%', () => {
    // Setting a Done status sets progress to 100
    const markedDone = applyStatusChange({ status: 'inWork', progress: 40 }, 'Fertig', DEFAULT_GANTT_STATUS_SETTINGS);
    expect(markedDone.status).toBe('Fertig');
    expect(markedDone.progress).toBe(100);

    // Moving away from Done when progress >= 100 lowers progress to 90
    const reopened = applyStatusChange({ status: 'done', progress: 100 }, 'inWork', DEFAULT_GANTT_STATUS_SETTINGS);
    expect(reopened.status).toBe('inWork');
    expect(reopened.progress).toBe(90);

    // Moving between non-Done statuses when progress < 100 keeps progress untouched
    const normalMove = applyStatusChange({ status: 'Open', progress: 30 }, 'inWork', DEFAULT_GANTT_STATUS_SETTINGS);
    expect(normalMove.status).toBe('inWork');
    expect(normalMove.progress).toBe(30);
  });

  it('persists and loads custom settings from localStorage', () => {
    expect(getGanttStatusSettings()).toEqual(DEFAULT_GANTT_STATUS_SETTINGS);

    saveGanttStatusSettings({
      doneStatusKeywords: ['  Finish  ', 'done', 'DONE', ''],
      reopenFallbackStatus: '  Offen  ',
    });

    const raw = localStorage.getItem(GANTT_SETTINGS_STORAGE_KEY);
    expect(raw).toBeTruthy();

    const loaded = getGanttStatusSettings();
    expect(loaded).toEqual({
      doneStatusKeywords: ['Finish', 'done'],
      reopenFallbackStatus: 'Offen',
    });
  });
});
