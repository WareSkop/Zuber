### Fixed
- **Wiki-Links & Inline Widgets Overlapping Preceding Text in Live-Preview Bullet Lists (`styles.css`):** Reset `text-indent: 0` on direct children of `.cm-line.cm-lp-bullet-line` (`.cm-line.cm-lp-bullet-line > *`) so `inline-block` widgets like `[[Target|Alias]]` Wiki-Links and tags no longer inherit the hanging `-1.1em` list indent and overlap the preceding word.
