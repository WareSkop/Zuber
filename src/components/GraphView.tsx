import React, { useEffect, useRef, useState, useMemo, useCallback } from 'react';
import {
  Compass,
  Hash,
  Link2,
  Maximize2,
  RotateCcw,
  Search,
  ZoomIn,
  ZoomOut,
  Sliders,
  Plus,
  Trash2,
  ExternalLink,
  X,
} from 'lucide-react';
import type { GraphData, GraphNode } from '../../shared/types';
import { useTranslation } from '../i18n';
import {
  ALPHA_MIN,
  computeClusterColors,
  filterGraphData,
  getConnectedSubgraph,
  initializeNodePositions,
  runIslandWarmupLayout,
  stepPhysics,
  type ComponentIsland,
  type GraphLinkMode,
  type PhysicsNode,
} from '../utils/graphPhysics';

export type { GraphLinkMode };

export interface GraphGroup {
  id: string;
  query: string;
  color: string;
}

export interface GraphSettings {
  filterQuery: string;
  linkMode: GraphLinkMode;
  showUnresolved: boolean;
  showOrphans: boolean;
  groupByFolder: boolean;
  autoColorClusters: boolean;
  groups: GraphGroup[];
  nodeSizeMultiplier: number;
  textFadeThreshold: number;
  centerStrength: number;
  repelStrength: number;
  linkDistance: number;
}

const DEFAULT_GRAPH_SETTINGS: GraphSettings = {
  filterQuery: '',
  linkMode: 'links',
  showUnresolved: false,
  showOrphans: true,
  groupByFolder: false,
  autoColorClusters: true,
  groups: [
    { id: '1', query: 'path:attachments', color: '#f59e0b' },
  ],
  nodeSizeMultiplier: 1.0,
  textFadeThreshold: 0.55,
  centerStrength: 0.018,
  repelStrength: 2400,
  linkDistance: 100,
};

const STORAGE_KEY = 'zuber_graph_settings';

function isValidLinkMode(val: unknown): val is GraphLinkMode {
  return val === 'links' || val === 'both' || val === 'tags';
}

function loadGraphSettings(): GraphSettings {
  try {
    const raw =
      localStorage.getItem(STORAGE_KEY) ||
      localStorage.getItem('knowmesh_graph_settings') ||
      localStorage.getItem('basalt_graph_settings');
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      // Migrate legacy boolean showTags -> 3-way linkMode
      const migratedLinkMode: GraphLinkMode = isValidLinkMode(parsed.linkMode)
        ? parsed.linkMode
        : parsed.showTags === true
          ? 'both'
          : 'links';
      const merged: GraphSettings = {
        ...DEFAULT_GRAPH_SETTINGS,
        ...(parsed as Partial<GraphSettings>),
        linkMode: migratedLinkMode,
      };
      delete (merged as unknown as Record<string, unknown>).showTags;
      return merged;
    }
  } catch {
    // Ignore error
  }
  return { ...DEFAULT_GRAPH_SETTINGS };
}

function saveGraphSettings(settings: GraphSettings) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore error
  }
}

export function matchNodeGroup(node: GraphNode, groups: GraphGroup[]): string | null {
  for (const g of groups) {
    const q = g.query.trim();
    if (!q) continue;

    if (q.toLowerCase().startsWith('path:')) {
      const sub = q.slice(5).trim().toLowerCase();
      const nodePath = (node.path || node.id).toLowerCase();
      if (nodePath.includes(sub)) return g.color;
    } else if (q.startsWith('#') || q.toLowerCase().startsWith('tag:')) {
      const tagSub = (q.startsWith('#') ? q.slice(1) : q.slice(4)).trim().toLowerCase();
      if (
        node.tags &&
        node.tags.some(
          (t) => t.toLowerCase() === tagSub || t.toLowerCase() === `#${tagSub}`
        )
      ) {
        return g.color;
      }
      if (
        node.type === 'tag' &&
        node.label.toLowerCase().replace(/^#+/, '') === tagSub
      ) {
        return g.color;
      }
    } else {
      if (node.label.toLowerCase().includes(q.toLowerCase())) {
        return g.color;
      }
    }
  }
  return null;
}

interface GraphViewProps {
  graphData: GraphData;
  activeNotePath: string | null;
  isLocalGraph?: boolean;
  onSelectNote: (pathOrTitle: string, isUnresolved?: boolean, event?: { altKey?: boolean; preventDefault?: () => void }) => void;
  onSelectTag?: (tag: string) => void;
}

type SimNode = PhysicsNode;

const GraphViewImpl: React.FC<GraphViewProps> = ({
  graphData,
  activeNotePath,
  isLocalGraph = false,
  onSelectNote,
  onSelectTag,
}) => {
  const { t } = useTranslation();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [settings, setSettings] = useState<GraphSettings>(() => {
    const init = loadGraphSettings();
    if (isLocalGraph) {
      init.linkMode = 'both';
    }
    return init;
  });

  const [localMode, setLocalMode] = useState(isLocalGraph);
  const [showControls, setShowControls] = useState(false);
  const [controlsTab, setControlsTab] = useState<'filter' | 'groups' | 'physics'>('filter');
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [pinnedRootId, setPinnedRootId] = useState<string | null>(null);
  const [touchSelectedNode, setTouchSelectedNode] = useState<SimNode | null>(null);
  const [themeVersion, setThemeVersion] = useState(0);

  const alphaRef = useRef(1.0);
  const wakeUpRef = useRef<() => void>(() => {});
  const transformRef = useRef({ x: 0, y: 0, scale: isLocalGraph ? 0.95 : 0.75 });
  const islandsRef = useRef<ComponentIsland[]>([]);

  // Listen for theme attribute changes on document.documentElement
  useEffect(() => {
    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === 'attributes' && (m.attributeName === 'data-theme' || m.attributeName === 'class')) {
          setThemeVersion((v) => v + 1);
          alphaRef.current = Math.max(alphaRef.current, 0.2);
          wakeUpRef.current();
        }
      }
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class'] });
    return () => observer.disconnect();
  }, []);

  // Update settings with persistence
  const updateSettings = useCallback((updater: (prev: GraphSettings) => GraphSettings) => {
    setSettings((prev) => {
      const next = updater(prev);
      saveGraphSettings(next);
      return next;
    });
    alphaRef.current = Math.max(alphaRef.current, 0.4);
    wakeUpRef.current();
  }, []);

  // Sync prop changes for local graph
  useEffect(() => {
    setLocalMode(isLocalGraph);
    if (isLocalGraph) {
      transformRef.current.scale = 0.95;
    }
    alphaRef.current = 1.0;
    wakeUpRef.current();
  }, [isLocalGraph]);

  // Filter nodes & edges based on 3-way linkMode, negation queries, and local/global mode
  const filteredGraph = useMemo(() => {
    return filterGraphData(graphData, {
      linkMode: settings.linkMode,
      showUnresolved: settings.showUnresolved,
      showOrphans: settings.showOrphans,
      filterQuery: settings.filterQuery,
      localMode,
      activeNotePath,
    });
  }, [
    graphData,
    settings.linkMode,
    settings.showUnresolved,
    settings.showOrphans,
    settings.filterQuery,
    localMode,
    activeNotePath,
  ]);

  // Automatic cluster colors (connected components + sub-communities / tag clusters)
  const clusterColorMap = useMemo(() => {
    if (!settings.autoColorClusters) return new Map<string, string>();
    return computeClusterColors(
      filteredGraph.nodes,
      filteredGraph.edges,
      settings.linkMode
    );
  }, [filteredGraph, settings.autoColorClusters, settings.linkMode]);

  // Transitive connected subgraph for right-click network spotlight
  const pinnedSubgraph = useMemo(() => {
    if (!pinnedRootId) return null;
    if (!filteredGraph.nodes.some((n) => n.id === pinnedRootId)) return null;
    return getConnectedSubgraph(pinnedRootId, filteredGraph.edges);
  }, [pinnedRootId, filteredGraph]);

  // Clear pinned spotlight if the pinned root node is filtered out
  useEffect(() => {
    if (pinnedRootId && !filteredGraph.nodes.some((n) => n.id === pinnedRootId)) {
      setPinnedRootId(null);
    }
  }, [pinnedRootId, filteredGraph]);

  // Escape key resets right-click network spotlight
  useEffect(() => {
    if (!pinnedRootId) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPinnedRootId(null);
        wakeUpRef.current();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [pinnedRootId]);

  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const simNodesRef = useRef<SimNode[]>([]);
  const dragStateRef = useRef<{
    type: 'none' | 'pan' | 'node';
    nodeId?: string;
    startX: number;
    startY: number;
    downX: number;
    downY: number;
    moved: boolean;
    startTime: number;
  }>({ type: 'none', startX: 0, startY: 0, downX: 0, downY: 0, moved: false, startTime: 0 });

  // Pinch-to-zoom state
  const touchStateRef = useRef<{
    initialDist: number;
    initialScale: number;
    centerScreenX: number;
    centerScreenY: number;
  } | null>(null);

  // Initialize node positions and run 2-stage collision-free island warmup before first paint
  useEffect(() => {
    const prevMap = new Map(simNodesRef.current.map((n) => [n.id, n]));
    const nextNodes = initializeNodePositions(
      filteredGraph.nodes,
      prevMap,
      activeNotePath,
      localMode
    );

    const cur = settingsRef.current;
    const warmup = runIslandWarmupLayout(nextNodes, filteredGraph.edges, {
      centerStrength: cur.centerStrength,
      repelStrength: cur.repelStrength,
      linkDistance: cur.linkDistance,
      groupByFolder: cur.groupByFolder,
      localMode,
      activeNotePath,
      maxTicks: 160,
      maxTimeMs: 300,
      initialAlpha: 1.0,
    });

    simNodesRef.current = nextNodes;
    islandsRef.current = warmup.islands;
    alphaRef.current = Math.max(warmup.alpha, 0.08);
    wakeUpRef.current();
  }, [filteredGraph, activeNotePath, localMode]);

  // Main Render & Simulation Loop
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let animationFrameId: number | null = null;
    let needsDraw = true;

    const scheduleFrame = () => {
      if (animationFrameId === null) {
        animationFrameId = requestAnimationFrame(renderLoop);
      }
    };

    wakeUpRef.current = () => {
      needsDraw = true;
      scheduleFrame();
    };

    const renderLoop = () => {
      animationFrameId = null;
      const rect = canvas.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;

      const dpr = window.devicePixelRatio || 1;
      if (
        canvas.width !== Math.floor(rect.width * dpr) ||
        canvas.height !== Math.floor(rect.height * dpr)
      ) {
        canvas.width = Math.floor(rect.width * dpr);
        canvas.height = Math.floor(rect.height * dpr);
      }

      const width = rect.width;
      const height = rect.height;
      const nodes = simNodesRef.current;
      const edges = filteredGraph.edges;
      const nodeMap = new Map(nodes.map((n) => [n.id, n]));
      const alpha = alphaRef.current;

      // -------------------------------------------------------------
      // 1. Physics Step (Island Home Gravity + Barnes-Hut + Separation)
      // -------------------------------------------------------------
      if (alpha > ALPHA_MIN) {
        stepPhysics(
          nodes,
          edges,
          alpha,
          {
            centerStrength: settings.centerStrength,
            repelStrength: settings.repelStrength,
            linkDistance: settings.linkDistance,
            groupByFolder: settings.groupByFolder,
            localMode,
            activeNotePath,
            islands: islandsRef.current,
          },
          nodeMap
        );

        const nextAlpha = alpha * (nodes.length > 400 ? 0.94 : 0.96);
        alphaRef.current = nextAlpha <= ALPHA_MIN ? 0 : nextAlpha;
        needsDraw = true;
      }

      if (!needsDraw) return;
      needsDraw = false;

      // -------------------------------------------------------------
      // 2. Screen-Space Rendering (Semantic Zoom)
      // -------------------------------------------------------------
      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, width, height);

      const scale = transformRef.current.scale;
      const panX = transformRef.current.x;
      const panY = transformRef.current.y;

      const toScreenX = (wx: number) => wx * scale + width / 2 + panX;
      const toScreenY = (wy: number) => wy * scale + height / 2 + panY;

      // Calculate screen positions and radii for each node
      for (const n of nodes) {
        n.screenX = toScreenX(n.x);
        n.screenY = toScreenY(n.y);
        const baseRadius = 2.8 + Math.log(1 + (n.degree || 0)) * 1.6;
        n.drawRadius = Math.min(
          14,
          Math.max(
            2.0,
            baseRadius * Math.pow(scale, 0.35) * settings.nodeSizeMultiplier
          )
        );
      }

      // Highlight / spotlight calculations:
      // Right-click pinned transitive subgraph takes precedence over 1-hop hover spotlight
      const isPinnedActive = Boolean(pinnedRootId && pinnedSubgraph);
      const hoverSpotlightId = !isPinnedActive
        ? hoveredNodeId || touchSelectedNode?.id || null
        : null;
      const hasSpotlight = isPinnedActive || hoverSpotlightId !== null;

      const highlightedSet = new Set<string>();
      if (isPinnedActive && pinnedSubgraph) {
        for (const id of pinnedSubgraph.nodeIds) highlightedSet.add(id);
      } else if (hoverSpotlightId) {
        highlightedSet.add(hoverSpotlightId);
        for (const e of edges) {
          if (e.source === hoverSpotlightId) highlightedSet.add(e.target);
          if (e.target === hoverSpotlightId) highlightedSet.add(e.source);
        }
      }

      const computedStyle = getComputedStyle(document.documentElement);
      const activeColor =
        computedStyle.getPropertyValue('--accent-color').trim() || '#d4af37';
      const secondaryColor =
        computedStyle.getPropertyValue('--accent-secondary').trim() || '#29b6c8';
      const textColor =
        computedStyle.getPropertyValue('--text-primary').trim() || '#e6edf3';
      const mutedColor =
        computedStyle.getPropertyValue('--text-muted').trim() || '#8b949e';
      const defaultNodeColor =
        computedStyle.getPropertyValue('--text-secondary').trim() || '#9ca3af';
      const edgeBaseColor =
        computedStyle.getPropertyValue('--border-color').trim() || 'rgba(145, 155, 175, 0.22)';
      const spotlightBg =
        computedStyle.getPropertyValue('--bg-secondary').trim() || 'rgba(15, 23, 42, 0.85)';

      // 2.1 Draw edges (length-aware dimming; full clarity inside pinned subgraph / hover)
      const shortEdgeRef = Math.max(48, settings.linkDistance * scale * 1.05);
      const longEdgeRef = Math.max(shortEdgeRef * 3.5, Math.min(width, height) * 0.45);
      const edgeSpan = Math.max(1, longEdgeRef - shortEdgeRef);

      for (let edgeIdx = 0; edgeIdx < edges.length; edgeIdx++) {
        const edge = edges[edgeIdx];
        const src = nodeMap.get(edge.source);
        const tgt = nodeMap.get(edge.target);
        if (!src || !tgt || src.screenX == null || tgt.screenX == null) continue;

        const isPinnedEdge = Boolean(isPinnedActive && pinnedSubgraph?.edgeIndices.has(edgeIdx));
        const isHoverEdge =
          !isPinnedActive &&
          hoverSpotlightId !== null &&
          (edge.source === hoverSpotlightId || edge.target === hoverSpotlightId);
        const isHighlighted = isPinnedEdge || isHoverEdge;
        const isDimmed = hasSpotlight && !isHighlighted;

        ctx.beginPath();
        ctx.moveTo(src.screenX, src.screenY!);
        ctx.lineTo(tgt.screenX, tgt.screenY!);

        if (isPinnedEdge) {
          const srcClusterColor = settings.autoColorClusters
            ? clusterColorMap.get(edge.source)
            : undefined;
          const tgtClusterColor = settings.autoColorClusters
            ? clusterColorMap.get(edge.target)
            : undefined;
          const sameClusterColor =
            srcClusterColor && srcClusterColor === tgtClusterColor ? srcClusterColor : null;
          ctx.strokeStyle =
            edge.source === pinnedRootId || edge.target === pinnedRootId
              ? activeColor
              : sameClusterColor || (edge.type === 'tag' ? secondaryColor : activeColor);
          ctx.lineWidth = 1.4;
          ctx.globalAlpha = 0.85;
        } else if (isHoverEdge) {
          ctx.strokeStyle = edge.type === 'tag' ? secondaryColor : activeColor;
          ctx.lineWidth = 1.6;
          ctx.globalAlpha = 1.0;
        } else if (isDimmed) {
          ctx.strokeStyle = edgeBaseColor;
          ctx.lineWidth = 0.6;
          ctx.globalAlpha = isPinnedActive ? 0.1 : 0.08;
        } else {
          const screenLen = Math.hypot(tgt.screenX - src.screenX, tgt.screenY! - src.screenY!);
          const lenFactor = Math.max(0, Math.min(1, (screenLen - shortEdgeRef) / edgeSpan));
          // Short intra-cluster edges stay crisp (~0.75); long cross-links fade to 0.08
          const lengthAlpha = 0.75 - lenFactor * 0.67;

          const srcClusterColor = settings.autoColorClusters
            ? clusterColorMap.get(edge.source)
            : undefined;
          const tgtClusterColor = settings.autoColorClusters
            ? clusterColorMap.get(edge.target)
            : undefined;
          const sameClusterColor =
            srcClusterColor && srcClusterColor === tgtClusterColor ? srcClusterColor : null;

          ctx.strokeStyle = sameClusterColor
            ? sameClusterColor
            : edge.type === 'tag'
              ? secondaryColor
              : edgeBaseColor;
          ctx.lineWidth = lenFactor > 0.6 ? 0.65 : 0.85;
          ctx.globalAlpha = lengthAlpha;
        }

        ctx.stroke();
      }

      // 2.2 Draw nodes
      for (const n of nodes) {
        if (n.screenX == null || n.screenY == null || n.drawRadius == null) continue;

        const isPinnedRoot = isPinnedActive && n.id === pinnedRootId;
        const isSpecial =
          n.id === activeNotePath ||
          n.id === hoverSpotlightId ||
          isPinnedRoot ||
          (isPinnedActive && n.id === hoveredNodeId && highlightedSet.has(n.id));
        const isConnected = highlightedSet.has(n.id);
        const isDimmed = hasSpotlight && !isConnected;
        const isTag = n.type === 'tag';

        // Determine node color (manual groups always take precedence over auto-clustering)
        let nodeColor = defaultNodeColor;
        const groupColor = matchNodeGroup(n, settings.groups);
        const clusterColor = settings.autoColorClusters
          ? clusterColorMap.get(n.id)
          : undefined;

        if (groupColor) {
          nodeColor = groupColor;
        } else if (n.id === activeNotePath) {
          nodeColor = activeColor;
        } else if (n.type === 'unresolved') {
          nodeColor = mutedColor;
        } else if (clusterColor) {
          nodeColor = clusterColor;
        } else if (isTag) {
          nodeColor = secondaryColor;
        }

        ctx.save();
        ctx.globalAlpha = isDimmed
          ? isPinnedActive
            ? 0.11
            : 0.15
          : isPinnedActive
            ? 1.0
            : n.type === 'unresolved'
              ? 0.45
              : (n.degree || 0) === 0
                ? 0.72
                : 1.0;

        if (isTag) {
          // Render #Tag nodes as distinct accented diamonds with outer ring
          const r = n.drawRadius * 1.22;
          if (isSpecial) {
            ctx.beginPath();
            ctx.moveTo(n.screenX, n.screenY - (r + 4.5));
            ctx.lineTo(n.screenX + (r + 4.5), n.screenY);
            ctx.lineTo(n.screenX, n.screenY + (r + 4.5));
            ctx.lineTo(n.screenX - (r + 4.5), n.screenY);
            ctx.closePath();
            ctx.fillStyle = `${nodeColor}38`;
            ctx.fill();
          }

          ctx.beginPath();
          ctx.moveTo(n.screenX, n.screenY - (r + 2));
          ctx.lineTo(n.screenX + (r + 2), n.screenY);
          ctx.lineTo(n.screenX, n.screenY + (r + 2));
          ctx.lineTo(n.screenX - (r + 2), n.screenY);
          ctx.closePath();
          ctx.strokeStyle = isPinnedRoot ? activeColor : secondaryColor;
          ctx.lineWidth = isPinnedRoot ? 2.5 : 1.25;
          ctx.stroke();

          ctx.beginPath();
          ctx.moveTo(n.screenX, n.screenY - r);
          ctx.lineTo(n.screenX + r, n.screenY);
          ctx.lineTo(n.screenX, n.screenY + r);
          ctx.lineTo(n.screenX - r, n.screenY);
          ctx.closePath();
          ctx.fillStyle = nodeColor;
          ctx.fill();
        } else {
          // Outer glow/ring for active, hovered, or pinned root node
          if (isSpecial) {
            ctx.beginPath();
            ctx.arc(n.screenX, n.screenY, n.drawRadius + 4, 0, Math.PI * 2);
            ctx.fillStyle = `${nodeColor}38`;
            ctx.fill();
          }

          // Inner solid circle
          ctx.beginPath();
          ctx.arc(n.screenX, n.screenY, n.drawRadius, 0, Math.PI * 2);
          ctx.fillStyle = nodeColor;
          ctx.fill();

          // Prominent 2.5px accent ring on the right-click pinned root node
          if (isPinnedRoot) {
            ctx.beginPath();
            ctx.arc(n.screenX, n.screenY, n.drawRadius + 3, 0, Math.PI * 2);
            ctx.strokeStyle = activeColor;
            ctx.lineWidth = 2.5;
            ctx.stroke();
          }
        }
        ctx.restore();
      }

      // -------------------------------------------------------------
      // 2.3 Screen-Space Label Collision Culling & Truncation
      // -------------------------------------------------------------
      const textThreshold = settings.textFadeThreshold;
      const candidateNodes = nodes.filter((n) => {
        if (n.screenX == null || n.screenY == null) return false;
        if (
          n.screenX < -120 ||
          n.screenX > width + 120 ||
          n.screenY < -120 ||
          n.screenY > height + 120
        ) {
          return false;
        }

        const isConnected = highlightedSet.has(n.id);
        if (hasSpotlight && !isConnected) {
          // Completely hide labels of dimmed nodes outside active spotlight
          return false;
        }

        const isDirectFocus =
          n.id === hoveredNodeId ||
          n.id === pinnedRootId ||
          n.id === touchSelectedNode?.id;
        const isMajorHub = (n.degree || 0) >= 12 || (n.type === 'tag' && (n.degree || 0) >= 4);

        if (scale < textThreshold) {
          return isDirectFocus || isConnected || isMajorHub;
        }
        return true;
      });

      // Strict priority order:
      // 1. Directly hovered or right-click pinned root node
      // 2. Highlighted nodes (hover neighbors or pinned transitive subgraph)
      // 3. #Tag nodes
      // 4. Active note & degree descending
      const getLabelPriority = (n: SimNode): number => {
        if (n.id === pinnedRootId) return 0;
        if (n.id === hoveredNodeId || n.id === touchSelectedNode?.id) return 1;
        if (highlightedSet.has(n.id)) return 2;
        if (n.type === 'tag') return 3;
        if (n.id === activeNotePath) return 4;
        return 5;
      };

      candidateNodes.sort((a, b) => {
        const pa = getLabelPriority(a);
        const pb = getLabelPriority(b);
        if (pa !== pb) return pa - pb;
        return (b.degree || 0) - (a.degree || 0);
      });

      const drawnLabelBoxes: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
      const globalTextAlpha =
        scale < textThreshold
          ? 0.85
          : Math.min(1.0, (scale - textThreshold) / 0.35);

      for (const n of candidateNodes) {
        if (n.screenX == null || n.screenY == null || n.drawRadius == null) continue;

        const isPinnedRoot = isPinnedActive && n.id === pinnedRootId;
        const isHovered = n.id === hoveredNodeId;
        const isDirectFocus =
          isPinnedRoot ||
          (isHovered && (!isPinnedActive || highlightedSet.has(n.id))) ||
          n.id === touchSelectedNode?.id;
        const isConnected = highlightedSet.has(n.id);

        const rawLabel =
          n.type === 'tag' && !n.label.startsWith('#') ? `#${n.label}` : n.label;
        const displayLabel =
          !isDirectFocus && rawLabel.length > 28
            ? `${rawLabel.slice(0, 28)}…`
            : rawLabel;

        const fontStr = `${
          isDirectFocus || n.id === activeNotePath ? '600 ' : '400 '
        }11.5px Inter, system-ui, sans-serif`;
        ctx.font = fontStr;
        const measuredWidth = ctx.measureText(displayLabel).width;
        const pad = 4;
        const labelTop = n.screenY + n.drawRadius + 4;
        const box = {
          x1: n.screenX - measuredWidth / 2 - pad,
          y1: labelTop - pad,
          x2: n.screenX + measuredWidth / 2 + pad,
          y2: labelTop + 14 + pad,
        };

        // Screen-space bounding-box collision check (never drop directly focused label)
        let collides = false;
        for (const pb of drawnLabelBoxes) {
          if (box.x1 < pb.x2 && box.x2 > pb.x1 && box.y1 < pb.y2 && box.y2 > pb.y1) {
            collides = true;
            break;
          }
        }

        if (collides && !isDirectFocus) {
          continue;
        }

        drawnLabelBoxes.push(box);

        ctx.save();
        ctx.globalAlpha = isDirectFocus || isConnected ? 1.0 : globalTextAlpha;
        ctx.font = fontStr;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';

        // Draw pill background for hovered / pinned root node for 100% legibility
        if (isDirectFocus) {
          ctx.fillStyle = spotlightBg;
          ctx.beginPath();
          ctx.roundRect(
            box.x1 - 2,
            box.y1,
            box.x2 - box.x1 + 4,
            box.y2 - box.y1,
            4
          );
          ctx.fill();
        }

        ctx.fillStyle =
          isDirectFocus || n.id === activeNotePath
            ? activeColor
            : n.type === 'tag'
              ? secondaryColor
              : textColor;
        ctx.fillText(displayLabel, n.screenX, labelTop);
        ctx.restore();
      }

      ctx.restore();

      if (alphaRef.current > ALPHA_MIN) {
        scheduleFrame();
      }
    };

    scheduleFrame();
    return () => {
      if (animationFrameId !== null) cancelAnimationFrame(animationFrameId);
    };
  }, [
    filteredGraph,
    clusterColorMap,
    activeNotePath,
    hoveredNodeId,
    pinnedRootId,
    pinnedSubgraph,
    touchSelectedNode,
    settings,
    localMode,
    themeVersion,
  ]);

  // Screen to world coordinates converter
  const screenToWorld = useCallback((clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const scale = transformRef.current.scale;
    const sx = clientX - rect.left - rect.width / 2 - transformRef.current.x;
    const sy = clientY - rect.top - rect.height / 2 - transformRef.current.y;
    return {
      x: sx / scale,
      y: sy / scale,
    };
  }, []);

  const findNodeAt = useCallback(
    (clientX: number, clientY: number): SimNode | null => {
      const { x: wx, y: wy } = screenToWorld(clientX, clientY);
      const scale = transformRef.current.scale;

      // Hit test using screen-space distance for precision on all zoom levels
      for (let i = simNodesRef.current.length - 1; i >= 0; i--) {
        const n = simNodesRef.current[i];
        const dx = wx - n.x;
        const dy = wy - n.y;
        const distWorld = Math.sqrt(dx * dx + dy * dy);
        const distScreen = distWorld * scale;
        const hitRadius = Math.max(16, (n.drawRadius || 8) + 8);
        if (distScreen <= hitRadius) {
          return n;
        }
      }
      return null;
    },
    [screenToWorld]
  );

  // Pointer / Mouse Events
  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    // Ignore right-click here; handled by onContextMenu for transitive subgraph spotlight
    if (e.button === 2) return;
    // If two or more touches are active, pinch handler takes over
    if (e.pointerType === 'touch' && touchStateRef.current) return;

    const hit = findNodeAt(e.clientX, e.clientY);
    if (hit) {
      hit.pinned = true;
      dragStateRef.current = {
        type: 'node',
        nodeId: hit.id,
        startX: e.clientX,
        startY: e.clientY,
        downX: e.clientX,
        downY: e.clientY,
        moved: false,
        startTime: Date.now(),
      };
    } else {
      dragStateRef.current = {
        type: 'pan',
        startX: e.clientX - transformRef.current.x,
        startY: e.clientY - transformRef.current.y,
        downX: e.clientX,
        downY: e.clientY,
        moved: false,
        startTime: Date.now(),
      };
    }
  };

  const handleContextMenu = (e: React.MouseEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    const hit = findNodeAt(e.clientX, e.clientY);
    if (hit) {
      setPinnedRootId(hit.id);
    } else {
      setPinnedRootId(null);
    }
    wakeUpRef.current();
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const state = dragStateRef.current;

    if (state.type === 'node' && state.nodeId) {
      const dist = Math.hypot(e.clientX - state.downX, e.clientY - state.downY);
      if (dist >= 5) state.moved = true;

      const { x, y } = screenToWorld(e.clientX, e.clientY);
      const node = simNodesRef.current.find((n) => n.id === state.nodeId);
      if (node) {
        node.x = x;
        node.y = y;
        node.vx = 0;
        node.vy = 0;
      }
      alphaRef.current = Math.max(alphaRef.current, 0.3);
      wakeUpRef.current();
      return;
    }

    if (state.type === 'pan') {
      const dist = Math.hypot(e.clientX - state.downX, e.clientY - state.downY);
      if (dist >= 5) state.moved = true;
      transformRef.current.x = e.clientX - state.startX;
      transformRef.current.y = e.clientY - state.startY;
      wakeUpRef.current();
      return;
    }

    // Hover detection for mouse pointers
    if (e.pointerType === 'mouse') {
      const hit = findNodeAt(e.clientX, e.clientY);
      const nextHover = hit ? hit.id : null;
      if (nextHover !== hoveredNodeId) {
        setHoveredNodeId(nextHover);
        wakeUpRef.current();
      }
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const state = dragStateRef.current;
    if (state.type === 'node' && state.nodeId) {
      const node = simNodesRef.current.find((n) => n.id === state.nodeId);
      if (node) {
        node.pinned = false;
        if (!state.moved) {
          // Tap / Click action
          if (e.pointerType === 'touch') {
            // Touch device: select node and show floating action pill
            setTouchSelectedNode(node);
            wakeUpRef.current();
          } else {
            // Desktop mouse click: open note directly
            navigateToNode(node, e);
          }
        }
      }
    } else if (state.type === 'pan' && !state.moved) {
      // Click/Tap on empty space (< 5px movement): clear right-click spotlight & touch selection
      if (pinnedRootId) {
        setPinnedRootId(null);
        wakeUpRef.current();
      }
      if (touchSelectedNode) {
        setTouchSelectedNode(null);
        wakeUpRef.current();
      }
    }

    dragStateRef.current = {
      type: 'none',
      startX: 0,
      startY: 0,
      downX: 0,
      downY: 0,
      moved: false,
      startTime: 0,
    };
  };

  const navigateToNode = (node: SimNode, event?: { altKey?: boolean; preventDefault?: () => void }) => {
    if (node.type === 'note' && node.path) {
      onSelectNote(node.path, false, event);
    } else if (node.type === 'unresolved') {
      onSelectNote(node.label, true, event);
    } else if (node.type === 'tag' && onSelectTag) {
      onSelectTag(node.label.replace(/^#+/, ''));
    }
  };

  // Mouse wheel zoom
  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 0.87;
    const nextScale = Math.max(0.08, Math.min(6.0, transformRef.current.scale * factor));
    transformRef.current.scale = nextScale;
    wakeUpRef.current();
  };

  // Touch handlers for 2-finger pinch-to-zoom
  const handleTouchStart = (e: React.TouchEvent<HTMLCanvasElement>) => {
    if (e.touches.length === 2) {
      const t1 = e.touches[0];
      const t2 = e.touches[1];
      const dist = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
      touchStateRef.current = {
        initialDist: dist,
        initialScale: transformRef.current.scale,
        centerScreenX: (t1.clientX + t2.clientX) / 2,
        centerScreenY: (t1.clientY + t2.clientY) / 2,
      };
      dragStateRef.current = {
        type: 'none',
        startX: 0,
        startY: 0,
        downX: 0,
        downY: 0,
        moved: false,
        startTime: 0,
      };
    }
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLCanvasElement>) => {
    if (e.touches.length === 2 && touchStateRef.current) {
      e.preventDefault();
      const t1 = e.touches[0];
      const t2 = e.touches[1];
      const currentDist = Math.hypot(
        t2.clientX - t1.clientX,
        t2.clientY - t1.clientY
      );
      if (touchStateRef.current.initialDist > 0) {
        const ratio = currentDist / touchStateRef.current.initialDist;
        const newScale = Math.max(
          0.08,
          Math.min(6.0, touchStateRef.current.initialScale * ratio)
        );
        transformRef.current.scale = newScale;
        wakeUpRef.current();
      }
    }
  };

  const handleTouchEnd = () => {
    touchStateRef.current = null;
  };

  const resetCamera = () => {
    transformRef.current = { x: 0, y: 0, scale: isLocalGraph ? 0.95 : 0.75 };
    alphaRef.current = 0.6;
    wakeUpRef.current();
  };

  const addGroup = () => {
    const colors = ['#f59e0b', '#38bdf8', '#a855f7', '#ec4899', '#22c55e', '#ef4444'];
    const randomColor = colors[settings.groups.length % colors.length];
    const newGroup: GraphGroup = {
      id: String(Date.now()),
      query: '',
      color: randomColor,
    };
    updateSettings((prev) => ({
      ...prev,
      groups: [...prev.groups, newGroup],
    }));
  };

  const updateGroup = (id: string, partial: Partial<GraphGroup>) => {
    updateSettings((prev) => ({
      ...prev,
      groups: prev.groups.map((g) => (g.id === id ? { ...g, ...partial } : g)),
    }));
  };

  const removeGroup = (id: string) => {
    updateSettings((prev) => ({
      ...prev,
      groups: prev.groups.filter((g) => g.id !== id),
    }));
  };

  return (
    <div
      className={`graph-view-container ${isLocalGraph ? 'local-graph' : 'global-graph'}`}
    >
      {/* Top Toolbar */}
      <div className="graph-toolbar">
        <div className="graph-toolbar-left">
          <button
            type="button"
            className={`graph-pill-btn ${!localMode ? 'active' : ''}`}
            onClick={() => setLocalMode(false)}
            title="Global"
          >
            <Compass size={14} />
            <span>Global</span>
          </button>
          <button
            type="button"
            className={`graph-pill-btn ${localMode ? 'active' : ''}`}
            onClick={() => setLocalMode(true)}
            disabled={!activeNotePath}
            title={t('graph.localTitle')}
          >
            <Maximize2 size={14} />
            <span>{t('graph.localTitle')}</span>
          </button>
          <div className="graph-segmented-control graph-toolbar-segmented" role="group" aria-label="Graph link mode">
            <button
              type="button"
              className={`graph-segment-btn ${settings.linkMode === 'links' ? 'active' : ''}`}
              onClick={() => updateSettings((s) => ({ ...s, linkMode: 'links' }))}
              title={t('graph.modeLinks')}
            >
              <Link2 size={13} />
              <span>{t('graph.modeLinks')}</span>
            </button>
            <button
              type="button"
              className={`graph-segment-btn ${settings.linkMode === 'both' ? 'active' : ''}`}
              onClick={() => updateSettings((s) => ({ ...s, linkMode: 'both' }))}
              title={t('graph.modeBoth')}
            >
              <span>{t('graph.modeBoth')}</span>
            </button>
            <button
              type="button"
              className={`graph-segment-btn ${settings.linkMode === 'tags' ? 'active' : ''}`}
              onClick={() => updateSettings((s) => ({ ...s, linkMode: 'tags' }))}
              title={t('graph.modeTags')}
            >
              <Hash size={13} />
              <span>{t('graph.modeTags')}</span>
            </button>
          </div>
        </div>

        <div className="graph-toolbar-right">
          <button
            type="button"
            className="graph-icon-btn"
            onClick={() => {
              transformRef.current.scale = Math.min(
                6.0,
                transformRef.current.scale * 1.25
              );
              wakeUpRef.current();
            }}
            title={t('graph.zoomIn')}
          >
            <ZoomIn size={15} />
          </button>
          <button
            type="button"
            className="graph-icon-btn"
            onClick={() => {
              transformRef.current.scale = Math.max(
                0.08,
                transformRef.current.scale * 0.8
              );
              wakeUpRef.current();
            }}
            title={t('graph.zoomOut')}
          >
            <ZoomOut size={15} />
          </button>
          <button
            type="button"
            className="graph-icon-btn"
            onClick={resetCamera}
            title={t('graph.resetZoom')}
          >
            <RotateCcw size={15} />
          </button>
          <button
            type="button"
            className={`graph-icon-btn ${showControls ? 'active' : ''}`}
            onClick={() => setShowControls((s) => !s)}
            title={t('graph.filters')}
          >
            <Sliders size={15} />
          </button>
        </div>
      </div>

      {/* Collapsible Graph Settings Panel */}
      {showControls && (
        <div className="graph-controls-popover">
          <div className="graph-controls-tabs">
            <button
              type="button"
              className={`graph-tab-btn ${controlsTab === 'filter' ? 'active' : ''}`}
              onClick={() => setControlsTab('filter')}
            >
              {t('common.search')} / Filter
            </button>
            <button
              type="button"
              className={`graph-tab-btn ${controlsTab === 'groups' ? 'active' : ''}`}
              onClick={() => setControlsTab('groups')}
            >
              {t('graph.groups')} ({settings.groups.length})
            </button>
            <button
              type="button"
              className={`graph-tab-btn ${controlsTab === 'physics' ? 'active' : ''}`}
              onClick={() => setControlsTab('physics')}
            >
              {t('graph.physics')}
            </button>
            <button
              type="button"
              className="graph-tab-close"
              onClick={() => setShowControls(false)}
            >
              <X size={14} />
            </button>
          </div>

          <div className="graph-controls-body">
            {controlsTab === 'filter' && (
              <div className="graph-panel-section">
                <div className="graph-control-row">
                  <Search size={13} />
                  <input
                    type="text"
                    placeholder={t('graph.searchPlaceholder')}
                    value={settings.filterQuery}
                    onChange={(e) =>
                      updateSettings((s) => ({ ...s, filterQuery: e.target.value }))
                    }
                  />
                  {settings.filterQuery && (
                    <button
                      type="button"
                      className="graph-clear-btn"
                      onClick={() =>
                        updateSettings((s) => ({ ...s, filterQuery: '' }))
                      }
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>

                <div className="graph-segmented-control" role="group" aria-label="Graph link mode">
                  <button
                    type="button"
                    className={`graph-segment-btn ${settings.linkMode === 'links' ? 'active' : ''}`}
                    onClick={() => updateSettings((s) => ({ ...s, linkMode: 'links' }))}
                  >
                    {t('graph.modeLinks')}
                  </button>
                  <button
                    type="button"
                    className={`graph-segment-btn ${settings.linkMode === 'both' ? 'active' : ''}`}
                    onClick={() => updateSettings((s) => ({ ...s, linkMode: 'both' }))}
                  >
                    {t('graph.modeBoth')}
                  </button>
                  <button
                    type="button"
                    className={`graph-segment-btn ${settings.linkMode === 'tags' ? 'active' : ''}`}
                    onClick={() => updateSettings((s) => ({ ...s, linkMode: 'tags' }))}
                  >
                    {t('graph.modeTags')}
                  </button>
                </div>

                <label className="graph-control-checkbox">
                  <input
                    type="checkbox"
                    className="checkbox-custom"
                    checked={settings.showOrphans}
                    onChange={(e) =>
                      updateSettings((s) => ({
                        ...s,
                        showOrphans: e.target.checked,
                      }))
                    }
                  />
                  <span>{t('graph.showOrphans')}</span>
                </label>

                <label className="graph-control-checkbox">
                  <input
                    type="checkbox"
                    className="checkbox-custom"
                    checked={settings.showUnresolved}
                    onChange={(e) =>
                      updateSettings((s) => ({
                        ...s,
                        showUnresolved: e.target.checked,
                      }))
                    }
                  />
                  <span>{t('graph.showUnresolved')}</span>
                </label>

                <label className="graph-control-checkbox">
                  <input
                    type="checkbox"
                    className="checkbox-custom"
                    checked={settings.groupByFolder}
                    onChange={(e) =>
                      updateSettings((s) => ({
                        ...s,
                        groupByFolder: e.target.checked,
                      }))
                    }
                  />
                  <span>{t('graph.groupByFolder')}</span>
                </label>

                <label className="graph-control-checkbox">
                  <input
                    type="checkbox"
                    className="checkbox-custom"
                    checked={settings.autoColorClusters}
                    onChange={(e) =>
                      updateSettings((s) => ({
                        ...s,
                        autoColorClusters: e.target.checked,
                      }))
                    }
                  />
                  <span>{t('graph.autoColorClusters')}</span>
                </label>
              </div>
            )}

            {controlsTab === 'groups' && (
              <div className="graph-panel-section">
                <div className="graph-groups-header">
                  <span>{t('graph.groups')} ({settings.groups.length})</span>
                  <button
                    type="button"
                    className="btn-add-group"
                    onClick={addGroup}
                    title={t('graph.addGroupTitle')}
                  >
                    <Plus size={12} /> {t('graph.addGroupShort')}
                  </button>
                </div>
                <div className="graph-groups-list">
                  {settings.groups.length === 0 ? (
                    <div className="graph-groups-empty">
                      {t('graph.noGroupsHint')}
                    </div>
                  ) : (
                    settings.groups.map((group) => (
                      <div key={group.id} className="graph-group-row">
                        <input
                          type="color"
                          className="graph-group-color"
                          value={group.color}
                          onChange={(e) =>
                            updateGroup(group.id, { color: e.target.value })
                          }
                          title={t('graph.chooseColor')}
                        />
                        <input
                          type="text"
                          className="graph-group-query"
                          placeholder={t('graph.groupQueryPlaceholder')}
                          value={group.query}
                          onChange={(e) =>
                            updateGroup(group.id, { query: e.target.value })
                          }
                        />
                        <button
                          type="button"
                          className="graph-group-delete"
                          onClick={() => removeGroup(group.id)}
                          title={t('graph.deleteGroup')}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}

            {controlsTab === 'physics' && (
              <div className="graph-panel-section">
                <div className="graph-control-slider">
                  <div className="slider-label">
                    <span>{t('graph.nodeSize')}</span>
                    <span className="slider-val">{settings.nodeSizeMultiplier.toFixed(1)}×</span>
                  </div>
                  <input
                    type="range"
                    min={0.5}
                    max={2.5}
                    step={0.1}
                    value={settings.nodeSizeMultiplier}
                    onChange={(e) =>
                      updateSettings((s) => ({
                        ...s,
                        nodeSizeMultiplier: Number(e.target.value),
                      }))
                    }
                  />
                </div>

                <div className="graph-control-slider">
                  <div className="slider-label">
                    <span>{t('graph.textThreshold')}</span>
                    <span className="slider-val">{settings.textFadeThreshold.toFixed(2)}</span>
                  </div>
                  <input
                    type="range"
                    min={0.1}
                    max={1.5}
                    step={0.05}
                    value={settings.textFadeThreshold}
                    onChange={(e) =>
                      updateSettings((s) => ({
                        ...s,
                        textFadeThreshold: Number(e.target.value),
                      }))
                    }
                  />
                </div>

                <div className="graph-control-slider">
                  <div className="slider-label">
                    <span>{t('graph.centerForce')}</span>
                    <span className="slider-val">{Math.round(settings.centerStrength * 1000)}</span>
                  </div>
                  <input
                    type="range"
                    min={0.005}
                    max={0.05}
                    step={0.002}
                    value={settings.centerStrength}
                    onChange={(e) =>
                      updateSettings((s) => ({
                        ...s,
                        centerStrength: Number(e.target.value),
                      }))
                    }
                  />
                </div>

                <div className="graph-control-slider">
                  <div className="slider-label">
                    <span>{t('graph.repulsionForce')}</span>
                    <span className="slider-val">{settings.repelStrength}</span>
                  </div>
                  <input
                    type="range"
                    min={600}
                    max={5000}
                    step={200}
                    value={settings.repelStrength}
                    onChange={(e) =>
                      updateSettings((s) => ({
                        ...s,
                        repelStrength: Number(e.target.value),
                      }))
                    }
                  />
                </div>

                <div className="graph-control-slider">
                  <div className="slider-label">
                    <span>{t('graph.linkDistance')}</span>
                    <span className="slider-val">{settings.linkDistance}px</span>
                  </div>
                  <input
                    type="range"
                    min={40}
                    max={240}
                    step={10}
                    value={settings.linkDistance}
                    onChange={(e) =>
                      updateSettings((s) => ({
                        ...s,
                        linkDistance: Number(e.target.value),
                      }))
                    }
                  />
                </div>

                <button
                  type="button"
                  className="btn-reset-physics"
                  onClick={() => {
                    updateSettings(() => ({ ...DEFAULT_GRAPH_SETTINGS }));
                    resetCamera();
                  }}
                >
                  <RotateCcw size={13} /> {t('graph.resetDefaults')}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* HTML5 Canvas with Touch Gestures & Right-Click Subgraph Spotlight */}
      <canvas
        ref={canvasRef}
        className="graph-canvas"
        style={{ cursor: hoveredNodeId ? 'pointer' : 'grab', touchAction: 'none' }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onContextMenu={handleContextMenu}
        onWheel={handleWheel}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
      />

      {/* Touch-Friendly Action Pill for Selected Node */}
      {touchSelectedNode && (
        <div className="graph-touch-action-pill">
          <div className="touch-pill-info">
            <span className="touch-pill-label">{touchSelectedNode.label}</span>
            <span className="touch-pill-meta">
              {touchSelectedNode.degree} {touchSelectedNode.degree === 1 ? 'Link' : 'Links'}
            </span>
          </div>
          <button
            type="button"
            className="touch-pill-btn"
            onClick={() => {
              navigateToNode(touchSelectedNode);
              setTouchSelectedNode(null);
            }}
          >
            <span>{t('graph.openNote')}</span>
            <ExternalLink size={13} />
          </button>
          <button
            type="button"
            className="touch-pill-close"
            onClick={() => setTouchSelectedNode(null)}
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* Legend */}
      <div className="graph-legend">
        <span className="legend-item">
          <span className="legend-dot note-dot" /> {t('graph.noteLegend')}
        </span>
        <span className="legend-item">
          <span className="legend-dot active-dot" /> {t('graph.legendCurrent')}
        </span>
        {settings.linkMode !== 'links' && (
          <span className="legend-item">
            <span className="legend-dot tag-dot" /> #Tag
          </span>
        )}
        {settings.showUnresolved && (
          <span className="legend-item">
            <span className="legend-dot unresolved-dot" /> {t('graph.legendOpen')}
          </span>
        )}
      </div>
    </div>
  );
};

export const GraphView = React.memo(GraphViewImpl);
