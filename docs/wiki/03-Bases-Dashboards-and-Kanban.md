# 3. Bases, Dashboards, Kanban & Gantt

Zuber includes native support for **Obsidian Bases (`.base`)**—turning folders, tags, and YAML frontmatter properties across your Markdown notes into live **Tables**, **Card Grids**, **1D Kanban Boards**, **2D Swimlane Matrices**, and **Interactive Gantt Charts**.

---

## 1. Creating a `.base` Database

Click the **New Base** icon (`Database`) in the File Sidebar header, right-click any folder → **New Base**, or run **Vault: Create New Base** from the Command Palette (`Ctrl+P`).

A `.base` file is plain-text YAML stored in your vault:

```yaml
filters:
  and:
    - file.ext == "md"
    - file.inFolder("Projects")
views:
  - type: board
    name: "Project Board"
    groupBy:
      property: status
      columns:
        - Open
        - In Progress
        - Review
        - Done
    columnLimit: 10
    order:
      - file.name
      - tags
      - prio
```

You can switch between the **Visual View** and **YAML Source** at any time using the `[ View | Source ]` toggle in the Base Toolbar.

---

## 2. Table & Card Views with Visual Filters

- **Table View (`type: table`):** Resize columns by dragging column borders, reorder columns via drag & drop, click column headers to sort, and **edit frontmatter properties inline** (text, numbers, checkboxes) with automatic write-back to the underlying `.md` note.
- **Cards View (`type: cards`):** Displays notes as responsive cards with configurable properties, folder pills, and tags.
- **Visual Filter Builder:** Click **Filter** in the Base Toolbar to add rules using `file.inFolder`, `file.hasTag`, `file.hasLink`, `file.name`, `file.ext`, or any frontmatter property (`==`, `!=`, `contains`, `startsWith`, `matches` / `!matches` Regex, `>`, `<`, `isEmpty`, `!isEmpty`). Active rules appear as dismissible **Filter Chips** below the toolbar.

![Base Table View with Visual Filter Chips](images/10-base-table-filters.png)

---

## 3. 1D Kanban Boards

Switch a view to `type: board` (or create a Board view via **+ View**) to group notes into columns by any frontmatter property (default: `status`):

- **Zero-Latency Drag & Drop:** Dragging a card to another column updates the UI immediately and persists the new property value to the note's YAML frontmatter via `api.saveNote()`.
- **Add Card (`+`):** Clicking `+` in any column header opens the **New Note** dialog with the target folder (derived from active `file.inFolder` filters) and column property pre-filled.
- **Per-Column Sorting (`⇅`):** Sort individual columns by Name (`file.name`), Creation Date (`file.ctime`), or any visible card property (`A–Z` / `Z–A`), persisted per column in YAML.
- **Pagination (`columnLimit`):** Long columns show the top N cards (default `10`) with a **Show more / Show fewer** toggle.

![1D Kanban Board](images/07-kanban-1d.png)

---

## 4. 2D Kanban Boards with Swimlanes

For multi-dimensional workflows (such as tracking **Status × Priority**), enable **Swimlanes** in **Configure Board**:

- **Unified Column Blocks:** Each swimlane row renders a collapsible header (`▼` / `▶`, persisted in YAML) and a row of column cells (`STATUS: Open`, `STATUS: In Progress`, etc.). Notes without a swimlane value automatically appear in an **Unassigned** catch-all lane.
- **Dual-Property Drag & Drop:** Dropping a card into a `(Column × Swimlane)` cell updates **both** frontmatter properties atomically in a single save.
- **Contextual `+` Creation:** Clicking `+` inside a swimlane cell pre-fills both the column property and the swimlane property on the newly created note.

![2D Kanban Board with Swimlanes](images/08-kanban-2d-swimlanes.png)

---

## 5. Configuring Columns, Swimlanes & Card Properties

Click the **Board** settings button (`⚙`) in the Base Toolbar to open the two-column **Configure Board** modal:

- **Left Column:** Choose the `Group by` property, add/rename/reorder/delete columns, and set the per-column card limit.
- **Right Column:** Select a `Swimlanes by` property (auto-suggesting existing vault values), manage swimlane order, and check/reorder which **Card Properties** (`tags`, `prio`, `file.folder`, deadlines, etc.) appear on each card.

![Configure Board Modal](images/09-kanban-configure-modal.png)

---

## 6. Interactive Gantt Charts (`type: gantt`)

Switch any `.base` view to **Gantt** (`type: gantt`) or create a new Gantt view via **+ View** to plan and schedule the filtered notes of your database on an interactive timeline—100% offline-capable and stored purely in YAML frontmatter.

![Interactive Gantt Timeline](images/31-gantt-timeline.png)

### 6.1 Frontmatter Model (`start`, `due`, `progress`, `cardColor`, `gantt_links`)

Every scheduled task in a Gantt view is just a regular Markdown note with standard YAML frontmatter:

```yaml
---
start: 2026-12-05
due: 2026-12-10
progress: 40
status: inWork
cardColor: orange
gantt_links:
  - target: "[[Backend API]]"
    type: FS
    offset: -2
---
```

- **Timezone-Free Calendar Dates (`YYYY-MM-DD`):** Duration is calculated strictly in calendar days (`due - start`, excluding the start day). A task with `start == due` (`duration = 0`) is rendered as a **Milestone diamond**.
- **Structured `gantt_links`:** Supports multiple predecessors per note with Finish-to-Start (`FS`, default offset `+1d`) and Start-to-Start (`SS`, default offset `0d`), including negative offsets (e.g., `-2d` for overlapping tasks, highlighted in orange with a `-2d` badge on the dependency arrow).
- **Protected in Properties & Auto-Refactored:** The visual Properties Editor displays `gantt_links` as a compact read-only badge so editing other properties never corrupts them. Renaming or moving a linked note automatically updates all `gantt_links[].target` references vault-wide.

### 6.2 Scheduling: Normal Drag vs. Cascade (`Ctrl` / Cascade Toggle)

- **Normal Drag / Resize (`Cascade: Off`):** Moves or resizes only the dragged bar. All successors stay on their current dates, while affected `gantt_links[].offset` values (including negative overlaps like `-2`) are automatically recalculated and saved back to frontmatter.
- **Cascade Drag / Resize (`Ctrl + Drag` or `Cascade: On`):** Computes a real-time **live ghost preview** across all reachable successors (both forward and backward) using the strict `max()` rule across multiple predecessors while preserving each successor's duration and safely blocking cycles. Releasing saves all affected notes sequentially and creates a single bundled Git commit (`auto: gantt cascade shift`).
- **Multi-File Undo (`↶ Undo` / `Ctrl+Z`):** Every drag, resize, link edit, modal save, or removal pushes a snapshot onto a 20-step undo stack that restores all affected files at once.

### 6.3 Adding, Reordering & Removing Tasks

- **Insert Unscheduled Notes:** Click the **`+` button** (with unscheduled count badge) right next to the **TASK** header—or **right-click anywhere in the empty timeline area** (which automatically picks the clicked date as the start date)—to schedule unscheduled notes from the filtered `.base` view.
- **Reorder Rows:** Drag tasks vertically via the grip handle in the left task column (or use the `▲` / `▼` buttons). The custom order is persisted in `view.gantt.rowOrder`.
- **Unified Task Modal (`GanttTaskModal` / Mobile `<BottomSheet>`):** Click a bar or task row to edit everything in one place: **Start/Due/Duration**, **Shift successors (Cascade)**, **Progress (`0–100%`)**, shared **Kanban `cardColor`** (`default`, `red`, `green`, `yellow`, `blue`, `orange`—always synced with Kanban cards), **filtered cycle-free Predecessors**, **Open Note ↗**, and **Remove from Gantt** (clears `start`/`due` without deleting the `.md` file).

![Unified Gantt Task Modal](images/32-gantt-task-modal.png)

### 6.4 Bidirectional `status` ↔ `progress` Synchronization

Under **Settings → Editor & Files → Gantt & Progress** (`zuber_gantt_settings`), you can configure:
- **"Done" status keywords** (default: `erledigt`, `fertig`, `done`, matched case-insensitively)
- **Fallback status when reopening** (default: `inWork`)

Setting `progress` to `100%` automatically marks `status` as done; lowering `progress` below `100%` reopens it to the fallback status. Dragging a card into a "Done" column on a Kanban board sets `progress: 100` atomically, and dragging it back out lowers `progress` from `100` to `90` to prevent ping-pong loops.

### 6.5 Smartphone & Touch Ergonomics

- **Full-Width Mobile Timeline:** On viewports `< 768px`, the left task column is hidden by default so the timeline uses 100% of the screen width. Tap the **Sidebar Toggle** button in the Gantt toolbar to slide it open as a drawer, or tap `+` directly in the toolbar to schedule notes.
- **Active-Bar Touch Lock:** Tap a bar once to activate it—an active bar and its enlarged (`40×40px` hitbox) connection handles lock touch gestures (`touch-action: none` + pointer capture) so dragging or linking never scrolls the screen accidentally. Tap anywhere outside to deselect for smooth scrolling, or tap the active bar again to open the `<BottomSheet>` editor.

![Mobile Gantt Timeline](images/33-mobile-gantt-view.png)

---

## 7. Embedding Live Dashboards (`![[Name.base]]`)

Embed any `.base` file directly inside a Markdown note:

```markdown
![[Project-Board.base]]
![[Project-Board.base#Priority Matrix]]
![[Gantt-Roadmap.base]]
```

Embedded Bases are interactive in both **Live-Preview** and **Reading** modes, complete with view switcher pills, clickable cards, and interactive Gantt timelines. You can also write inline ```` ```base ```` YAML code blocks inside any Markdown note.
