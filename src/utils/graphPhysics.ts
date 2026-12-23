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

export const ALPHA_MIN = 0.005;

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

    // Negative tag filters:
    // - In 'both' and 'tags' modes, exclude the matching #tag hub node so status/meta tags
    //   like -#todo or -tag:#inbox do not pull unrelated topic clusters together.
    // - In 'links' mode (no tag nodes), exclude notes carrying the negated tag.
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

    // Negative path / text filters
    const nodePath = (n.path || n.id).toLowerCase();
    const nodeLabel = n.label.toLowerCase();
    if (parsed.negativePaths.some((p) => nodePath.includes(p))) continue;
    if (parsed.negativeTexts.some((txt) => nodeLabel.includes(txt))) continue;

    // Positive filters
    if (hasPositiveFilter) {
      if (parsed.positivePaths.length > 0) {
        if (n.type === 'tag') {
          // Tag nodes are kept provisionally if connected to matching notes; handled below
        } else if (!parsed.positivePaths.every((p) => nodePath.includes(p))) {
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

  // Step 4: Apply orphan filter (and drop disconnected tag nodes that have no remaining notes)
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

    // Recompute degrees within the local subgraph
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
// 2. Barnes-Hut 2D Quadtree for O(N log N) Global Repulsion
// ---------------------------------------------------------------------------

export interface QuadTreeNode {
  x: number; // left bound
  y: number; // top bound
  size: number; // width & height of square
  cx: number; // center of mass X
  cy: number; // center of mass Y
  mass: number;
  bodyIndex: number; // >= 0 for single-body leaf, -1 for internal or multi-body coincident leaf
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
  nodes: PhysicsNode[],
  depth: number
): void {
  if (q.mass === 0) {
    q.cx = bx;
    q.cy = by;
    q.mass = 1;
    q.bodyIndex = bodyIdx;
    return;
  }

  // Update center of mass incrementally
  const newMass = q.mass + 1;
  q.cx = (q.cx * q.mass + bx) / newMass;
  q.cy = (q.cy * q.mass + by) / newMass;
  q.mass = newMass;

  // Prevent infinite subdivision for coincident positions
  if (depth >= MAX_QUAD_DEPTH || q.size <= MIN_QUAD_SIZE) {
    q.bodyIndex = -1;
    return;
  }

  const half = q.size * 0.5;
  const midX = q.x + half;
  const midY = q.y + half;

  const insertIntoChild = (idx: number, px: number, py: number) => {
    const east = px >= midX;
    const south = py >= midY;
    if (!east && !south) {
      if (!q.nw) q.nw = createQuadNode(q.x, q.y, half);
      insertBody(q.nw, idx, px, py, nodes, depth + 1);
    } else if (east && !south) {
      if (!q.ne) q.ne = createQuadNode(midX, q.y, half);
      insertBody(q.ne, idx, px, py, nodes, depth + 1);
    } else if (!east && south) {
      if (!q.sw) q.sw = createQuadNode(q.x, midY, half);
      insertBody(q.sw, idx, px, py, nodes, depth + 1);
    } else {
      if (!q.se) q.se = createQuadNode(midX, midY, half);
      insertBody(q.se, idx, px, py, nodes, depth + 1);
    }
  };

  if (!isInternal(q) && q.bodyIndex >= 0) {
    const existingIdx = q.bodyIndex;
    const existingNode = nodes[existingIdx];
    q.bodyIndex = -1;
    insertIntoChild(existingIdx, existingNode.x, existingNode.y);
  }

  insertIntoChild(bodyIdx, bx, by);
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
    insertBody(root, i, n.x, n.y, nodes, 0);
  }

  return root;
}

function accumulateRepulsion(
  q: QuadTreeNode,
  bodyIdx: number,
  node: PhysicsNode,
  repelAlpha: number,
  thetaSq: number,
  minDistSq: number
): void {
  if (q.mass === 0) return;
  if (q.bodyIndex === bodyIdx) return;

  let dx = node.x - q.cx;
  let dy = node.y - q.cy;
  let distSq = dx * dx + dy * dy;

  const leaf = !isInternal(q);

  if (leaf || (q.size * q.size) < thetaSq * Math.max(distSq, minDistSq)) {
    // Handle coincident bodies without NaN/Infinity
    if (distSq < 1e-6) {
      const angle = ((bodyIdx * 2654435761) % 360) * (Math.PI / 180);
      dx = Math.cos(angle);
      dy = Math.sin(angle);
      distSq = 1;
    }

    const safeDistSq = Math.max(distSq, minDistSq);
    const invDist = 1 / Math.sqrt(safeDistSq);
    const effectiveMass = leaf && q.bodyIndex === -1 ? Math.max(1, q.mass - 1) : q.mass;
    const force = (repelAlpha * effectiveMass) / safeDistSq;

    node.vx += dx * invDist * force;
    node.vy += dy * invDist * force;
    return;
  }

  if (q.nw) accumulateRepulsion(q.nw, bodyIdx, node, repelAlpha, thetaSq, minDistSq);
  if (q.ne) accumulateRepulsion(q.ne, bodyIdx, node, repelAlpha, thetaSq, minDistSq);
  if (q.sw) accumulateRepulsion(q.sw, bodyIdx, node, repelAlpha, thetaSq, minDistSq);
  if (q.se) accumulateRepulsion(q.se, bodyIdx, node, repelAlpha, thetaSq, minDistSq);
}

// ---------------------------------------------------------------------------
// 3. Single Physics Tick (Barnes-Hut + Adaptive Springs + Orphan Ring + Folder Gravity)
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
  } = options;

  const map = nodeMap ?? new Map(nodes.map((n) => [n.id, n]));

  // 3.1 Estimate radius of connected clusters for the orphan outer ring
  let connectedMaxR = 0;
  let connectedCount = 0;
  for (const n of nodes) {
    if ((n.degree || 0) > 0) {
      connectedCount++;
      const r = Math.hypot(n.x, n.y);
      if (r > connectedMaxR) connectedMaxR = r;
    }
  }
  const orphanRingRadius =
    connectedCount > 0
      ? Math.max(180, connectedMaxR * 1.18 + 85)
      : Math.max(140, Math.sqrt(nodes.length) * 28);

  // 3.2 Centripetal force (connected nodes) & Orphan outer ring force (degree === 0)
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.pinned) continue;

    if ((n.degree || 0) === 0 && !localMode) {
      // Gently pull/push orphans onto the outer ring outside connected clusters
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
    } else {
      const gravity =
        n.id === activeNotePath && localMode ? centerStrength * 2.8 : centerStrength;
      n.vx -= n.x * gravity * alpha;
      n.vy -= n.y * gravity * alpha;
    }
  }

  // 3.3 Barnes-Hut Quadtree Global Repulsion (O(N log N))
  const quadRoot = buildQuadTree(nodes);
  if (quadRoot) {
    const repelAlpha = repelStrength * alpha;
    const thetaSq = theta * theta;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.pinned) continue;
      accumulateRepulsion(quadRoot, i, n, repelAlpha, thetaSq, minDistSq);
    }
  }

  // 3.4 Adaptive Degree-Weighted Spring Force along edges
  for (const edge of edges) {
    const src = map.get(edge.source);
    const tgt = map.get(edge.target);
    if (!src || !tgt) continue;

    const degA = Math.max(1, src.degree || 1);
    const degB = Math.max(1, tgt.degree || 1);

    let targetDist = linkDistance * 0.85;
    if (degA === 1 || degB === 1) {
      targetDist = linkDistance * 0.45;
    } else if (degA > 5 && degB > 5) {
      targetDist = linkDistance * 1.45;
    }

    const dx = tgt.x - src.x;
    const dy = tgt.y - src.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 1e-6) continue;

    const displacement = dist - targetDist;
    // Hub damping: small clusters pull tightly; giant hubs/tags do not collapse the graph
    const baseStrength = edge.type === 'tag' ? 0.14 : 0.19;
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

  // 3.5 Optional Top-Level Folder Gravitation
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

  // 3.6 Velocity Integration, Damping & NaN Guard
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
}

// ---------------------------------------------------------------------------
// 4. Headless Warmup Pre-Layout (Simulated Annealing)
// ---------------------------------------------------------------------------

export interface WarmupOptions extends PhysicsOptions {
  maxTicks?: number;
  maxTimeMs?: number;
  initialAlpha?: number;
}

export function runWarmupLayout(
  nodes: PhysicsNode[],
  edges: GraphEdge[],
  options: WarmupOptions
): number {
  if (nodes.length === 0) return ALPHA_MIN;

  const maxTicks = options.maxTicks ?? 150;
  const maxTimeMs = options.maxTimeMs ?? 250;
  let alpha = options.initialAlpha ?? 1.0;
  const decay = nodes.length > 400 ? 0.965 : 0.972;

  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const startTime = typeof performance !== 'undefined' ? performance.now() : Date.now();

  for (let tick = 0; tick < maxTicks; tick++) {
    if (alpha <= ALPHA_MIN) break;
    stepPhysics(nodes, edges, alpha, options, nodeMap);
    alpha *= decay;

    if ((tick & 7) === 7) {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (now - startTime >= maxTimeMs) {
        break;
      }
    }
  }

  return Math.max(alpha, ALPHA_MIN);
}

// ---------------------------------------------------------------------------
// 5. Initial Node Placement (Connected center spiral, Orphans outer ring)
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
  const outerRadius = Math.max(innerRadius + 110, 220);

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
// 6. Automatic Cluster Coloring (Connected Components + Label Propagation)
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
 * Assigns a harmonious palette color to every connected node based on its cluster.
 * - Orphans (degree === 0) are omitted so they keep the neutral/muted default color.
 * - In `'tags'` mode, notes inherit the color of their primary connected tag cluster.
 * - In `'links'` / `'both'` modes, finds connected components and runs deterministic
 *   label propagation on large components (> 16 nodes) to distinguish sub-clusters.
 */
export function computeClusterColors(
  nodes: GraphNode[],
  edges: GraphEdge[],
  linkMode: GraphLinkMode
): Map<string, string> {
  const colorMap = new Map<string, string>();
  if (nodes.length === 0) return colorMap;

  const adj = new Map<string, string[]>();
  const nodeById = new Map<string, GraphNode>();
  for (const n of nodes) {
    nodeById.set(n.id, n);
    adj.set(n.id, []);
  }
  for (const e of edges) {
    if (!adj.has(e.source) || !adj.has(e.target)) continue;
    adj.get(e.source)!.push(e.target);
    adj.get(e.target)!.push(e.source);
  }

  // In 'tags' mode, color each tag hub deterministically and color notes by their
  // most specific (lowest-degree) connected tag so topic clusters stand out cleanly.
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

  // Connected components BFS
  const visited = new Set<string>();
  const components: string[][] = [];

  for (const n of nodes) {
    if ((n.degree || 0) === 0 || visited.has(n.id)) continue;
    const comp: string[] = [];
    const queue: string[] = [n.id];
    visited.add(n.id);
    while (queue.length > 0) {
      const curr = queue.shift()!;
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

  // Sort components by size descending for stable color assignment
  components.sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));

  let nextColorIdx = 0;
  for (const comp of components) {
    if (comp.length <= 16) {
      const col = CLUSTER_PALETTE[nextColorIdx % CLUSTER_PALETTE.length];
      nextColorIdx++;
      for (const id of comp) {
        colorMap.set(id, col);
      }
    } else {
      // Deterministic label propagation to reveal sub-communities inside giant components
      const labels = new Map<string, string>();
      for (const id of comp) labels.set(id, id);

      const sortedComp = [...comp].sort();
      for (let iter = 0; iter < 8; iter++) {
        let changed = false;
        for (const id of sortedComp) {
          const neighbors = adj.get(id) ?? [];
          if (neighbors.length === 0) continue;
          const counts = new Map<string, number>();
          for (const nb of neighbors) {
            const lbl = labels.get(nb);
            if (!lbl) continue;
            counts.set(lbl, (counts.get(lbl) ?? 0) + 1);
          }
          let bestLabel = labels.get(id)!;
          let bestCount = -1;
          for (const [lbl, cnt] of counts.entries()) {
            if (cnt > bestCount || (cnt === bestCount && lbl < bestLabel)) {
              bestCount = cnt;
              bestLabel = lbl;
            }
          }
          if (bestLabel !== labels.get(id)) {
            labels.set(id, bestLabel);
            changed = true;
          }
        }
        if (!changed) break;
      }

      const labelToColor = new Map<string, string>();
      for (const id of comp) {
        const lbl = labels.get(id)!;
        let col = labelToColor.get(lbl);
        if (!col) {
          col = CLUSTER_PALETTE[nextColorIdx % CLUSTER_PALETTE.length];
          nextColorIdx++;
          labelToColor.set(lbl, col);
        }
        colorMap.set(id, col);
      }
    }
  }

  return colorMap;
}
