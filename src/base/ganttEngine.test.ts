import { describe, it, expect } from 'vitest';
import {
  parseCalendarDate,
  formatCalendarDate,
  diffDays,
  addDays,
  durationDays,
  calculateLinkStart,
  computeCascadeShift,
  recalculateOffsetsAfterSingleMove,
  getReachableDescendants,
  type GanttTaskInput,
} from './ganttEngine';
import { parseBaseYaml, stringifyBaseYaml } from './baseConfig';

describe('Gantt Engine – Calendar Arithmetic & Link Calculations', () => {
  it('calculates timezone-free calendar days including DST transitions and leap years', () => {
    expect(parseCalendarDate('2026-02-30')).toBeNull();
    expect(parseCalendarDate('2024-02-29')).not.toBeNull();
    expect(formatCalendarDate(parseCalendarDate('2026-12-04')!)).toBe('2026-12-04');

    // Across EU spring/autumn DST boundaries (no ±1 day drift)
    expect(diffDays('2026-03-28', '2026-03-30')).toBe(2);
    expect(addDays('2026-03-28', 2)).toBe('2026-03-30');
    expect(diffDays('2026-10-24', '2026-10-26')).toBe(2);
    expect(addDays('2026-10-24', 2)).toBe('2026-10-26');
  });

  it('computes durationDays excluding the start day and clamps milestones to >= 0', () => {
    expect(durationDays('2026-12-04', '2026-12-05')).toBe(1);
    expect(durationDays('2026-12-04', '2026-12-04')).toBe(0);
    expect(durationDays('2026-12-08', '2026-12-04')).toBe(0);
  });

  it('calculates link start dates for FS (+1), SS (0), and negative offsets (-2)', () => {
    const pred = { start: '2026-12-01', due: '2026-12-05' };

    expect(calculateLinkStart(pred, { type: 'FS', offset: 1 })).toBe('2026-12-06');
    expect(calculateLinkStart(pred, { type: 'FS', offset: 0 })).toBe('2026-12-05');
    expect(calculateLinkStart(pred, { type: 'FS', offset: -2 })).toBe('2026-12-03');

    expect(calculateLinkStart(pred, { type: 'SS', offset: 0 })).toBe('2026-12-01');
    expect(calculateLinkStart(pred, { type: 'SS', offset: 2 })).toBe('2026-12-03');
    expect(calculateLinkStart(pred, { type: 'SS', offset: -2 })).toBe('2026-11-29');
  });
});

describe('Gantt Engine – Cascade Shift (Ctrl + Drag / Resize)', () => {
  it('applies strict max() rule across multiple predecessors for forward and backward shifts', () => {
    // Prompt example:
    // Predecessor A -> candidate 2026-12-01 (due 2026-11-30 + FS 1)
    // Predecessor B -> candidate 2026-12-07 (due 2026-12-06 + FS 1)
    // Task N starts at 2026-12-07 with duration 3 (due 2026-12-10)
    const baseTasks: GanttTaskInput[] = [
      { path: 'Projekte/A.md', start: '2026-11-28', due: '2026-11-30' },
      { path: 'Projekte/B.md', start: '2026-12-04', due: '2026-12-06' },
      {
        path: 'Projekte/N.md',
        start: '2026-12-07',
        due: '2026-12-10',
        gantt_links: [
          { target: '[[A]]', type: 'FS', offset: 1 },
          { target: 'Projekte/B.md', type: 'FS', offset: 1 },
        ],
      },
    ];

    // 1. Move A forward so candidate becomes 2026-12-03 (< B's 2026-12-07) -> N stays at 2026-12-07!
    const res1 = computeCascadeShift('Projekte/A.md', '2026-11-30', '2026-12-02', baseTasks);
    expect(res1.hasCycle).toBe(false);
    expect(res1.updates).toEqual([
      { path: 'Projekte/A.md', start: '2026-11-30', due: '2026-12-02' },
    ]);

    // 2. Move A further forward so candidate becomes 2026-12-10 (> B's 2026-12-07) -> N moves to 2026-12-10..2026-12-13!
    const res2 = computeCascadeShift('Projekte/A.md', '2026-12-07', '2026-12-09', baseTasks);
    expect(res2.hasCycle).toBe(false);
    expect(res2.updates).toEqual([
      { path: 'Projekte/A.md', start: '2026-12-07', due: '2026-12-09' },
      { path: 'Projekte/N.md', start: '2026-12-10', due: '2026-12-13' },
    ]);

    // 3. Backward cascade: A is currently driving N at 2026-12-10; move A back to 2026-12-01..2026-12-03
    //    -> A delivers 2026-12-04, B still delivers 2026-12-07 -> N moves back to max(04, 07) = 2026-12-07!
    const tasksAfterPush: GanttTaskInput[] = [
      { path: 'Projekte/A.md', start: '2026-12-07', due: '2026-12-09' },
      { path: 'Projekte/B.md', start: '2026-12-04', due: '2026-12-06' },
      {
        path: 'Projekte/N.md',
        start: '2026-12-10',
        due: '2026-12-13',
        gantt_links: [
          { target: '[[A]]', type: 'FS', offset: 1 },
          { target: 'Projekte/B.md', type: 'FS', offset: 1 },
        ],
      },
    ];
    const res3 = computeCascadeShift('Projekte/A.md', '2026-12-01', '2026-12-03', tasksAfterPush);
    expect(res3.hasCycle).toBe(false);
    expect(res3.updates).toEqual([
      { path: 'Projekte/A.md', start: '2026-12-01', due: '2026-12-03' },
      { path: 'Projekte/N.md', start: '2026-12-07', due: '2026-12-10' },
    ]);
  });

  it('cascades through multi-hop diamond graphs in topological order and preserves durations', () => {
    const tasks: GanttTaskInput[] = [
      { path: 'A.md', start: '2026-12-01', due: '2026-12-02' },
      {
        path: 'B.md',
        start: '2026-12-03',
        due: '2026-12-05', // duration 2
        gantt_links: [{ target: '[[A]]', type: 'FS', offset: 1 }],
      },
      {
        path: 'C.md',
        start: '2026-12-01',
        due: '2026-12-02', // duration 1
        gantt_links: [{ target: '[[A]]', type: 'SS', offset: 0 }],
      },
      {
        path: 'D.md',
        start: '2026-12-06',
        due: '2026-12-08', // duration 2
        gantt_links: [
          { target: '[[B]]', type: 'FS', offset: 1 },
          { target: '[[C]]', type: 'FS', offset: 1 },
        ],
      },
    ];

    const res = computeCascadeShift('A.md', '2026-12-05', '2026-12-06', tasks);
    expect(res.hasCycle).toBe(false);
    const byPath = new Map(res.updates.map((u) => [u.path, u]));
    expect(byPath.get('A.md')).toEqual({ path: 'A.md', start: '2026-12-05', due: '2026-12-06' });
    expect(byPath.get('B.md')).toEqual({ path: 'B.md', start: '2026-12-07', due: '2026-12-09' });
    expect(byPath.get('C.md')).toEqual({ path: 'C.md', start: '2026-12-05', due: '2026-12-06' });
    expect(byPath.get('D.md')).toEqual({ path: 'D.md', start: '2026-12-10', due: '2026-12-12' });
  });

  it('detects dependency cycles cleanly without infinite loops and reports a warning', () => {
    const cyclicTasks: GanttTaskInput[] = [
      {
        path: 'A.md',
        start: '2026-12-01',
        due: '2026-12-02',
        gantt_links: [{ target: '[[C]]', type: 'FS', offset: 1 }],
      },
      {
        path: 'B.md',
        start: '2026-12-03',
        due: '2026-12-04',
        gantt_links: [{ target: '[[A]]', type: 'FS', offset: 1 }],
      },
      {
        path: 'C.md',
        start: '2026-12-05',
        due: '2026-12-06',
        gantt_links: [{ target: '[[B]]', type: 'FS', offset: 1 }],
      },
    ];

    const res = computeCascadeShift('A.md', '2026-12-02', '2026-12-03', cyclicTasks);
    expect(res.hasCycle).toBe(true);
    expect(res.warnings.length).toBeGreaterThan(0);

    const descendants = getReachableDescendants('A.md', cyclicTasks);
    expect(descendants.has('B.md')).toBe(true);
    expect(descendants.has('C.md')).toBe(true);
    expect(descendants.has('A.md')).toBe(false);
  });
});

describe('Gantt Engine – Single Move Offset Recalculation (Normal Drag without Ctrl)', () => {
  it('updates outgoing FS offset to -2 without moving successor B', () => {
    const tasks: GanttTaskInput[] = [
      { path: 'X.md', start: '2026-12-01', due: '2026-12-05' },
      {
        path: 'B.md',
        start: '2026-12-06',
        due: '2026-12-08',
        gantt_links: [{ target: '[[X]]', type: 'FS', offset: 1 }],
      },
    ];

    // Move X forward to 2026-12-04..2026-12-08 without Ctrl -> B stays at 2026-12-06, offset becomes -2
    const updates = recalculateOffsetsAfterSingleMove('X.md', '2026-12-04', '2026-12-08', tasks);
    const byPath = new Map(updates.map((u) => [u.path, u]));

    expect(byPath.get('X.md')).toEqual({
      path: 'X.md',
      start: '2026-12-04',
      due: '2026-12-08',
    });

    const bUpdate = byPath.get('B.md');
    expect(bUpdate).toBeDefined();
    expect(bUpdate?.start).toBeUndefined();
    expect(bUpdate?.due).toBeUndefined();
    expect(bUpdate?.gantt_links).toEqual([{ target: '[[X]]', type: 'FS', offset: -2 }]);
  });

  it('recalculates both incoming (A -> X) and outgoing (X -> B) FS and SS offsets', () => {
    const tasks: GanttTaskInput[] = [
      { path: 'A.md', start: '2026-12-01', due: '2026-12-05' },
      {
        path: 'X.md',
        start: '2026-12-06',
        due: '2026-12-08',
        gantt_links: [
          { target: '[[A]]', type: 'FS', offset: 1 },
          { target: '[[A]]', type: 'SS', offset: 5 },
        ],
      },
      {
        path: 'B.md',
        start: '2026-12-09',
        due: '2026-12-11',
        gantt_links: [
          { target: '[[X]]', type: 'FS', offset: 1 },
          { target: '[[X]]', type: 'SS', offset: 3 },
        ],
      },
    ];

    // Move X to 2026-12-03..2026-12-10
    const updates = recalculateOffsetsAfterSingleMove('X.md', '2026-12-03', '2026-12-10', tasks);
    const byPath = new Map(updates.map((u) => [u.path, u]));

    expect(byPath.get('X.md')).toEqual({
      path: 'X.md',
      start: '2026-12-03',
      due: '2026-12-10',
      gantt_links: [
        { target: '[[A]]', type: 'FS', offset: -2 }, // diffDays(2026-12-05, 2026-12-03) = -2
        { target: '[[A]]', type: 'SS', offset: 2 },  // diffDays(2026-12-01, 2026-12-03) = 2
      ],
    });

    expect(byPath.get('B.md')).toEqual({
      path: 'B.md',
      gantt_links: [
        { target: '[[X]]', type: 'FS', offset: -1 }, // diffDays(2026-12-10, 2026-12-09) = -1
        { target: '[[X]]', type: 'SS', offset: 6 },  // diffDays(2026-12-03, 2026-12-09) = 6
      ],
    });
  });
});

describe('BaseConfig – Gantt view type & zoom roundtrip', () => {
  it('parses and stringifies gantt view config with zoom level', () => {
    const raw = `views:
  - type: gantt
    name: Projektplan
    gantt:
      zoom: week
`;
    const parsed = parseBaseYaml(raw);
    expect(parsed.views).toHaveLength(1);
    expect(parsed.views[0].type).toBe('gantt');
    expect(parsed.views[0].name).toBe('Projektplan');
    expect(parsed.views[0].gantt).toEqual({ zoom: 'week' });

    const serialized = stringifyBaseYaml(parsed);
    const reparsed = parseBaseYaml(serialized);
    expect(reparsed.views[0].type).toBe('gantt');
    expect(reparsed.views[0].gantt).toEqual({ zoom: 'week' });
  });
});
