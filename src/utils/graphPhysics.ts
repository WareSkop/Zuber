import type { GraphData, GraphEdge, GraphNode } from '../../shared/types';

export type GraphLinkMode = 'links' | 'both' | 'tags';

export interface PhysicsNode extends GraphNode {
  x: number;
  y: number;
  vx: number;
  vy: number;
  pinned?: boolean;
  screenX?: number;
  screenY?: number;
  drawRadius?: number;
  communityId?: string;
  componentId?: number;
  homeX?: number;
  homeY?: number;
}

export interface ComponentIsland {
  id: number;
  nodeIds: string[];
  homeX: number;
  homeY: number;
  radius: number;
}

export interface PhysicsOptions {
  centerStrength: number;
  repelStrength: number;
  linkDistance: number;
  theta?: number;
  minDistSq?: number;
  groupByFolder?: boolean;
  folderStrength?: number;
  localMode?: boolean;
  activeNotePath?: string | null;
  islandGap?: number;
  islands?: ComponentIsland[];
}

export interface FilterGraphOptions {
  linkMode: GraphLinkMode;
  showUnresolved: boolean;
  showOrphans: boolean;
  filterQuery: string;
  localMode?: boolean;
  activeNotePath?: string | null;
}

export interface FilteredGraphResult {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface SubgraphResult {
  nodeIds: Set<string>;
  edgeIndices: Set<number>;
}

export const ALPHA_MIN = 0.005;
export const DEFAULT_ISLAND_GAP = 42;

/** Harmonious, high-contrast palette readable on both dark and light themes. */
export const CLUSTER_PALETTE = [
  '#3b82f6', // Blue
  '#10b981', // Emerald
  '#f59e0b', // Amber
  '#ec4899', // Pink
  '#8b5cf6', // Violet
  '#06b6d4', // Cyan
  '#f97316', // Orange
  '#84cc16', // Lime
  '#ef4444', // Red
  '#6366f1', // Indigo
  '#14b8a6', // Teal
  '#d946ef', // Fuchsia
] as const;

export function getNodePhysicsRadius(node: Pick<GraphNode, 'degree'>): number {
  return 3.0 + Math.log(1 + (node.degree || 0)) * 2.0;
}

export function computeScaledIslandGap(repelStrength: number, explicitGap?: number): number {
  if (explicitGap !== undefined) return explicitGap;
  const scale = Math.max(0.6, Math.min(2.0, repelStrength / 2400));
  return Math.round(DEFAULT_ISLAND_GAP * scale);
}

// ---------------------------------------------------------------------------
// 1. Dynamic Filtering, Negation & Degree Recalculation
// ---------------------------------------------------------------------------

interface ParsedFilter {
  positivePaths: string[];
  negativePaths: string[];
  positiveTags: string[];
  negativeTags: string[];
  positiveTexts: string[];
  negativeTexts: string[];
}

function normalizeTag(raw: string): string {
  return raw.trim().replace(/^#+/, '').toLowerCase();
}

function tagMatches(candidate: string, target: string): boolean {
  const c = normalizeTag(candidate);
  const t = normalizeTag(target);
  if (!t) return false;
  return c === t || c.startsWith(`${t}/`);
}

export function parseGraphFilterQuery(query: string): ParsedFilter {
  const result: ParsedFilter = {
    positivePaths: [],
    negativePaths: [],
    positiveTags: [],
    negativeTags: [],
    positiveTexts: [],
    negativeTexts: [],
  };

  const trimmed = query.trim();
  if (!trimmed) return result;

  const tokens = trimmed.split(/\s+/);
  for (const rawToken of tokens) {
    if (!rawToken) continue;
    const isNegated = rawToken.startsWith('-') && rawToken.length > 1;
    const token = isNegated ? rawToken.slice(1) : rawToken;
    const lower = token.toLowerCase();

    if (lower.startsWith('path:')) {
      const val = lower.slice(5).trim();
      if (!val) continue;
      if (isNegated) result.negativePaths.push(val);
      else result.positivePaths.push(val);
    } else if (lower.startsWith('tag:') || token.startsWith('#')) {
      const val = normalizeTag(lower.startsWith('tag:') ? token.slice(4) : token.slice(1));
      if (!val) continue;
      if (isNegated) result.negativeTags.push(val);
      else result.positiveTags.push(val);
    } else {
      if (isNegated) result.negativeTexts.push(lower);
      else result.positiveTexts.push(lower);
    }
  }

  return result;
}

/**
 * Filters nodes and edges according to the 3-way `linkMode`, search/negation query,
 * orphan setting, and local graph mode. Recalculates every node's `degree` strictly
 * from the active edges in the selected mode.
 */
export function filterGraphData(
  graphData: GraphData,
  options: FilterGraphOptions
): FilteredGraphResult {
  const {
    linkMode,
    showUnresolved,
    showOrphans,
    filterQuery,
    localMode = false,
    activeNotePath = null,
  } = options;

  const parsed = parseGraphFilterQuery(filterQuery);
  const hasPositiveFilter =
    parsed.positivePaths.length > 0 ||
    parsed.positiveTags.length > 0 ||
    parsed.positiveTexts.length > 0;

  // Step 1: Filter candidate nodes based on mode & query
  const candidateNodes: GraphNode[] = [];
  for (const n of graphData.nodes) {
    if (linkMode === 'links' && n.type === 'tag') continue;
    if (!showUnresolved && n.type === 'unresolved') continue;
    if (linkMode === 'tags' && n.type === 'unresolved') continue;

    if (parsed.negativeTags.length > 0) {
      if (n.type === 'tag') {
        const tagLabel = normalizeTag(n.label);
        if (parsed.negativeTags.some((nt) => tagMatches(tagLabel, nt))) {
          continue;
        }
      } else if (linkMode === 'links') {
        if (n.tags?.some((t) => parsed.negativeTags.some((nt) => tagMatches(t, nt)))) {
          continue;
        }
      }
    }

    const nodePath = (n.path || n.id).toLowerCase();
    const nodeLabel = n.label.toLowerCase();
    if (parsed.negativePaths.some((p) => nodePath.includes(p))) continue;
    if (parsed.negativeTexts.some((txt) => nodeLabel.includes(txt))) continue;

    if (hasPositiveFilter) {
      if (parsed.positivePaths.length > 0) {
        if (n.type !== 'tag' && !parsed.positivePaths.every((p) => nodePath.includes(p))) {
          continue;
        }
      }

      if (parsed.positiveTags.length > 0) {
        const matchesAllTags = parsed.positiveTags.every((pt) => {
          if (n.type === 'tag') return tagMatches(n.label, pt);
          return n.tags?.some((t) => tagMatches(t, pt)) ?? false;
        });
        if (!matchesAllTags) continue;
      }

      if (parsed.positiveTexts.length > 0) {
        if (!parsed.positiveTexts.every((txt) => nodeLabel.includes(txt))) {
          continue;
        }
      }
    }

    candidateNodes.push(n);
  }

  const candidateIds = new Set(candidateNodes.map((n) => n.id));

  // Step 2: Filter edges strictly by linkMode and remaining endpoints
  let activeEdges = graphData.edges.filter((e) => {
    if (linkMode === 'links' && e.type !== 'wikilink') return false;
    if (linkMode === 'tags' && e.type !== 'tag') return false;
    return candidateIds.has(e.source) && candidateIds.has(e.target);
  });

  // Step 3: Recalculate dynamic degree strictly from activeEdges
  const degreeMap = new Map<string, number>();
  for (const n of candidateNodes) {
    degreeMap.set(n.id, 0);
  }
  for (const e of activeEdges) {
    degreeMap.set(e.source, (degreeMap.get(e.source) ?? 0) + 1);
    degreeMap.set(e.target, (degreeMap.get(e.target) ?? 0) + 1);
  }

  // Step 4: Apply orphan filter (and drop disconnected tag nodes)
  let nodes = candidateNodes
    .map((n) => ({
      ...n,
      degree: degreeMap.get(n.id) ?? 0,
    }))
    .filter((n) => {
      if (n.type === 'tag' && n.degree === 0) return false;
      if (!showOrphans && n.degree === 0) {
        if (localMode && activeNotePath && n.id === activeNotePath) return true;
        return false;
      }
      return true;
    });

  // Step 5: Local graph mode (1-hop neighborhood around activeNotePath)
  if (localMode && activeNotePath) {
    const neighborIds = new Set<string>([activeNotePath]);
    for (const e of activeEdges) {
      if (e.source === activeNotePath) neighborIds.add(e.target);
      if (e.target === activeNotePath) neighborIds.add(e.source);
    }
    nodes = nodes.filter((n) => neighborIds.has(n.id));
    const allowed = new Set(nodes.map((n) => n.id));
    activeEdges = activeEdges.filter((e) => allowed.has(e.source) && allowed.has(e.target));

    const localDegrees = new Map<string, number>();
    for (const n of nodes) localDegrees.set(n.id, 0);
    for (const e of activeEdges) {
      localDegrees.set(e.source, (localDegrees.get(e.source) ?? 0) + 1);
      localDegrees.set(e.target, (localDegrees.get(e.target) ?? 0) + 1);
    }
    nodes = nodes.map((n) => ({ ...n, degree: localDegrees.get(n.id) ?? 0 }));
  } else {
    const finalIds = new Set(nodes.map((n) => n.id));
    activeEdges = activeEdges.filter((e) => finalIds.has(e.source) && finalIds.has(e.target));
  }

  return { nodes, edges: activeEdges };
}

// ---------------------------------------------------------------------------
// 2. Transitive Connected Subgraph BFS (Right-Click Network Spotlight)
// ---------------------------------------------------------------------------

/**
 * Undirected BFS from `startNodeId` across all active edges.
 * Returns all transitively reachable node IDs (1..N hops) and the indices
 * of all edges whose endpoints both belong to that reachable subgraph.
 */
export function getConnectedSubgraph(
  startNodeId: string,
  activeEdges: Array<{ source: string; target: string }>
): SubgraphResult {
  const nodeIds = new Set<string>([startNodeId]);
  const edgeIndices = new Set<number>();

  if (activeEdges.length === 0) {
    return { nodeIds, edgeIndices };
  }

  const adj = new Map<string, string[]>();
  for (const e of activeEdges) {
    let listS = adj.get(e.source);
    if (!listS) {
      listS = [];
      adj.set(e.source, listS);
    }
    listS.push(e.target);

    let listT = adj.get(e.target);
    if (!listT) {
      listT = [];
      adj.set(e.target, listT);
    }
    listT.push(e.source);
  }

  const queue: string[] = [startNodeId];
  let head = 0;
  while (head < queue.length) {
    const curr = queue[head++];
    const neighbors = adj.get(curr);
    if (!neighbors) continue;
    for (const nb of neighbors) {
      if (!nodeIds.has(nb)) {
        nodeIds.add(nb);
        queue.push(nb);
      }
    }
  }

  for (let i = 0; i < activeEdges.length; i++) {
    const e = activeEdges[i];
    if (nodeIds.has(e.source) && nodeIds.has(e.target)) {
      edgeIndices.add(i);
    }
  }

  return { nodeIds, edgeIndices };
}

// ---------------------------------------------------------------------------
// 3. Connected Components & Sub-Community Detection (Label Propagation)
// ---------------------------------------------------------------------------

function buildAdjacency(
  nodes: Array<{ id: string }>,
  edges: Array<{ source: string; target: string }>
): Map<string, string[]> {
  const adj = new Map<string, string[]>();
  for (const n of nodes) adj.set(n.id, []);
  for (const e of edges) {
    if (!adj.has(e.source) || !adj.has(e.target)) continue;
    adj.get(e.source)!.push(e.target);
    adj.get(e.target)!.push(e.source);
  }
  return adj;
}

export function findConnectedComponents(
  nodes: Array<{ id: string; degree?: number }>,
  edges: Array<{ source: string; target: string }>
): string[][] {
  const adj = buildAdjacency(nodes, edges);
  const visited = new Set<string>();
  const components: string[][] = [];

  for (const n of nodes) {
    if ((n.degree || 0) === 0 || visited.has(n.id)) continue;
    const comp: string[] = [];
    const queue: string[] = [n.id];
    visited.add(n.id);
    let head = 0;
    while (head < queue.length) {
      const curr = queue[head++];
      comp.push(curr);
      for (const nb of adj.get(curr) ?? []) {
        if (!visited.has(nb)) {
          visited.add(nb);
          queue.push(nb);
        }
      }
    }
    components.push(comp);
  }

  components.sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
  return components;
}

/**
 * Runs asynchronous deterministic Label Propagation (18 iterations) on a component
 * with > 8 nodes to identify tightly knit sub-communities.
 */
export function detectSubCommunities(
  componentNodeIds: string[],
  adj: Map<string, string[]>,
  componentPrefix: string,
  iterations = 18
): Map<string, string> {
  const result = new Map<string, string>();
  if (componentNodeIds.length <= 8) {
    const singleId = `${componentPrefix}:0`;
    for (const id of componentNodeIds) result.set(id, singleId);
    return result;
  }

  const labels = new Map<string, string>();
  for (const id of componentNodeIds) labels.set(id, id);

  for (let iter = 0; iter < iterations; iter++) {
    let changed = false;
    // Deterministic pseudo-random sweep order per iteration avoids directional/lexicographic snowballs
    const ordered = [...componentNodeIds].sort(
      (a, b) => hashString(`${a}#${iter}`) - hashString(`${b}#${iter}`)
    );

    for (const id of ordered) {
      const neighbors = adj.get(id);
      if (!neighbors || neighbors.length === 0) continue;

      const counts = new Map<string, number>();
      for (const nb of neighbors) {
        const lbl = labels.get(nb);
        if (!lbl) continue;
        counts.set(lbl, (counts.get(lbl) ?? 0) + 1);
      }

      const currentLabel = labels.get(id)!;
      let bestLabel = currentLabel;
      let bestCount = counts.get(currentLabel) ?? 0;
      let bestTie = hashString(`${currentLabel}@${id}`);

      for (const [lbl, cnt] of counts.entries()) {
        if (cnt > bestCount) {
          bestCount = cnt;
          bestLabel = lbl;
          bestTie = hashString(`${lbl}@${id}`);
        } else if (cnt === bestCount && cnt > 0) {
          const tie = hashString(`${lbl}@${id}`);
          if (tie < bestTie) {
            bestLabel = lbl;
            bestTie = tie;
          }
        }
      }

      if (bestLabel !== currentLabel) {
        labels.set(id, bestLabel);
        changed = true;
      }
    }
    if (!changed) break;
  }

  // Normalize community IDs deterministically
  const uniqueLabels = Array.from(new Set(labels.values())).sort();
  const labelIndex = new Map<string, number>();
  uniqueLabels.forEach((lbl, idx) => labelIndex.set(lbl, idx));

  for (const id of componentNodeIds) {
    const idx = labelIndex.get(labels.get(id)!) ?? 0;
    result.set(id, `${componentPrefix}:${idx}`);
  }
  return result;
}

// ---------------------------------------------------------------------------
// 4. Barnes-Hut 2D Quadtree for O(N log N) Repulsion (Community-Aware)
// ---------------------------------------------------------------------------

export interface QuadTreeNode {
  x: number;
  y: number;
  size: number;
  cx: number;
  cy: number;
  mass: number;
  bodyIndex: number;
  communityId: string | null; // non-null if all bodies in this quad share one communityId
  mixedCommunity: boolean;
  nw: QuadTreeNode | null;
  ne: QuadTreeNode | null;
  sw: QuadTreeNode | null;
  se: QuadTreeNode | null;
}

const MAX_QUAD_DEPTH = 24;
const MIN_QUAD_SIZE = 1e-3;

function createQuadNode(x: number, y: number, size: number): QuadTreeNode {
  return {
    x,
    y,
    size,
    cx: 0,
    cy: 0,
    mass: 0,
    bodyIndex: -1,
    communityId: null,
    mixedCommunity: false,
    nw: null,
    ne: null,
    sw: null,
    se: null,
  };
}

function isInternal(q: QuadTreeNode): boolean {
  return q.nw !== null || q.ne !== null || q.sw !== null || q.se !== null;
}

function insertBody(
  q: QuadTreeNode,
  bodyIdx: number,
  bx: number,
  by: number,
  commId: string | null,
  nodes: PhysicsNode[],
  depth: number
): void {
  if (q.mass === 0) {
    q.cx = bx;
    q.cy = by;
    q.mass = 1;
    q.bodyIndex = bodyIdx;
    q.communityId = commId;
    q.mixedCommunity = false;
    return;
  }

  const newMass = q.mass + 1;
  q.cx = (q.cx * q.mass + bx) / newMass;
  q.cy = (q.cy * q.mass + by) / newMass;
  q.mass = newMass;

  if (!q.mixedCommunity && q.communityId !== commId) {
    q.mixedCommunity = true;
    q.communityId = null;
  }

  if (depth >= MAX_QUAD_DEPTH || q.size <= MIN_QUAD_SIZE) {
    q.bodyIndex = -1;
    return;
  }

  const half = q.size * 0.5;
  const midX = q.x + half;
  const midY = q.y + half;

  const insertIntoChild = (idx: number, px: number, py: number, cId: string | null) => {
    const east = px >= midX;
    const south = py >= midY;
    if (!east && !south) {
      if (!q.nw) q.nw = createQuadNode(q.x, q.y, half);
      insertBody(q.nw, idx, px, py, cId, nodes, depth + 1);
    } else if (east && !south) {
      if (!q.ne) q.ne = createQuadNode(midX, q.y, half);
      insertBody(q.ne, idx, px, py, cId, nodes, depth + 1);
    } else if (!east && south) {
      if (!q.sw) q.sw = createQuadNode(q.x, midY, half);
      insertBody(q.sw, idx, px, py, cId, nodes, depth + 1);
    } else {
      if (!q.se) q.se = createQuadNode(midX, midY, half);
      insertBody(q.se, idx, px, py, cId, nodes, depth + 1);
    }
  };

  if (!isInternal(q) && q.bodyIndex >= 0) {
    const existingIdx = q.bodyIndex;
    const existingNode = nodes[existingIdx];
    q.bodyIndex = -1;
    insertIntoChild(
      existingIdx,
      existingNode.x,
      existingNode.y,
      existingNode.communityId ?? null
    );
  }

  insertIntoChild(bodyIdx, bx, by, commId);
}

export function buildQuadTree(nodes: PhysicsNode[]): QuadTreeNode | null {
  if (nodes.length === 0) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const n of nodes) {
    if (n.x < minX) minX = n.x;
    if (n.y < minY) minY = n.y;
    if (n.x > maxX) maxX = n.x;
    if (n.y > maxY) maxY = n.y;
  }

  const pad = 10;
  const size = Math.max(maxX - minX, maxY - minY, 1) + pad * 2;
  const root = createQuadNode(minX - pad, minY - pad, size);

  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    insertBody(root, i, n.x, n.y, n.communityId ?? null, nodes, 0);
  }

  return root;
}

function accumulateRepulsion(
  q: QuadTreeNode,
  bodyIdx: number,
  node: PhysicsNode,
  repelAlpha: number,
  thetaSq: number,
  minDistSq: number,
  crossCommunityMultiplier: number
): void {
  if (q.mass === 0) return;
  if (q.bodyIndex === bodyIdx) return;

  let dx = node.x - q.cx;
  let dy = node.y - q.cy;
  let distSq = dx * dx + dy * dy;

  const leaf = !isInternal(q);

  if (leaf || q.size * q.size < thetaSq * Math.max(distSq, minDistSq)) {
    if (distSq < 1e-6) {
      const angle = ((bodyIdx * 2654435761) % 360) * (Math.PI / 180);
      dx = Math.cos(angle);
      dy = Math.sin(angle);
      distSq = 1;
    }

    const safeDistSq = Math.max(distSq, minDistSq);
    const invDist = 1 / Math.sqrt(safeDistSq);
    const effectiveMass = leaf && q.bodyIndex === -1 ? Math.max(1, q.mass - 1) : q.mass;

    // Boost repulsion between nodes belonging to different sub-communities
    let commBoost = 1.0;
    if (
      crossCommunityMultiplier !== 1.0 &&
      node.communityId &&
      q.communityId &&
      node.communityId !== q.communityId
    ) {
      commBoost = crossCommunityMultiplier;
    }

    const force = (repelAlpha * effectiveMass * commBoost) / safeDistSq;
    node.vx += dx * invDist * force;
    node.vy += dy * invDist * force;
    return;
  }

  if (q.nw) accumulateRepulsion(q.nw, bodyIdx, node, repelAlpha, thetaSq, minDistSq, crossCommunityMultiplier);
  if (q.ne) accumulateRepulsion(q.ne, bodyIdx, node, repelAlpha, thetaSq, minDistSq, crossCommunityMultiplier);
  if (q.sw) accumulateRepulsion(q.sw, bodyIdx, node, repelAlpha, thetaSq, minDistSq, crossCommunityMultiplier);
  if (q.se) accumulateRepulsion(q.se, bodyIdx, node, repelAlpha, thetaSq, minDistSq, crossCommunityMultiplier);
}

// ---------------------------------------------------------------------------
// 5. Hard Node-Node Collision Resolution (O(N) Spatial Grid)
// ---------------------------------------------------------------------------

function resolveHardNodeCollisions(nodes: PhysicsNode[], padding = 22): void {
  if (nodes.length < 2) return;

  const cellSize = 64;
  const grid = new Map<number, number[]>();
  const hash = (cx: number, cy: number) => ((cx & 0xffff) << 16) | (cy & 0xffff);

  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const key = hash(Math.floor(n.x / cellSize), Math.floor(n.y / cellSize));
    const bucket = grid.get(key);
    if (bucket) bucket.push(i);
    else grid.set(key, [i]);
  }

  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i];
    const rA = getNodePhysicsRadius(a);
    const acx = Math.floor(a.x / cellSize);
    const acy = Math.floor(a.y / cellSize);

    for (let cx = acx - 1; cx <= acx + 1; cx++) {
      for (let cy = acy - 1; cy <= acy + 1; cy++) {
        const bucket = grid.get(hash(cx, cy));
        if (!bucket) continue;
        for (const j of bucket) {
          if (j <= i) continue;
          const b = nodes[j];
          const minDist = rA + getNodePhysicsRadius(b) + padding;
          let dx = b.x - a.x;
          let dy = b.y - a.y;
          let distSq = dx * dx + dy * dy;
          if (distSq >= minDist * minDist) continue;

          if (distSq < 1e-6) {
            const angle = ((i * 73856093 + j * 19349663) % 360) * (Math.PI / 180);
            dx = Math.cos(angle);
            dy = Math.sin(angle);
            distSq = 1;
          }

          const dist = Math.sqrt(distSq);
          const overlap = (minDist - dist) * 0.5;
          const nx = (dx / dist) * overlap;
          const ny = (dy / dist) * overlap;

          if (!a.pinned && !b.pinned) {
            a.x -= nx;
            a.y -= ny;
            b.x += nx;
            b.y += ny;
          } else if (!a.pinned) {
            a.x -= nx * 2;
            a.y -= ny * 2;
          } else if (!b.pinned) {
            b.x += nx * 2;
            b.y += ny * 2;
          }
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 6. Community Centroid Repulsion Helper
// ---------------------------------------------------------------------------

function applyCommunityCentroidRepulsion(
  nodes: PhysicsNode[],
  alpha: number,
  repelStrength: number
): void {
  const centroids = new Map<string, { sx: number; sy: number; count: number }>();
  for (const n of nodes) {
    if (!n.communityId) continue;
    const entry = centroids.get(n.communityId);
    if (entry) {
      entry.sx += n.x;
      entry.sy += n.y;
      entry.count += 1;
    } else {
      centroids.set(n.communityId, { sx: n.x, sy: n.y, count: 1 });
    }
  }

  if (centroids.size < 2) return;

  const commList = Array.from(centroids.entries()).map(([id, c]) => ({
    id,
    cx: c.sx / c.count,
    cy: c.sy / c.count,
    count: c.count,
    fx: 0,
    fy: 0,
  }));

  const strength = Math.max(1200, repelStrength * 1.4) * alpha;
  for (let i = 0; i < commList.length; i++) {
    for (let j = i + 1; j < commList.length; j++) {
      const a = commList[i];
      const b = commList[j];
      let dx = b.cx - a.cx;
      let dy = b.cy - a.cy;
      let distSq = dx * dx + dy * dy;
      if (distSq < 1e-4) {
        const angle = ((i * 137 + j * 53) % 360) * (Math.PI / 180);
        dx = Math.cos(angle);
        dy = Math.sin(angle);
        distSq = 1;
      }
      const safeDistSq = Math.max(distSq, 900);
      const dist = Math.sqrt(safeDistSq);
      const weight = Math.sqrt(a.count * b.count);
      const mag = (strength * weight) / safeDistSq;
      const fx = (dx / dist) * mag;
      const fy = (dy / dist) * mag;

      a.fx -= fx;
      a.fy -= fy;
      b.fx += fx;
      b.fy += fy;
    }
  }

  const forceByComm = new Map<string, { fx: number; fy: number }>();
  for (const c of commList) {
    forceByComm.set(c.id, { fx: c.fx, fy: c.fy });
  }

  for (const n of nodes) {
    if (n.pinned || !n.communityId) continue;
    const f = forceByComm.get(n.communityId);
    if (!f) continue;
    n.vx += f.fx;
    n.vy += f.fy;
  }
}

// ---------------------------------------------------------------------------
// 7. Isolated Component Warmup & Collision-Free Circle Packing
// ---------------------------------------------------------------------------

function stepIsolatedComponent(
  compNodes: PhysicsNode[],
  compEdges: GraphEdge[],
  alpha: number,
  options: PhysicsOptions,
  nodeMap: Map<string, PhysicsNode>
): void {
  const {
    centerStrength,
    repelStrength,
    linkDistance,
    theta = 0.75,
    minDistSq = 100,
  } = options;

  // 1. Gentle local centripetal pull toward component origin (0, 0)
  const localGravity = Math.max(0.008, centerStrength * 0.75);
  for (const n of compNodes) {
    if (n.pinned) continue;
    n.vx -= n.x * localGravity * alpha;
    n.vy -= n.y * localGravity * alpha;
  }

  // 2. Barnes-Hut repulsion with 2.0x boost across different sub-communities
  const quadRoot = buildQuadTree(compNodes);
  if (quadRoot) {
    const repelAlpha = repelStrength * alpha;
    const thetaSq = theta * theta;
    for (let i = 0; i < compNodes.length; i++) {
      const n = compNodes[i];
      if (n.pinned) continue;
      accumulateRepulsion(quadRoot, i, n, repelAlpha, thetaSq, minDistSq, 2.0);
    }
  }

  // 3. Sub-community centroid repulsion
  applyCommunityCentroidRepulsion(compNodes, alpha, repelStrength);

  // 4. Community-weighted springs
  for (const edge of compEdges) {
    const src = nodeMap.get(edge.source);
    const tgt = nodeMap.get(edge.target);
    if (!src || !tgt) continue;

    const degA = Math.max(1, src.degree || 1);
    const degB = Math.max(1, tgt.degree || 1);
    const sameCommunity =
      src.communityId !== undefined &&
      tgt.communityId !== undefined &&
      src.communityId === tgt.communityId;

    let targetDist: number;
    let communityFactor: number;

    if (sameCommunity) {
      // Compact, tight cluster blooms for intra-community links
      targetDist = degA === 1 || degB === 1 ? linkDistance * 0.55 : linkDistance * 0.65;
      communityFactor = 1.4;
    } else if (src.communityId && tgt.communityId) {
      // Long, loose bridge links between different sub-communities
      targetDist = linkDistance * 2.5;
      communityFactor = 0.15;
    } else {
      targetDist = degA === 1 || degB === 1 ? linkDistance * 0.55 : linkDistance * 0.85;
      communityFactor = 1.0;
    }

    const dx = tgt.x - src.x;
    const dy = tgt.y - src.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 1e-6) continue;

    const displacement = dist - targetDist;
    const baseStrength = (edge.type === 'tag' ? 0.14 : 0.19) * communityFactor;
    const adaptiveStrength = (baseStrength / Math.sqrt(Math.min(degA, degB))) * alpha;
    const fMag = displacement * adaptiveStrength;
    const fx = (dx / dist) * fMag;
    const fy = (dy / dist) * fMag;

    if (!src.pinned) {
      src.vx += fx;
      src.vy += fy;
    }
    if (!tgt.pinned) {
      tgt.vx -= fx;
      tgt.vy -= fy;
    }
  }

  // 5. Velocity integration
  const damping = 0.74;
  const maxStep = 24;
  for (const n of compNodes) {
    if (n.pinned) continue;
    if (!Number.isFinite(n.vx)) n.vx = 0;
    if (!Number.isFinite(n.vy)) n.vy = 0;
    n.vx *= damping;
    n.vy *= damping;
    n.x += Math.max(-maxStep, Math.min(maxStep, n.vx));
    n.y += Math.max(-maxStep, Math.min(maxStep, n.vy));
  }

  // 6. Hard node-node collision resolution
  resolveHardNodeCollisions(compNodes, 22);
}

interface PlacedCircle {
  x: number;
  y: number;
  r: number;
}

function circleFits(
  cx: number,
  cy: number,
  r: number,
  placed: PlacedCircle[],
  gap: number
): boolean {
  for (let j = 0; j < placed.length; j++) {
    const p = placed[j];
    const minDist = r + p.r + gap - 1e-4;
    const dx = cx - p.x;
    const dy = cy - p.y;
    if (dx * dx + dy * dy < minDist * minDist) {
      return false;
    }
  }
  return true;
}

/**
 * Collision-free circle packing: places each island closest to (0, 0) such that
 * dist(C_i, C_j) >= R_i + R_j + islandGap holds strictly for all j < i.
 */
export function packIslands(
  radii: number[],
  islandGap: number
): Array<{ x: number; y: number }> {
  const placed: PlacedCircle[] = [];

  for (let i = 0; i < radii.length; i++) {
    const r = radii[i];
    if (i === 0) {
      placed.push({ x: 0, y: 0, r });
      continue;
    }

    let bestX = 0;
    let bestY = 0;
    let bestDistSq = Infinity;

    const consider = (cx: number, cy: number) => {
      const dSq = cx * cx + cy * cy;
      if (dSq >= bestDistSq) return;
      if (circleFits(cx, cy, r, placed, islandGap)) {
        bestDistSq = dSq;
        bestX = cx;
        bestY = cy;
      }
    };

    // 1. Tangent candidates touching pairs of already placed circles
    for (let a = 0; a < placed.length; a++) {
      const ca = placed[a];
      const ra = ca.r + r + islandGap;

      // Also sample 12 angles directly around circle a
      for (let k = 0; k < 12; k++) {
        const ang = (k / 12) * Math.PI * 2 + i * 0.37;
        consider(ca.x + Math.cos(ang) * ra, ca.y + Math.sin(ang) * ra);
      }

      for (let b = a + 1; b < placed.length; b++) {
        const cb = placed[b];
        const rb = cb.r + r + islandGap;
        const dx = cb.x - ca.x;
        const dy = cb.y - ca.y;
        const d = Math.hypot(dx, dy);
        if (d < 1e-6 || d > ra + rb || d < Math.abs(ra - rb)) continue;

        const ex = dx / d;
        const ey = dy / d;
        const xOff = (ra * ra - rb * rb + d * d) / (2 * d);
        const hSq = Math.max(0, ra * ra - xOff * xOff);
        const h = Math.sqrt(hSq);

        consider(ca.x + xOff * ex - h * ey, ca.y + xOff * ey + h * ex);
        consider(ca.x + xOff * ex + h * ey, ca.y + xOff * ey - h * ex);
      }
    }

    // 2. Guaranteed golden-angle spiral fallback if tangent search didn't find a fit
    if (!Number.isFinite(bestDistSq)) {
      let step = 1;
      while (step < 4000) {
        const ang = step * 2.399963229728653;
        const dist = (r + islandGap) + step * 18;
        const cx = Math.cos(ang) * dist;
        const cy = Math.sin(ang) * dist;
        if (circleFits(cx, cy, r, placed, islandGap)) {
          bestX = cx;
          bestY = cy;
          break;
        }
        step++;
      }
    }

    placed.push({ x: bestX, y: bestY, r });
  }

  return placed.map((p) => ({ x: p.x, y: p.y }));
}

// ---------------------------------------------------------------------------
// 8. Live Physics Tick (Island Home-Center Gravity + Island Collision Separation)
// ---------------------------------------------------------------------------

export function getTopLevelFolder(node: Pick<GraphNode, 'folder' | 'path' | 'type'>): string {
  if (node.type === 'tag' || node.type === 'unresolved') return '';
  const folder = (node.folder ?? '').trim();
  if (folder) {
    const slash = folder.indexOf('/');
    return slash === -1 ? folder : folder.slice(0, slash);
  }
  const p = (node.path ?? '').trim();
  const slash = p.indexOf('/');
  return slash === -1 ? '' : p.slice(0, slash);
}

function enforceIslandSeparation(
  islands: ComponentIsland[],
  nodeMap: Map<string, PhysicsNode>,
  islandGap: number,
  centerStrength: number,
  alpha: number
): void {
  if (islands.length === 0) return;

  // 1. Gently relax island homeCenters inward toward (0, 0) so clusters can compact closer
  //    and never ratchet permanently outward. If a node in an island is currently dragged
  //    (pinned), nudge its island's homeCenter smoothly toward the dragged node so the user
  //    can freely reposition clusters back into the center.
  for (const isl of islands) {
    let pinnedNode: PhysicsNode | null = null;
    for (const id of isl.nodeIds) {
      const n = nodeMap.get(id);
      if (n?.pinned) {
        pinnedNode = n;
        break;
      }
    }

    if (pinnedNode) {
      isl.homeX += (pinnedNode.x - isl.homeX) * 0.12;
      isl.homeY += (pinnedNode.y - isl.homeY) * 0.12;
    } else if (centerStrength > 0) {
      const pull = Math.min(0.06, centerStrength * 0.85 * alpha);
      isl.homeX -= isl.homeX * pull;
      isl.homeY -= isl.homeY * pull;
    }

    for (const id of isl.nodeIds) {
      const n = nodeMap.get(id);
      if (!n) continue;
      n.homeX = isl.homeX;
      n.homeY = isl.homeY;
    }
  }

  if (islands.length < 2) return;

  // 2. Measure live centroids and bounded radii (ignoring pinned/dragged outlier nodes so
  //    stretching a single node never inflates the island's bounding circle!)
  const live = islands.map((isl) => {
    let sx = 0;
    let sy = 0;
    let count = 0;
    let hasPinned = false;
    for (const id of isl.nodeIds) {
      const n = nodeMap.get(id);
      if (!n) continue;
      if (n.pinned) {
        hasPinned = true;
        continue;
      }
      sx += n.x;
      sy += n.y;
      count++;
    }
    const cx = count > 0 ? sx / count : isl.homeX;
    const cy = count > 0 ? sy / count : isl.homeY;
    let measuredR = 0;
    for (const id of isl.nodeIds) {
      const n = nodeMap.get(id);
      if (!n || n.pinned) continue;
      const dist = Math.hypot(n.x - cx, n.y - cy) + getNodePhysicsRadius(n) + 8;
      if (dist > measuredR) measuredR = dist;
    }
    // Bound live radius so a single stretched link cannot blow up the whole island
    const r = Math.min(Math.max(isl.radius, measuredR), isl.radius * 1.25);
    return { isl, cx, cy, r, hasPinned };
  });

  const minGap = islandGap * 0.5;
  for (let i = 0; i < live.length; i++) {
    for (let j = i + 1; j < live.length; j++) {
      const a = live[i];
      const b = live[j];
      const minDist = a.r + b.r + minGap;
      let dx = b.cx - a.cx;
      let dy = b.cy - a.cy;
      let distSq = dx * dx + dy * dy;
      if (distSq >= minDist * minDist) continue;

      if (distSq < 1e-6) {
        const ang = ((i * 97 + j * 43) % 360) * (Math.PI / 180);
        dx = Math.cos(ang);
        dy = Math.sin(ang);
        distSq = 1;
      }

      const dist = Math.sqrt(distSq);
      const overlap = minDist - dist;
      const nx = dx / dist;
      const ny = dy / dist;

      // If one island is being dragged by the user, let the other island yield out of its way
      const weightA = a.hasPinned && !b.hasPinned ? 0.05 : !a.hasPinned && b.hasPinned ? 0.95 : 0.5;
      const weightB = 1 - weightA;

      const pushAx = nx * overlap * weightA;
      const pushAy = ny * overlap * weightA;
      const pushBx = nx * overlap * weightB;
      const pushBy = ny * overlap * weightB;

      a.isl.homeX -= pushAx;
      a.isl.homeY -= pushAy;
      b.isl.homeX += pushBx;
      b.isl.homeY += pushBy;
      a.cx -= pushAx;
      a.cy -= pushAy;
      b.cx += pushBx;
      b.cy += pushBy;

      for (const id of a.isl.nodeIds) {
        const n = nodeMap.get(id);
        if (!n) continue;
        n.homeX = a.isl.homeX;
        n.homeY = a.isl.homeY;
        if (!n.pinned) {
          n.x -= pushAx;
          n.y -= pushAy;
        }
      }
      for (const id of b.isl.nodeIds) {
        const n = nodeMap.get(id);
        if (!n) continue;
        n.homeX = b.isl.homeX;
        n.homeY = b.isl.homeY;
        if (!n.pinned) {
          n.x += pushBx;
          n.y += pushBy;
        }
      }
    }
  }
}

export function stepPhysics(
  nodes: PhysicsNode[],
  edges: GraphEdge[],
  alpha: number,
  options: PhysicsOptions,
  nodeMap?: Map<string, PhysicsNode>
): void {
  if (nodes.length === 0 || alpha <= ALPHA_MIN) return;

  const {
    centerStrength,
    repelStrength,
    linkDistance,
    theta = 0.75,
    minDistSq = 100,
    groupByFolder = false,
    folderStrength = 0.035,
    localMode = false,
    activeNotePath = null,
    islands,
  } = options;

  const islandGap = computeScaledIslandGap(repelStrength, options.islandGap);
  const map = nodeMap ?? new Map(nodes.map((n) => [n.id, n]));

  // 8.1 Compute connected extent for the orphan outer ring (using island extents or
  //     unpinned 92nd-percentile radius so dragging a single node never inflates the ring!)
  let connectedExtent = 0;
  let connectedCount = 0;
  if (islands && islands.length > 0 && !localMode) {
    connectedCount = islands.length;
    for (const isl of islands) {
      const ext = Math.hypot(isl.homeX, isl.homeY) + isl.radius;
      if (ext > connectedExtent) connectedExtent = ext;
    }
  } else {
    const radii: number[] = [];
    for (const n of nodes) {
      if ((n.degree || 0) > 0 && !n.pinned) {
        radii.push(Math.hypot(n.x, n.y));
      }
    }
    connectedCount = radii.length;
    if (radii.length > 0) {
      radii.sort((a, b) => a - b);
      const p92 = radii[Math.min(radii.length - 1, Math.floor(radii.length * 0.92))];
      connectedExtent = p92;
    }
  }
  const orphanRingRadius =
    connectedCount > 0
      ? Math.max(160, connectedExtent + 75)
      : Math.max(140, Math.sqrt(nodes.length) * 26);

  // 8.2 Home-Center gravity for island nodes (NEVER crush islands back to (0, 0)!)
  //     and radial outer ring force for orphans
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.pinned) continue;

    if ((n.degree || 0) === 0 && !localMode) {
      const r = Math.hypot(n.x, n.y);
      if (r < 1e-4) {
        const angle = i * 2.399963229728653;
        n.vx += Math.cos(angle) * 4 * alpha;
        n.vy += Math.sin(angle) * 4 * alpha;
      } else {
        const radialDiff = orphanRingRadius - r;
        const ringForce = radialDiff * 0.045 * alpha;
        n.vx += (n.x / r) * ringForce;
        n.vy += (n.y / r) * ringForce;
      }
    } else if (!localMode && n.homeX !== undefined && n.homeY !== undefined) {
      const gravity = centerStrength * 0.9;
      n.vx += (n.homeX - n.x) * gravity * alpha;
      n.vy += (n.homeY - n.y) * gravity * alpha;
    } else {
      const gravity =
        n.id === activeNotePath && localMode ? centerStrength * 2.8 : centerStrength;
      n.vx -= n.x * gravity * alpha;
      n.vy -= n.y * gravity * alpha;
    }
  }

  // 8.3 Barnes-Hut Quadtree Global Repulsion (community-aware)
  const quadRoot = buildQuadTree(nodes);
  if (quadRoot) {
    const repelAlpha = repelStrength * alpha;
    const thetaSq = theta * theta;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.pinned) continue;
      accumulateRepulsion(quadRoot, i, n, repelAlpha, thetaSq, minDistSq, 1.8);
    }
  }

  // 8.4 Community-weighted adaptive spring force along edges
  for (const edge of edges) {
    const src = map.get(edge.source);
    const tgt = map.get(edge.target);
    if (!src || !tgt) continue;

    const degA = Math.max(1, src.degree || 1);
    const degB = Math.max(1, tgt.degree || 1);
    const sameCommunity =
      src.communityId !== undefined &&
      tgt.communityId !== undefined &&
      src.communityId === tgt.communityId;

    let targetDist: number;
    let communityFactor: number;

    if (sameCommunity) {
      targetDist = degA === 1 || degB === 1 ? linkDistance * 0.55 : linkDistance * 0.65;
      communityFactor = 1.4;
    } else if (src.communityId && tgt.communityId) {
      targetDist = linkDistance * 2.5;
      communityFactor = 0.15;
    } else {
      targetDist =
        degA === 1 || degB === 1
          ? linkDistance * 0.45
          : degA > 5 && degB > 5
            ? linkDistance * 1.45
            : linkDistance * 0.85;
      communityFactor = 1.0;
    }

    const dx = tgt.x - src.x;
    const dy = tgt.y - src.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 1e-6) continue;

    const displacement = dist - targetDist;
    const baseStrength = (edge.type === 'tag' ? 0.14 : 0.19) * communityFactor;
    const adaptiveStrength = (baseStrength / Math.sqrt(Math.min(degA, degB))) * alpha;
    const fMag = displacement * adaptiveStrength;
    const fx = (dx / dist) * fMag;
    const fy = (dy / dist) * fMag;

    if (!src.pinned) {
      src.vx += fx;
      src.vy += fy;
    }
    if (!tgt.pinned) {
      tgt.vx -= fx;
      tgt.vy -= fy;
    }
  }

  // 8.5 Optional Top-Level Folder Gravitation
  if (groupByFolder) {
    const folderSums = new Map<string, { sx: number; sy: number; count: number }>();
    for (const n of nodes) {
      const folder = getTopLevelFolder(n);
      if (!folder) continue;
      const entry = folderSums.get(folder);
      if (entry) {
        entry.sx += n.x;
        entry.sy += n.y;
        entry.count += 1;
      } else {
        folderSums.set(folder, { sx: n.x, sy: n.y, count: 1 });
      }
    }

    for (const n of nodes) {
      if (n.pinned) continue;
      const folder = getTopLevelFolder(n);
      if (!folder) continue;
      const entry = folderSums.get(folder);
      if (!entry || entry.count < 2) continue;
      const cx = entry.sx / entry.count;
      const cy = entry.sy / entry.count;
      n.vx += (cx - n.x) * folderStrength * alpha;
      n.vy += (cy - n.y) * folderStrength * alpha;
    }
  }

  // 8.6 Velocity Integration, Damping & NaN Guard
  const damping = 0.76;
  const maxStep = 24;
  for (const n of nodes) {
    if (n.pinned) continue;
    if (!Number.isFinite(n.vx)) n.vx = 0;
    if (!Number.isFinite(n.vy)) n.vy = 0;
    n.vx *= damping;
    n.vy *= damping;
    n.x += Math.max(-maxStep, Math.min(maxStep, n.vx));
    n.y += Math.max(-maxStep, Math.min(maxStep, n.vy));
  }

  // 8.7 Hard node-node collision resolution & island bounding-circle separation
  resolveHardNodeCollisions(nodes, 16);
  if (islands && islands.length > 0 && !localMode) {
    enforceIslandSeparation(islands, map, islandGap, centerStrength, alpha);
  }
}

// ---------------------------------------------------------------------------
// 9. 2-Stage Island Warmup Pre-Layout (Isolated Components + Circle Packing)
// ---------------------------------------------------------------------------

export interface WarmupOptions extends PhysicsOptions {
  maxTicks?: number;
  maxTimeMs?: number;
  initialAlpha?: number;
}

export interface IslandWarmupResult {
  alpha: number;
  islands: ComponentIsland[];
  maxIslandExtent: number;
}

/**
 * 2-stage collision-free island layout:
 * 1. Decompose connected nodes into connected components and detect sub-communities (> 8 nodes).
 * 2. Pre-place sub-communities into separated sectors and run isolated warmup per component.
 * 3. Pack component bounding circles collision-free around (0, 0).
 * 4. Place orphans calmly on an outer ring starting at maxIslandExtent + 140.
 */
export function runIslandWarmupLayout(
  nodes: PhysicsNode[],
  edges: GraphEdge[],
  options: WarmupOptions
): IslandWarmupResult {
  if (nodes.length === 0) {
    return { alpha: ALPHA_MIN, islands: [], maxIslandExtent: 0 };
  }

  const startTime = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const maxTimeMs = options.maxTimeMs ?? 300;
  const maxTicks = options.maxTicks ?? 160;
  const islandGap = computeScaledIslandGap(options.repelStrength, options.islandGap);
  const localMode = options.localMode ?? false;

  const nodeMap = new Map(nodes.map((n) => [n.id, n]));

  // Local mode: single centered simulation around activeNotePath
  if (localMode) {
    let alpha = options.initialAlpha ?? 1.0;
    const decay = 0.97;
    for (let tick = 0; tick < Math.min(maxTicks, 120); tick++) {
      if (alpha <= ALPHA_MIN) break;
      stepPhysics(nodes, edges, alpha, options, nodeMap);
      alpha *= decay;
    }
    return { alpha: Math.max(alpha, ALPHA_MIN), islands: [], maxIslandExtent: 0 };
  }

  // Step 1: Decompose connected nodes into connected components
  const connectedNodes = nodes.filter((n) => (n.degree || 0) > 0);
  const orphanNodes = nodes.filter((n) => (n.degree || 0) === 0);

  for (const o of orphanNodes) {
    o.componentId = -1;
    o.communityId = undefined;
    o.homeX = undefined;
    o.homeY = undefined;
  }

  const adj = buildAdjacency(connectedNodes, edges);
  const components = findConnectedComponents(connectedNodes, edges);

  // Partition edges by component
  const compIndexByNode = new Map<string, number>();
  components.forEach((comp, idx) => {
    for (const id of comp) compIndexByNode.set(id, idx);
  });

  const edgesByComp: GraphEdge[][] = components.map(() => []);
  for (const e of edges) {
    const ci = compIndexByNode.get(e.source);
    if (ci !== undefined && ci === compIndexByNode.get(e.target)) {
      edgesByComp[ci].push(e);
    }
  }

  // Step 2 & 3: Sub-community detection, sector pre-placement & isolated warmup per component
  const rawIslands: Array<{
    compNodes: PhysicsNode[];
    nodeIds: string[];
    radius: number;
  }> = [];

  for (let ci = 0; ci < components.length; ci++) {
    const compIds = components[ci];
    const compNodes: PhysicsNode[] = [];
    for (const id of compIds) {
      const n = nodeMap.get(id);
      if (n) compNodes.push(n);
    }

    // Detect sub-communities (> 8 nodes -> 18 iterations Label Propagation)
    const commMap = detectSubCommunities(compIds, adj, `c${ci}`, 18);
    const nodesByComm = new Map<string, PhysicsNode[]>();
    for (const n of compNodes) {
      const cid = commMap.get(n.id) ?? `c${ci}:0`;
      n.communityId = cid;
      const list = nodesByComm.get(cid);
      if (list) list.push(n);
      else nodesByComm.set(cid, [n]);
    }

    // Sector pre-placement by communityId (eliminates topological tangling)
    const commEntries = Array.from(nodesByComm.entries()).sort(
      (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0])
    );

    if (commEntries.length === 1) {
      const list = commEntries[0][1];
      const baseR = Math.max(24, Math.sqrt(list.length) * 26);
      list.forEach((n, idx) => {
        const ang = idx * 2.399963229728653;
        const r = Math.sqrt((idx + 0.5) / list.length) * baseR;
        n.x = Math.cos(ang) * r;
        n.y = Math.sin(ang) * r;
        n.vx = 0;
        n.vy = 0;
      });
    } else {
      const k = commEntries.length;
      const sectorR = Math.max(130, Math.sqrt(compNodes.length) * 34 + k * 14);
      commEntries.forEach(([, list], cIdx) => {
        const sectorAngle =
          k <= 8
            ? (cIdx / k) * Math.PI * 2
            : cIdx * 2.399963229728653;
        const ringDist =
          k <= 8 ? sectorR : Math.sqrt((cIdx + 0.5) / k) * sectorR * 1.25;
        const scx = Math.cos(sectorAngle) * ringDist;
        const scy = Math.sin(sectorAngle) * ringDist;
        const localJitterR = Math.min(35, 16 + Math.sqrt(list.length) * 8);

        list.forEach((n, idx) => {
          const ang = idx * 2.399963229728653;
          const r = Math.sqrt((idx + 0.5) / list.length) * localJitterR;
          n.x = scx + Math.cos(ang) * r;
          n.y = scy + Math.sin(ang) * r;
          n.vx = 0;
          n.vy = 0;
        });
      });
    }

    // Isolated warmup for this component
    const compNodeMap = new Map(compNodes.map((n) => [n.id, n]));
    const compEdges = edgesByComp[ci];
    let alpha = options.initialAlpha ?? 1.0;
    const decay = compNodes.length > 200 ? 0.968 : 0.975;
    const compTicks = compNodes.length <= 2 ? 30 : maxTicks;

    for (let tick = 0; tick < compTicks; tick++) {
      if (alpha <= ALPHA_MIN) break;
      stepIsolatedComponent(compNodes, compEdges, alpha, options, compNodeMap);
      alpha *= decay;

      if ((tick & 7) === 7 && tick >= 24) {
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (now - startTime >= maxTimeMs) {
          break;
        }
      }
    }

    // Center component around (0, 0)
    let sx = 0;
    let sy = 0;
    for (const n of compNodes) {
      sx += n.x;
      sy += n.y;
    }
    const mx = sx / compNodes.length;
    const my = sy / compNodes.length;
    let maxDist = 0;
    for (const n of compNodes) {
      n.x -= mx;
      n.y -= my;
      n.vx = 0;
      n.vy = 0;
      const d = Math.hypot(n.x, n.y) + getNodePhysicsRadius(n);
      if (d > maxDist) maxDist = d;
    }

    const componentRadius = maxDist + 14;
    rawIslands.push({ compNodes, nodeIds: compIds, radius: componentRadius });
  }

  // Step 4: Sort descending by radius & collision-free circle packing
  rawIslands.sort((a, b) => b.radius - a.radius || b.nodeIds.length - a.nodeIds.length);
  const packedCenters = packIslands(
    rawIslands.map((isl) => isl.radius),
    islandGap
  );

  const islands: ComponentIsland[] = [];
  let maxIslandExtent = 0;

  for (let i = 0; i < rawIslands.length; i++) {
    const raw = rawIslands[i];
    const center = packedCenters[i];
    for (const n of raw.compNodes) {
      n.x += center.x;
      n.y += center.y;
      n.homeX = center.x;
      n.homeY = center.y;
      n.componentId = i;
    }
    const extent = Math.hypot(center.x, center.y) + raw.radius;
    if (extent > maxIslandExtent) maxIslandExtent = extent;

    islands.push({
      id: i,
      nodeIds: raw.nodeIds,
      homeX: center.x,
      homeY: center.y,
      radius: raw.radius,
    });
  }

  // Step 5: Arrange orphan nodes calmly in an outer ring / spiral beyond maxIslandExtent + 75
  if (orphanNodes.length > 0) {
    const baseOrphanR = Math.max(160, maxIslandExtent + 75);
    const spacing = 36;
    let placedOrphans = 0;
    let ringIdx = 0;

    while (placedOrphans < orphanNodes.length) {
      const r = baseOrphanR + ringIdx * spacing;
      const circumference = 2 * Math.PI * r;
      const capacity = Math.max(8, Math.floor(circumference / spacing));
      const countInRing = Math.min(capacity, orphanNodes.length - placedOrphans);
      const angleOffset = (ringIdx * 0.6180339887) * Math.PI * 2;

      for (let k = 0; k < countInRing; k++) {
        const o = orphanNodes[placedOrphans++];
        const ang = angleOffset + (k / countInRing) * Math.PI * 2;
        o.x = Math.cos(ang) * r;
        o.y = Math.sin(ang) * r;
        o.vx = 0;
        o.vy = 0;
      }
      ringIdx++;
    }
  }

  return {
    alpha: 0.08,
    islands,
    maxIslandExtent,
  };
}

/**
 * Backward-compatible wrapper returning remaining alpha after island warmup layout.
 */
export function runWarmupLayout(
  nodes: PhysicsNode[],
  edges: GraphEdge[],
  options: WarmupOptions
): number {
  const result = runIslandWarmupLayout(nodes, edges, options);
  return result.alpha;
}

// ---------------------------------------------------------------------------
// 10. Initial Node Placement
// ---------------------------------------------------------------------------

export function initializeNodePositions(
  nodes: GraphNode[],
  prevNodes: Map<string, PhysicsNode>,
  activeNotePath: string | null,
  localMode: boolean
): PhysicsNode[] {
  const connectedCount = nodes.filter((n) => (n.degree || 0) > 0).length;
  const orphanCount = nodes.length - connectedCount;
  const innerRadius = Math.min(480, 60 + Math.sqrt(Math.max(1, connectedCount)) * 24);
  const outerRadius = Math.max(innerRadius + 140, 240);

  let connectedIdx = 0;
  let orphanIdx = 0;

  return nodes.map((n) => {
    const existing = prevNodes.get(n.id);
    if (existing && Number.isFinite(existing.x) && Number.isFinite(existing.y)) {
      return {
        ...existing,
        ...n,
        vx: 0,
        vy: 0,
      };
    }

    const isCenter = n.id === activeNotePath;
    if (isCenter) {
      return { ...n, x: 0, y: 0, vx: 0, vy: 0 };
    }

    if ((n.degree || 0) === 0 && !localMode) {
      const angle = (orphanIdx / Math.max(1, orphanCount)) * Math.PI * 2;
      orphanIdx++;
      const jitterR = outerRadius + ((orphanIdx % 3) - 1) * 18;
      return {
        ...n,
        x: Math.cos(angle) * jitterR,
        y: Math.sin(angle) * jitterR,
        vx: 0,
        vy: 0,
      };
    }

    const goldenAngle = connectedIdx * 2.399963229728653;
    const r = Math.sqrt((connectedIdx + 0.5) / Math.max(1, connectedCount)) * innerRadius;
    connectedIdx++;
    return {
      ...n,
      x: Math.cos(goldenAngle) * r,
      y: Math.sin(goldenAngle) * r,
      vx: 0,
      vy: 0,
    };
  });
}

// ---------------------------------------------------------------------------
// 11. Automatic Cluster Coloring (Component + Sub-Community Aware)
// ---------------------------------------------------------------------------

function hashString(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Assigns a harmonious palette color to every connected node based on its component
 * and sub-community (`communityId`).
 * - Orphans (degree === 0) are omitted so they keep the neutral/muted default color.
 * - In `'tags'` mode, notes inherit the color of their primary connected tag hub.
 * - In `'links'` / `'both'` modes, components with > 8 nodes use 18-iteration Label
 *   Propagation so distinct sub-communities inside a large component receive distinct colors.
 */
export function computeClusterColors(
  nodes: GraphNode[],
  edges: GraphEdge[],
  linkMode: GraphLinkMode
): Map<string, string> {
  const colorMap = new Map<string, string>();
  if (nodes.length === 0) return colorMap;

  const adj = buildAdjacency(nodes, edges);
  const nodeById = new Map<string, GraphNode>();
  for (const n of nodes) nodeById.set(n.id, n);

  if (linkMode === 'tags') {
    const tagColors = new Map<string, string>();
    for (const n of nodes) {
      if (n.type === 'tag' && (n.degree || 0) > 0) {
        const col = CLUSTER_PALETTE[hashString(n.id) % CLUSTER_PALETTE.length];
        tagColors.set(n.id, col);
        colorMap.set(n.id, col);
      }
    }
    for (const n of nodes) {
      if (n.type === 'tag' || (n.degree || 0) === 0) continue;
      const neighbors = adj.get(n.id) ?? [];
      let bestTagId: string | null = null;
      let bestDeg = Infinity;
      for (const nbId of neighbors) {
        const nb = nodeById.get(nbId);
        if (nb && nb.type === 'tag') {
          const deg = nb.degree || 1;
          if (deg < bestDeg || (deg === bestDeg && (bestTagId === null || nbId < bestTagId))) {
            bestDeg = deg;
            bestTagId = nbId;
          }
        }
      }
      if (bestTagId && tagColors.has(bestTagId)) {
        colorMap.set(n.id, tagColors.get(bestTagId)!);
      }
    }
    return colorMap;
  }

  const components = findConnectedComponents(nodes, edges);
  let nextColorIdx = 0;

  for (let ci = 0; ci < components.length; ci++) {
    const comp = components[ci];
    const commMap = detectSubCommunities(comp, adj, `c${ci}`, 18);
    const commToColor = new Map<string, string>();

    for (const id of comp) {
      const cid = commMap.get(id) ?? `c${ci}:0`;
      let col = commToColor.get(cid);
      if (!col) {
        col = CLUSTER_PALETTE[nextColorIdx % CLUSTER_PALETTE.length];
        nextColorIdx++;
        commToColor.set(cid, col);
      }
      colorMap.set(id, col);
    }
  }

  return colorMap;
}
