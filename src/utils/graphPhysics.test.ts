import { describe, expect, it } from 'vitest';
import type { GraphData, GraphEdge, GraphNode } from '../../shared/types';
import {
  buildQuadTree,
  computeClusterColors,
  filterGraphData,
  getConnectedSubgraph,
  getNodePhysicsRadius,
  initializeNodePositions,
  runIslandWarmupLayout,
  runWarmupLayout,
  stepPhysics,
  type PhysicsNode,
} from './graphPhysics';

function makeNode(
  id: string,
  overrides: Partial<GraphNode> = {}
): GraphNode {
  return {
    id,
    label: id,
    path: id.endsWith('.md') ? id : `${id}.md`,
    type: 'note',
    degree: 0,
    tags: [],
    ...overrides,
  };
}

function makePhysicsNode(
  id: string,
  x: number,
  y: number,
  degree = 0,
  overrides: Partial<PhysicsNode> = {}
): PhysicsNode {
  return {
    ...makeNode(id, { degree }),
    x,
    y,
    vx: 0,
    vy: 0,
    ...overrides,
  };
}

describe('Barnes-Hut Quadtree & Cluster Physics', () => {
  it('applies long-range repulsion between two separated clusters (> 400px apart)', () => {
    // Cluster A centered around (-250, 0), Cluster B centered around (+250, 0) -> 500px apart
    const clusterA = [
      makePhysicsNode('a1', -260, -10, 2),
      makePhysicsNode('a2', -240, 10, 2),
      makePhysicsNode('a3', -250, 0, 2),
    ];
    const clusterB = [
      makePhysicsNode('b1', 260, -10, 2),
      makePhysicsNode('b2', 240, 10, 2),
      makePhysicsNode('b3', 250, 0, 2),
    ];
    const nodes = [...clusterA, ...clusterB];
    const edges: GraphEdge[] = [
      { source: 'a1', target: 'a2', type: 'wikilink' },
      { source: 'a2', target: 'a3', type: 'wikilink' },
      { source: 'b1', target: 'b2', type: 'wikilink' },
      { source: 'b2', target: 'b3', type: 'wikilink' },
    ];

    const centroidX = (list: PhysicsNode[]) =>
      list.reduce((sum, n) => sum + n.x, 0) / list.length;

    const initialSeparation = Math.abs(centroidX(clusterB) - centroidX(clusterA));
    expect(initialSeparation).toBeCloseTo(500, 1);

    // Run pure repulsion + springs (zero centripetal pull so far repulsion is isolated)
    for (let i = 0; i < 15; i++) {
      stepPhysics(nodes, edges, 1.0, {
        centerStrength: 0,
        repelStrength: 3000,
        linkDistance: 60,
        theta: 0.75,
      });
    }

    const finalSeparation = Math.abs(centroidX(clusterB) - centroidX(clusterA));
    expect(finalSeparation).toBeGreaterThan(initialSeparation);
  });

  it('produces no NaN or Infinity values when all nodes start at identical coordinates', () => {
    const nodes: PhysicsNode[] = Array.from({ length: 12 }, (_, idx) =>
      makePhysicsNode(`n${idx}`, 0, 0, idx < 6 ? 2 : 0)
    );
    const edges: GraphEdge[] = [
      { source: 'n0', target: 'n1', type: 'wikilink' },
      { source: 'n1', target: 'n2', type: 'wikilink' },
      { source: 'n2', target: 'n3', type: 'wikilink' },
      { source: 'n3', target: 'n4', type: 'wikilink' },
      { source: 'n4', target: 'n5', type: 'wikilink' },
    ];

    const root = buildQuadTree(nodes);
    expect(root).not.toBeNull();
    expect(root!.mass).toBe(12);

    runWarmupLayout(nodes, edges, {
      centerStrength: 0.018,
      repelStrength: 2400,
      linkDistance: 100,
      maxTicks: 40,
      maxTimeMs: 250,
    });

    for (const n of nodes) {
      expect(Number.isFinite(n.x)).toBe(true);
      expect(Number.isFinite(n.y)).toBe(true);
      expect(Number.isFinite(n.vx)).toBe(true);
      expect(Number.isFinite(n.vy)).toBe(true);
    }

    // Nodes should have separated from (0, 0)
    const maxDist = Math.max(...nodes.map((n) => Math.hypot(n.x, n.y)));
    expect(maxDist).toBeGreaterThan(10);
  });

  it('pushes orphan nodes (degree === 0) onto an outer ring further out than connected clusters', () => {
    const graphNodes: GraphNode[] = [
      // Connected cluster of 6 nodes
      ...Array.from({ length: 6 }, (_, i) => makeNode(`c${i}`, { degree: 2 })),
      // 10 orphan nodes
      ...Array.from({ length: 10 }, (_, i) => makeNode(`o${i}`, { degree: 0 })),
    ];
    const edges: GraphEdge[] = [
      { source: 'c0', target: 'c1', type: 'wikilink' },
      { source: 'c1', target: 'c2', type: 'wikilink' },
      { source: 'c2', target: 'c3', type: 'wikilink' },
      { source: 'c3', target: 'c4', type: 'wikilink' },
      { source: 'c4', target: 'c5', type: 'wikilink' },
      { source: 'c5', target: 'c0', type: 'wikilink' },
    ];

    const simNodes = initializeNodePositions(graphNodes, new Map(), null, false);
    runWarmupLayout(simNodes, edges, {
      centerStrength: 0.02,
      repelStrength: 2200,
      linkDistance: 80,
      maxTicks: 140,
      maxTimeMs: 250,
    });

    const connected = simNodes.filter((n) => n.degree > 0);
    const orphans = simNodes.filter((n) => n.degree === 0);

    const avgConnectedR =
      connected.reduce((sum, n) => sum + Math.hypot(n.x, n.y), 0) / connected.length;
    const avgOrphanR =
      orphans.reduce((sum, n) => sum + Math.hypot(n.x, n.y), 0) / orphans.length;

    expect(avgOrphanR).toBeGreaterThan(avgConnectedR * 1.4);
  });

  it('pulls notes in the same top-level folder closer when groupByFolder is enabled', () => {
    const makePair = () => [
      makePhysicsNode('work1', -200, 0, 0, { folder: 'Work/SubA', path: 'Work/SubA/1.md' }),
      makePhysicsNode('work2', 200, 0, 0, { folder: 'Work/SubB', path: 'Work/SubB/2.md' }),
    ];

    const withoutFolder = makePair();
    const withFolder = makePair();

    for (let i = 0; i < 20; i++) {
      stepPhysics(withoutFolder, [], 1.0, {
        centerStrength: 0,
        repelStrength: 0,
        linkDistance: 100,
        groupByFolder: false,
        localMode: true,
      });
      stepPhysics(withFolder, [], 1.0, {
        centerStrength: 0,
        repelStrength: 0,
        linkDistance: 100,
        groupByFolder: true,
        localMode: true,
      });
    }

    const distWithout = Math.hypot(
      withoutFolder[0].x - withoutFolder[1].x,
      withoutFolder[0].y - withoutFolder[1].y
    );
    const distWith = Math.hypot(
      withFolder[0].x - withFolder[1].x,
      withFolder[0].y - withFolder[1].y
    );

    expect(distWith).toBeLessThan(distWithout);
  });
});

describe('3-Way Link/Tag Filtering, Dynamic Degrees & Negation', () => {
  const sampleGraph: GraphData = {
    nodes: [
      makeNode('noteA', { degree: 2, tags: ['python', 'todo'] }),
      makeNode('noteB', { degree: 1, tags: [] }), // wiki-linked to noteA, but NO tags!
      makeNode('noteC', { degree: 2, tags: ['cooking', 'todo'] }),
      makeNode('noteOrphan', { degree: 0, tags: [] }),
      { id: 'tag:#python', label: '#python', type: 'tag', degree: 1 },
      { id: 'tag:#cooking', label: '#cooking', type: 'tag', degree: 1 },
      { id: 'tag:#todo', label: '#todo', type: 'tag', degree: 2 },
    ],
    edges: [
      { source: 'noteA', target: 'noteB', type: 'wikilink' },
      { source: 'noteA', target: 'tag:#python', type: 'tag' },
      { source: 'noteA', target: 'tag:#todo', type: 'tag' },
      { source: 'noteC', target: 'tag:#cooking', type: 'tag' },
      { source: 'noteC', target: 'tag:#todo', type: 'tag' },
    ],
    tags: [
      { tag: 'python', count: 1 },
      { tag: 'cooking', count: 1 },
      { tag: 'todo', count: 2 },
    ],
  };

  it('mode "links": excludes tag nodes and tag edges and recalculates degrees from wikilinks only', () => {
    const res = filterGraphData(sampleGraph, {
      linkMode: 'links',
      showUnresolved: false,
      showOrphans: true,
      filterQuery: '',
    });

    expect(res.nodes.some((n) => n.type === 'tag')).toBe(false);
    expect(res.edges.every((e) => e.type === 'wikilink')).toBe(true);
    expect(res.edges).toHaveLength(1);

    const byId = new Map(res.nodes.map((n) => [n.id, n]));
    expect(byId.get('noteA')?.degree).toBe(1);
    expect(byId.get('noteB')?.degree).toBe(1);
    // noteC only had tag edges, so in 'links' mode its degree is 0
    expect(byId.get('noteC')?.degree).toBe(0);
    expect(byId.get('noteOrphan')?.degree).toBe(0);
  });

  it('mode "both": includes both wikilink and tag edges with combined degrees', () => {
    const res = filterGraphData(sampleGraph, {
      linkMode: 'both',
      showUnresolved: false,
      showOrphans: false,
      filterQuery: '',
    });

    const byId = new Map(res.nodes.map((n) => [n.id, n]));
    expect(byId.has('noteOrphan')).toBe(false);
    expect(byId.get('noteA')?.degree).toBe(3); // noteB + #python + #todo
    expect(byId.get('noteB')?.degree).toBe(1); // noteA
    expect(byId.get('noteC')?.degree).toBe(2); // #cooking + #todo
    expect(byId.get('tag:#todo')?.degree).toBe(2);
    expect(res.edges).toHaveLength(5);
  });

  it('mode "tags": excludes wikilinks and marks wiki-only notes as orphans (degree === 0)', () => {
    const withOrphans = filterGraphData(sampleGraph, {
      linkMode: 'tags',
      showUnresolved: false,
      showOrphans: true,
      filterQuery: '',
    });

    expect(withOrphans.edges.every((e) => e.type === 'tag')).toBe(true);
    const byId = new Map(withOrphans.nodes.map((n) => [n.id, n]));
    // noteB has a wikilink to noteA, but NO tags -> degree === 0 in 'tags' mode
    expect(byId.get('noteB')?.degree).toBe(0);
    expect(byId.get('noteA')?.degree).toBe(2);

    const withoutOrphans = filterGraphData(sampleGraph, {
      linkMode: 'tags',
      showUnresolved: false,
      showOrphans: false,
      filterQuery: '',
    });
    expect(withoutOrphans.nodes.some((n) => n.id === 'noteB')).toBe(false);
    expect(withoutOrphans.nodes.some((n) => n.id === 'noteOrphan')).toBe(false);
    expect(withoutOrphans.nodes.some((n) => n.id === 'noteA')).toBe(true);
  });

  it('supports negative meta-tag filters (-tag:#todo / -#todo) to split unrelated clusters', () => {
    const res1 = filterGraphData(sampleGraph, {
      linkMode: 'tags',
      showUnresolved: false,
      showOrphans: false,
      filterQuery: '-tag:#todo',
    });
    const res2 = filterGraphData(sampleGraph, {
      linkMode: 'tags',
      showUnresolved: false,
      showOrphans: false,
      filterQuery: '-#todo',
    });

    for (const res of [res1, res2]) {
      expect(res.nodes.some((n) => n.id === 'tag:#todo')).toBe(false);
      // noteA and noteC remain via #python and #cooking, no longer bridged by #todo
      expect(res.nodes.some((n) => n.id === 'noteA')).toBe(true);
      expect(res.nodes.some((n) => n.id === 'noteC')).toBe(true);
      expect(res.edges.some((e) => e.target === 'tag:#todo')).toBe(false);
    }
  });
});

describe('Automatic Cluster Coloring', () => {
  it('assigns distinct colors to separate clusters and leaves orphans uncolored', () => {
    const nodes: GraphNode[] = [
      makeNode('a1', { degree: 1 }),
      makeNode('a2', { degree: 1 }),
      makeNode('b1', { degree: 1 }),
      makeNode('b2', { degree: 1 }),
      makeNode('orphan', { degree: 0 }),
    ];
    const edges: GraphEdge[] = [
      { source: 'a1', target: 'a2', type: 'wikilink' },
      { source: 'b1', target: 'b2', type: 'wikilink' },
    ];

    const colors = computeClusterColors(nodes, edges, 'links');
    expect(colors.get('a1')).toBeDefined();
    expect(colors.get('a1')).toBe(colors.get('a2'));
    expect(colors.get('b1')).toBeDefined();
    expect(colors.get('b1')).toBe(colors.get('b2'));
    expect(colors.get('a1')).not.toBe(colors.get('b1'));
    expect(colors.has('orphan')).toBe(false);
  });
});

describe('Component Circle Packing, Sub-Community Separation & Transitive Subgraph', () => {
  function buildFourDisconnectedComponents() {
    const sizes = [10, 8, 7, 6];
    const nodes: PhysicsNode[] = [];
    const edges: GraphEdge[] = [];

    sizes.forEach((size, compIdx) => {
      for (let i = 0; i < size; i++) {
        nodes.push(makePhysicsNode(`comp${compIdx}_n${i}`, 0, 0, 2));
      }
      for (let i = 0; i < size; i++) {
        const next = (i + 1) % size;
        edges.push({
          source: `comp${compIdx}_n${i}`,
          target: `comp${compIdx}_n${next}`,
          type: 'wikilink',
        });
        // Add hub chord for realistic cluster density
        if (i > 1 && i < size - 1) {
          edges.push({
            source: `comp${compIdx}_n0`,
            target: `comp${compIdx}_n${i}`,
            type: 'wikilink',
          });
        }
      }
    });

    // Recompute degrees accurately
    const deg = new Map<string, number>();
    for (const e of edges) {
      deg.set(e.source, (deg.get(e.source) ?? 0) + 1);
      deg.set(e.target, (deg.get(e.target) ?? 0) + 1);
    }
    for (const n of nodes) n.degree = deg.get(n.id) ?? 0;

    return { nodes, edges };
  }

  function measureBoundingCircle(ids: string[], nodeMap: Map<string, PhysicsNode>) {
    let sx = 0;
    let sy = 0;
    for (const id of ids) {
      const n = nodeMap.get(id)!;
      sx += n.x;
      sy += n.y;
    }
    const cx = sx / ids.length;
    const cy = sy / ids.length;
    let maxR = 0;
    for (const id of ids) {
      const n = nodeMap.get(id)!;
      const d = Math.hypot(n.x - cx, n.y - cy) + getNodePhysicsRadius(n);
      if (d > maxR) maxR = d;
    }
    return { cx, cy, r: maxR };
  }

  it('Test 1 (No Island Overlap): packs 4 disconnected components with strictly non-overlapping bounding circles', () => {
    const { nodes, edges } = buildFourDisconnectedComponents();
    const res = runIslandWarmupLayout(nodes, edges, {
      centerStrength: 0.018,
      repelStrength: 2400,
      linkDistance: 100,
      maxTicks: 150,
      maxTimeMs: 300,
    });

    expect(res.islands).toHaveLength(4);
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));

    for (let i = 0; i < res.islands.length; i++) {
      for (let j = i + 1; j < res.islands.length; j++) {
        const a = measureBoundingCircle(res.islands[i].nodeIds, nodeMap);
        const b = measureBoundingCircle(res.islands[j].nodeIds, nodeMap);
        const dist = Math.hypot(a.cx - b.cx, a.cy - b.cy);
        expect(dist).toBeGreaterThanOrEqual(a.r + b.r);
      }
    }
  });

  it('Test 2 (Sub-Community Separation): separates two 8-node cliques connected by a single bridge edge', () => {
    const nodes: PhysicsNode[] = [];
    const edges: GraphEdge[] = [];

    // Clique A (8 nodes, fully connected)
    for (let i = 0; i < 8; i++) nodes.push(makePhysicsNode(`A${i}`, 0, 0, 7));
    for (let i = 0; i < 8; i++) {
      for (let j = i + 1; j < 8; j++) {
        edges.push({ source: `A${i}`, target: `A${j}`, type: 'wikilink' });
      }
    }

    // Clique B (8 nodes, fully connected)
    for (let i = 0; i < 8; i++) nodes.push(makePhysicsNode(`B${i}`, 0, 0, 7));
    for (let i = 0; i < 8; i++) {
      for (let j = i + 1; j < 8; j++) {
        edges.push({ source: `B${i}`, target: `B${j}`, type: 'wikilink' });
      }
    }

    // Single bridge edge between A0 and B0
    edges.push({ source: 'A0', target: 'B0', type: 'wikilink' });
    nodes[0].degree = 8;
    nodes[8].degree = 8;

    const res = runIslandWarmupLayout(nodes, edges, {
      centerStrength: 0.018,
      repelStrength: 2400,
      linkDistance: 100,
      maxTicks: 160,
      maxTimeMs: 300,
    });

    expect(res.islands).toHaveLength(1);
    const cliqueA = nodes.slice(0, 8);
    const cliqueB = nodes.slice(8, 16);

    // Sub-community IDs should cleanly distinguish both cliques
    expect(cliqueA[0].communityId).toBeDefined();
    expect(cliqueB[0].communityId).toBeDefined();
    expect(cliqueA[0].communityId).not.toBe(cliqueB[0].communityId);

    const centroid = (list: PhysicsNode[]) => ({
      x: list.reduce((s, n) => s + n.x, 0) / list.length,
      y: list.reduce((s, n) => s + n.y, 0) / list.length,
    });
    const avgPairwiseDist = (list: PhysicsNode[]) => {
      let sum = 0;
      let count = 0;
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          sum += Math.hypot(list[i].x - list[j].x, list[i].y - list[j].y);
          count++;
        }
      }
      return sum / count;
    };

    const cA = centroid(cliqueA);
    const cB = centroid(cliqueB);
    const interCentroidDist = Math.hypot(cA.x - cB.x, cA.y - cB.y);
    const intraA = avgPairwiseDist(cliqueA);
    const intraB = avgPairwiseDist(cliqueB);

    expect(interCentroidDist).toBeGreaterThan(Math.max(intraA, intraB) * 1.8);
  });

  it('Test 3 (No Snap-Back to Origin): keeps packed islands collision-free across 50 live ticks', () => {
    const { nodes, edges } = buildFourDisconnectedComponents();
    const res = runIslandWarmupLayout(nodes, edges, {
      centerStrength: 0.018,
      repelStrength: 2400,
      linkDistance: 100,
      maxTicks: 150,
      maxTimeMs: 300,
    });

    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    let alpha = 0.5;
    for (let tick = 0; tick < 50; tick++) {
      stepPhysics(
        nodes,
        edges,
        alpha,
        {
          centerStrength: 0.018,
          repelStrength: 2400,
          linkDistance: 100,
          islands: res.islands,
        },
        nodeMap
      );
      alpha = Math.max(0.05, alpha * 0.97);
    }

    for (let i = 0; i < res.islands.length; i++) {
      for (let j = i + 1; j < res.islands.length; j++) {
        const a = measureBoundingCircle(res.islands[i].nodeIds, nodeMap);
        const b = measureBoundingCircle(res.islands[j].nodeIds, nodeMap);
        const dist = Math.hypot(a.cx - b.cx, a.cy - b.cy);
        expect(dist).toBeGreaterThanOrEqual(a.r + b.r);
      }
    }
  });

  it('Test 4 (Transitive Right-Click Spotlight getConnectedSubgraph): collects all multi-hop nodes and edges safely across cycles', () => {
    const edges = [
      { source: 'A', target: 'B' }, // 0
      { source: 'B', target: 'C' }, // 1
      { source: 'C', target: 'D' }, // 2
      { source: 'B', target: 'E' }, // 3
      { source: 'D', target: 'A' }, // 4 (cycle!)
      { source: 'X', target: 'Y' }, // 5 (disconnected component)
    ];

    const sub = getConnectedSubgraph('A', edges);
    expect(Array.from(sub.nodeIds).sort()).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(sub.nodeIds.has('X')).toBe(false);
    expect(sub.nodeIds.has('Y')).toBe(false);
    expect(Array.from(sub.edgeIndices).sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4]);
    expect(sub.edgeIndices.has(5)).toBe(false);
  });

  it('Test 5 (Drag Back to Center & Stable Orphan Ring): dragging a node out and back to center does not ratchet islands or expand the orphan ring', () => {
    const { nodes: clusterNodes, edges } = buildFourDisconnectedComponents();
    const orphans = Array.from({ length: 12 }, (_, i) => makePhysicsNode(`orphan_${i}`, 0, 0, 0));
    const nodes = [...clusterNodes, ...orphans];

    const res = runIslandWarmupLayout(nodes, edges, {
      centerStrength: 0.018,
      repelStrength: 2400,
      linkDistance: 100,
      maxTicks: 150,
      maxTimeMs: 300,
    });

    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    const initialOrphanAvgR =
      orphans.reduce((s, n) => s + Math.hypot(n.x, n.y), 0) / orphans.length;

    // Pick a node from an outer island, drag it far out to (900, 0) for 15 ticks
    const targetIsland = res.islands[res.islands.length - 1];
    const draggedNode = nodeMap.get(targetIsland.nodeIds[0])!;
    draggedNode.pinned = true;
    draggedNode.x = 900;
    draggedNode.y = 0;

    for (let t = 0; t < 15; t++) {
      stepPhysics(nodes, edges, 0.35, {
        centerStrength: 0.018,
        repelStrength: 2400,
        linkDistance: 100,
        islands: res.islands,
      }, nodeMap);
    }

    const distAfterDragOut = Math.hypot(targetIsland.homeX, targetIsland.homeY);

    // Now drag the node back toward (0, 0) for 25 ticks
    draggedNode.x = 0;
    draggedNode.y = 0;
    for (let t = 0; t < 25; t++) {
      stepPhysics(nodes, edges, 0.35, {
        centerStrength: 0.018,
        repelStrength: 2400,
        linkDistance: 100,
        islands: res.islands,
      }, nodeMap);
    }
    draggedNode.pinned = false;

    const distAfterDragBack = Math.hypot(targetIsland.homeX, targetIsland.homeY);
    expect(distAfterDragBack).toBeLessThan(distAfterDragOut);

    // Settle 30 more ticks and verify orphan ring did not balloon endlessly
    for (let t = 0; t < 30; t++) {
      stepPhysics(nodes, edges, 0.25, {
        centerStrength: 0.018,
        repelStrength: 2400,
        linkDistance: 100,
        islands: res.islands,
      }, nodeMap);
    }

    const finalOrphanAvgR =
      orphans.reduce((s, n) => s + Math.hypot(n.x, n.y), 0) / orphans.length;
    expect(finalOrphanAvgR).toBeLessThan(initialOrphanAvgR * 1.5);
  });
});
