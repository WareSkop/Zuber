// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { I18nProvider } from '../../i18n';
import { BaseGanttView } from './BaseGanttView';
import { GanttTaskModal } from './GanttTaskModal';
import { api } from '../../api';
import type { BaseQueryResult, BaseRecord } from '../../base/baseEngine';
import type { BaseViewConfig } from '../../base/baseConfig';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function makeRecord(path: string, properties: Record<string, any>): BaseRecord {
  const parts = path.split('/');
  const filename = parts[parts.length - 1];
  const name = filename.replace(/\.md$/i, '');
  const folder = parts.length > 1 ? parts.slice(0, -1).join('/') : '';
  return {
    file: {
      name,
      path,
      folder,
      ext: 'md',
      mtime: Date.now(),
      inFolder: () => false,
      hasTag: () => false,
      hasLink: () => false,
    },
    tags: [],
    links: [],
    properties,
    formulas: {},
  };
}

function makeQueryResult(records: BaseRecord[], view: BaseViewConfig): BaseQueryResult {
  return {
    definition: { views: [view] },
    view,
    columns: ['file.name'],
    columnDisplayNames: {},
    records,
    groups: [],
    totalCount: records.length,
  };
}

function setNativeInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('BaseGanttView & GanttTaskModal', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.restoreAllMocks();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    vi.spyOn(api, 'getNote').mockImplementation(async (notePath: string) => ({
      path: notePath,
      name: notePath.split('/').pop()?.replace(/\.md$/i, '') || notePath,
      rawContent: '',
      body: '# Body',
      frontmatter: {},
      properties: [],
      links: [],
      embeds: [],
      tags: [],
      headings: [],
      updatedAt: Date.now(),
    }));
    vi.spyOn(api, 'saveNote').mockResolvedValue({} as any);
    vi.spyOn(api, 'commitGit').mockResolvedValue({ committed: true });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('renders scheduled bars, warning SVG edge for negative offset, zoom switcher, unscheduled bar, and Undo', async () => {
    const recA = makeRecord('Projekte/Task A.md', {
      start: '2026-12-01',
      due: '2026-12-05',
      progress: 40,
      status: 'inWork',
    });
    const recB = makeRecord('Projekte/Task B.md', {
      start: '2026-12-03',
      due: '2026-12-07',
      progress: 100,
      status: 'done',
      gantt_links: [{ target: '[[Task A]]', type: 'FS', offset: -2 }],
    });
    const recUnscheduled = makeRecord('Projekte/Backlog Item.md', {
      status: 'Open',
    });

    const view: BaseViewConfig = {
      type: 'gantt',
      name: 'Projektplan',
      gantt: { zoom: 'day' },
    };

    const onUpdateConfig = vi.fn();
    const onSelectNote = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider>
          <BaseGanttView
            queryResult={makeQueryResult([recA, recB, recUnscheduled], view)}
            view={view}
            onSelectNote={onSelectNote}
            onUpdateConfig={onUpdateConfig}
          />
        </I18nProvider>
      );
    });

    // Scheduled tasks appear
    expect(container.textContent).toContain('Task A');
    expect(container.textContent).toContain('Task B');

    // Negative offset warning badge rendered on SVG edge
    expect(container.querySelector('.gantt-edge-warning-text')?.textContent).toBe('-2d');

    // Zoom switcher persists zoom change
    const zoomButtons = Array.from(container.querySelectorAll('.gantt-zoom-switcher button')) as HTMLButtonElement[];
    expect(zoomButtons.length).toBe(3);
    await act(async () => {
      zoomButtons[1].click(); // week
    });
    expect(onUpdateConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        gantt: expect.objectContaining({ zoom: 'week' }),
      })
    );

    // Cascade toggle works
    const cascadeBtn = container.querySelector('.gantt-cascade-toggle') as HTMLButtonElement;
    expect(cascadeBtn.className).not.toContain('active');
    await act(async () => {
      cascadeBtn.click();
    });
    expect(cascadeBtn.className).toContain('active');

    // Undo button starts disabled
    const undoBtn = container.querySelector('.gantt-undo-btn') as HTMLButtonElement;
    expect(undoBtn.disabled).toBe(true);

    // Bottom unscheduled bar is removed
    expect(container.querySelector('.gantt-unscheduled-bar')).toBeNull();

    // Right-clicking in the empty timeline area opens the insertable elements menu
    const timelineScroll = container.querySelector('.gantt-timeline-scroll') as HTMLElement;
    expect(timelineScroll).toBeTruthy();
    await act(async () => {
      timelineScroll.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 160 })
      );
    });
    expect(document.querySelector('.gantt-insert-menu')).toBeTruthy();
    expect(document.querySelector('[data-gantt-insert-path="Projekte/Backlog Item.md"]')).toBeTruthy();

    // Close menu via Escape, then open via the "+" button next to "Task" header
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.querySelector('.gantt-insert-menu')).toBeNull();

    const addTaskBtn = container.querySelector('.gantt-add-task-btn') as HTMLButtonElement;
    expect(addTaskBtn).toBeTruthy();
    await act(async () => {
      addTaskBtn.click();
    });

    const insertItemBtn = document.querySelector(
      '[data-gantt-insert-path="Projekte/Backlog Item.md"]'
    ) as HTMLButtonElement;
    expect(insertItemBtn).toBeTruthy();
    await act(async () => {
      insertItemBtn.click();
    });

    expect(api.saveNote).toHaveBeenCalled();

    // Undo button is now enabled; clicking it restores previous frontmatter
    expect(undoBtn.disabled).toBe(false);
    const callsBeforeUndo = (api.saveNote as any).mock.calls.length;
    await act(async () => {
      undoBtn.click();
    });
    expect((api.saveNote as any).mock.calls.length).toBeGreaterThan(callsBeforeUndo);
  });

  it('GanttTaskModal strictly filters predecessors (no self, no cycle descendants), computes duration, and syncs 100% progress to Done status', async () => {
    const recA = makeRecord('Task A.md', {
      start: '2026-12-01',
      due: '2026-12-03',
      progress: 50,
      status: 'inWork',
    });
    const recB = makeRecord('Task B.md', {
      start: '2026-12-04',
      due: '2026-12-05', // duration = 1 day
      progress: 40,
      status: 'inWork',
      gantt_links: [{ target: '[[Task A]]', type: 'FS', offset: 1 }],
    });
    const recC = makeRecord('Task C.md', {
      start: '2026-12-06',
      due: '2026-12-08',
      progress: 0,
      status: 'Open',
      gantt_links: [{ target: '[[Task B]]', type: 'FS', offset: 1 }],
    });

    const allGanttTasks = [
      { path: 'Task A.md', start: '2026-12-01', due: '2026-12-03', gantt_links: [] },
      {
        path: 'Task B.md',
        start: '2026-12-04',
        due: '2026-12-05',
        gantt_links: [{ target: '[[Task A]]', type: 'FS' as const, offset: 1 }],
      },
      {
        path: 'Task C.md',
        start: '2026-12-06',
        due: '2026-12-08',
        gantt_links: [{ target: '[[Task B]]', type: 'FS' as const, offset: 1 }],
      },
    ];

    const onSave = vi.fn();
    const onClose = vi.fn();
    const onOpenNote = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider>
          <GanttTaskModal
            isOpen={true}
            onClose={onClose}
            record={recB}
            filteredRecords={[recA, recB, recC]}
            initialStart="2026-12-04"
            initialDue="2026-12-05"
            initialProgress={40}
            initialStatus="inWork"
            initialLinks={[{ target: '[[Task A]]', type: 'FS', offset: 1 }]}
            allGanttTasks={allGanttTasks}
            onSave={onSave}
            onOpenNote={onOpenNote}
          />
        </I18nProvider>
      );
    });

    // 1. Duration is calculated as 1 day (2026-12-04 to 2026-12-05)
    const dateAndNumInputs = Array.from(
      container.querySelectorAll('.gantt-modal-dates-grid input')
    ) as HTMLInputElement[];
    const dueInput = dateAndNumInputs[1];
    const durationInput = dateAndNumInputs[2];
    expect(durationInput.value).toBe('1');

    // Changing duration to 4 automatically updates due to 2026-12-08
    await act(async () => {
      setNativeInputValue(durationInput, '4');
    });
    expect(dueInput.value).toBe('2026-12-08');

    // 2. Predecessor combobox strictly excludes self (Task B) and cycle descendant (Task C)
    const comboInput = container.querySelector('input[role="combobox"]') as HTMLInputElement;
    expect(comboInput).toBeTruthy();
    await act(async () => {
      comboInput.focus();
      comboInput.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    const optionEls = Array.from(document.querySelectorAll('[role="option"]'));
    const optionTexts = optionEls.map((el) => el.textContent || '');
    expect(optionTexts.some((txt) => txt.includes('Task A'))).toBe(true);
    expect(optionTexts.some((txt) => txt.includes('Task B'))).toBe(false);
    expect(optionTexts.some((txt) => txt.includes('Task C'))).toBe(false);

    // 3. Setting progress to 100% triggers status sync to default Done keyword ('erledigt')
    const progressNum = container.querySelector('.gantt-modal-progress-controls input[type="number"]') as HTMLInputElement;
    await act(async () => {
      setNativeInputValue(progressNum, '100');
    });

    const form = container.querySelector('#gantt-task-modal-form') as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        path: 'Task B.md',
        start: '2026-12-04',
        due: '2026-12-08',
        progress: 100,
        status: 'erledigt',
      })
    );
  });

  it('opens unified modal on bar click to change shared cardColor, remove from Gantt, reorder rows, and hides sidebar by default on mobile', async () => {
    const recA = makeRecord('Projekte/Task A.md', {
      start: '2026-12-01',
      due: '2026-12-05',
      progress: 50,
      status: 'inWork',
    });
    const recB = makeRecord('Projekte/Task B.md', {
      start: '2026-12-06',
      due: '2026-12-09',
      progress: 20,
      status: 'Open',
    });

    const view: BaseViewConfig = {
      type: 'gantt',
      name: 'Projektplan',
      gantt: { zoom: 'day' },
    };

    const onUpdateConfig = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider>
          <BaseGanttView
            queryResult={makeQueryResult([recA, recB], view)}
            view={view}
            onSelectNote={vi.fn()}
            onUpdateConfig={onUpdateConfig}
          />
        </I18nProvider>
      );
    });

    // 1. Right-clicking a bar no longer opens a separate color popup
    const barEl = container.querySelector('[data-gantt-path="Projekte/Task A.md"]') as HTMLElement;
    expect(barEl).toBeTruthy();
    await act(async () => {
      barEl.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 140 }));
    });
    expect(document.querySelector('.gantt-bar-context-menu')).toBeNull();

    // 2. Clicking the sidebar row opens the unified GanttTaskModal with color picker & Remove from Gantt
    const sidebarRows = Array.from(container.querySelectorAll('.gantt-sidebar-row')) as HTMLElement[];
    expect(sidebarRows.length).toBe(2);
    await act(async () => {
      sidebarRows[0].click();
    });

    const orangeOption = container.querySelector('[data-gantt-color-option="orange"]') as HTMLButtonElement;
    expect(orangeOption).toBeTruthy();
    await act(async () => {
      orangeOption.click();
    });

    const form = container.querySelector('#gantt-task-modal-form') as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(barEl.className).toContain('gantt-bar-color-orange');
    expect(api.saveNote).toHaveBeenCalledWith(
      expect.objectContaining({
        path: 'Projekte/Task A.md',
        properties: expect.arrayContaining([
          expect.objectContaining({ key: 'cardColor', value: 'orange' }),
        ]),
      })
    );

    // 3. Reorder row down persists view.gantt.rowOrder
    const moveDownBtn = sidebarRows[0].querySelectorAll('.gantt-row-move-btn')[1] as HTMLButtonElement;
    await act(async () => {
      moveDownBtn.click();
    });
    expect(onUpdateConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        gantt: expect.objectContaining({
          rowOrder: ['Projekte/Task B.md', 'Projekte/Task A.md'],
        }),
      })
    );

    // 4. Open modal again and click "Remove from Gantt" -> removes bar without deleting note (and is undoable)
    const updatedRows = Array.from(container.querySelectorAll('.gantt-sidebar-row')) as HTMLElement[];
    await act(async () => {
      updatedRows[1].click(); // Task A
    });
    const removeBtn = container.querySelector('.gantt-modal-remove-btn') as HTMLButtonElement;
    expect(removeBtn).toBeTruthy();
    await act(async () => {
      removeBtn.click();
    });
    expect(container.querySelector('[data-gantt-path="Projekte/Task A.md"]')).toBeNull();

    // Undo brings Task A back
    const undoBtn = container.querySelector('.gantt-undo-btn') as HTMLButtonElement;
    await act(async () => {
      undoBtn.click();
    });
    expect(container.querySelector('[data-gantt-path="Projekte/Task A.md"]')).toBeTruthy();

    // 5. Mobile viewport (< 768px): left sidebar is hidden by default and toggled via toolbar button
    const origInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { value: 400, configurable: true, writable: true });
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
    });

    expect(container.querySelector('.gantt-sidebar')).toBeNull();
    const toggleSidebarBtn = container.querySelector('.gantt-mobile-sidebar-toggle') as HTMLButtonElement;
    expect(toggleSidebarBtn).toBeTruthy();
    await act(async () => {
      toggleSidebarBtn.click();
    });
    expect(container.querySelector('.gantt-sidebar.is-mobile-drawer')).toBeTruthy();

    Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true, writable: true });
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
    });
  });
});
