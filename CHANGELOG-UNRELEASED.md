### Added
- **1-Click GitHub Codespaces Live Demo (`.devcontainer/devcontainer.json`, `README.md`, `docs/wiki/`):** Added a GitHub Codespaces devcontainer configuration using `ghcr.io/wareskop/zuber:latest` with pre-seeded demo vault, port `3443` auto-preview, and demo password `welcome`, along with "Open in GitHub Codespaces" badges and quick-start instructions in `README.md` and the GitHub Wiki.

### Changed
- **GitHub Codespaces Live Demo Auto-Open (`.devcontainer/devcontainer.json`):** Changed `portsAttributes["3443"].onAutoForward` from `"openPreview"` to `"openBrowser"` so launching the Codespaces demo automatically opens Zuber in a full browser tab.

### Fixed
- **Wiki-Links & Inline Widgets Overlapping Preceding Text in Live-Preview Bullet Lists (`styles.css`):** Reset `text-indent: 0` on direct children of `.cm-line.cm-lp-bullet-line` (`.cm-line.cm-lp-bullet-line > *`) so `inline-block` widgets like `[[Target|Alias]]` Wiki-Links and tags no longer inherit the hanging `-1.1em` list indent and overlap the preceding word.
- **Markdown Table Cell Edits Lost on Cell Switch (`LivePreviewEditor.tsx`):** Fixed `TableWidget` overwriting `activeEditKey` before the previous cell's `blur` handler could commit its value. Clicking another cell, a link, sort button, context menu action, or `+ Zeile`/`+ Spalte` bar now commits the active cell's edited value first before activating the new cell or running the table action.
