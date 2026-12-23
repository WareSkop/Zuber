### Added
- **Knowledge Graph 3-Way Link/Tag Mode:** Replaced the boolean tag toggle with a persistent 3-way segmented control (`Wiki-Links only`, `Both`, `Tags only`) with dynamic mode-aware degree/orphan recalculation and negative meta-tag filters (`-#todo`, `-tag:#inbox`).
- **Knowledge Graph Barnes-Hut Physics & Orphan Ring:** Extracted graph physics into `src/utils/graphPhysics.ts` with a 2D Barnes-Hut quadtree ($\theta = 0.75$) for $O(N \log N)$ global cluster repulsion, adaptive hub-damped springs, an outer ring for orphaned notes (`degree === 0`), and an optional top-level folder gravity toggle (`Group by folder`).
- **Automatic Cluster Coloring & Distinct Tag Nodes:** Added `Auto-color clusters` (enabled by default, with manual color rules taking precedence) and diamond-shaped `#Tag` hub rendering.

### Improved
- **Knowledge Graph Visual Clarity & Startup Layout:** Added synchronous headless warmup pre-layout (up to 150 ticks / 250 ms) before the first frame, simulated annealing down to `alphaMin = 0.005` (0 % idle CPU), and length-based dimming for long cross-cluster edges.
