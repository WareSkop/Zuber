import type { CanvasStrokeStyle } from '../../../shared/canvasTypes';

export const VALID_CANVAS_STROKE_STYLES: readonly CanvasStrokeStyle[] = [
  'solid',
  'dotted',
  'dashed',
  'dash-dot',
] as const;

/**
 * Parses an optional strokeStyle value, returning undefined if absent or invalid.
 */
export function parseOptionalCanvasStrokeStyle(
  value: unknown
): CanvasStrokeStyle | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().toLowerCase() as CanvasStrokeStyle;
  return (VALID_CANVAS_STROKE_STYLES as readonly string[]).includes(trimmed)
    ? trimmed
    : undefined;
}

/**
 * Normalizes any strokeStyle value to a valid CanvasStrokeStyle (default: 'solid').
 */
export function normalizeCanvasStrokeStyle(value: unknown): CanvasStrokeStyle {
  return parseOptionalCanvasStrokeStyle(value) ?? 'solid';
}

/**
 * Translates CanvasStrokeStyle to an SVG stroke-dasharray string.
 * - unit === 'px': for React Flow edges and vectorEffect="non-scaling-stroke" SVGs
 * - unit === 'viewbox': for 0..100 viewBox SVGs without non-scaling-stroke
 */
export function getSvgStrokeDasharray(
  strokeStyle?: CanvasStrokeStyle,
  unit: 'px' | 'viewbox' = 'px'
): string | undefined {
  const style = normalizeCanvasStrokeStyle(strokeStyle);
  if (unit === 'viewbox') {
    switch (style) {
      case 'dotted':
        return '1.5 4.5';
      case 'dashed':
        return '6 4';
      case 'dash-dot':
        return '8 3.5 1.5 3.5';
      case 'solid':
      default:
        return undefined;
    }
  }
  switch (style) {
    case 'dotted':
      return '2 6';
    case 'dashed':
      return '8 5';
    case 'dash-dot':
      return '10 4 2 4';
    case 'solid':
    default:
      return undefined;
  }
}

/**
 * Returns rounded linecap for dotted and dash-dot patterns so dots appear crisp.
 */
export function getSvgStrokeLinecap(
  strokeStyle?: CanvasStrokeStyle
): 'round' | undefined {
  const style = normalizeCanvasStrokeStyle(strokeStyle);
  if (style === 'dotted' || style === 'dash-dot') {
    return 'round';
  }
  return undefined;
}

/**
 * Translates CanvasStrokeStyle to a CSS border-style value for HTML-based cards/groups.
 * Note: 'dash-dot' maps to 'dashed' for CSS borders and can be paired with an SVG perimeter overlay.
 */
export function getCssBorderStyle(
  strokeStyle?: CanvasStrokeStyle
): 'solid' | 'dotted' | 'dashed' {
  const style = normalizeCanvasStrokeStyle(strokeStyle);
  switch (style) {
    case 'dotted':
      return 'dotted';
    case 'dashed':
    case 'dash-dot':
      return 'dashed';
    case 'solid':
    default:
      return 'solid';
  }
}

/**
 * Returns React Flow edge CSS style properties for a given strokeStyle.
 */
export function getEdgeStrokeStyleProps(strokeStyle?: CanvasStrokeStyle): {
  strokeDasharray?: string;
  strokeLinecap?: 'round';
} {
  const strokeDasharray = getSvgStrokeDasharray(strokeStyle, 'px');
  const strokeLinecap = getSvgStrokeLinecap(strokeStyle);
  return {
    ...(strokeDasharray ? { strokeDasharray } : {}),
    ...(strokeLinecap ? { strokeLinecap } : {}),
  };
}
