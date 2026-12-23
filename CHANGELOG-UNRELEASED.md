### Added
- **Knowledge Graph 3-Way Link/Tag Mode:** Replaced the boolean tag toggle with a persistent 3-way segmented control (`Wiki-Links only`, `Both`, `Tags only`) with dynamic mode-aware degree/orphan recalculation and negative meta-tag filters (`-#todo`, `-tag:#inbox`).
- **Knowledge Graph Barnes-Hut Physics & Orphan Ring:** Extracted graph physics into `src/utils/graphPhysics.ts` with a 2D Barnes-Hut quadtree ($\theta = 0.75$) for $O(N \log N)$ global cluster repulsion, adaptive hub-damped springs, an outer ring for orphaned notes (`degree === 0`), and an optional top-level folder gravity toggle (`Group by folder`).
- **Automatic Cluster Coloring & Distinct Tag Nodes:** Added `Auto-color clusters` (enabled by default, with manual color rules taking precedence) and diamond-shaped `#Tag` hub rendering.
- **Right-Click Transitive Subgraph Spotlight:** Right-clicking any node in the Knowledge Graph pins its entire transitively connected component (`getConnectedSubgraph` BFS across all hops) with a `2.5 px` accent ring on the root node and dims all unrelated nodes/edges; left-clicking empty space, right-clicking empty space, or pressing `Escape` restores the normal view.

### Improved
- **Knowledge Graph Visual Clarity & Startup Layout:** Added synchronous headless warmup pre-layout (up to 150 ticks / 250 ms) before the first frame, simulated annealing down to `alphaMin = 0.005` (0 % idle CPU), and length-based dimming for long cross-cluster edges.
- **Collision-Free Island Packing, Sub-Community Separation & Label Culling:** Upgraded Knowledge Graph layout to isolated per-component warmup with 18-iteration Label Propagation sub-community separation (sector pre-placement, community-weighted springs, centroid repulsion, and hard node collision resolution), collision-free circle packing (`islandGap = 42`) with stable per-island `homeCenter` live physics, and prioritized `measureText` label collision culling with 28-character truncation.

### Fixed
- **Knowledge Graph Drag-Ratchet & Orphan Ring Expansion:** Fixed an issue where dragging a node inflated its island's live bounding radius and permanently pushed the island outward while endlessly expanding the orphan ring. Dragged nodes are now excluded from island radius inflation, islands smoothly follow dragged nodes back toward the center while yielding cleanly, and cluster/orphan spacing is more compact.
