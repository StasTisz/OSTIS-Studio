/*
 * SCg connector polylines (classical MOIS + OSTIS 0.10 center badges), buses, rounded contours,
 * and italic element labels on `Canvas2DContext`.
 */

import type { Point, ScgBus, ScgContour, ScgPair, ScgText } from '../core/model.ts';
import { ScType, decomposeConnectorScType, type DecomposedConnectorScType } from '../core/types.ts';
import type { Canvas2DContext } from './canvas.ts';
import { BUS_WIDTH, CONTOUR_CORNER_RADIUS, polylineLength, samplePolylineAtLength } from './geometry.ts';
import { resolveElementColor, type ElementDrawState, type RenderTheme } from './theme.ts';

const ARROW_LENGTH = 10;
const ARROW_HALF_WIDTH = 3.5;
const PAIR_RAIL_OUTER = 6.5;
const PAIR_RAIL_INNER = 3.5;
const TICK_HALF = 5;

function strokePolyline(ctx: Canvas2DContext, points: readonly Point[]): void {
  const first = points[0];
  if (first === undefined || points.length < 2) return;
  ctx.beginPath();
  ctx.moveTo(first.x, first.y);
  for (let i = 1; i < points.length; i++) {
    const p = points[i];
    if (p !== undefined) ctx.lineTo(p.x, p.y);
  }
  ctx.stroke();
}

/**
 * Computes the OSTIS Studio compact center badge (`~`, `%`, `?`) for OSTIS 0.10 connector
 * bitmasks whose SCg glyph is marked `Not specified` in `ostis-ai/sc-machine/docs/scs/sc_element_types.md`.
 * Classical MOIS arcs/edges return `null` so standard glyphs stay untouched.
 */
function resolvePairBadge(scType: number, decomposed: DecomposedConnectorScType): '~' | '%' | '?' | null {
  if (decomposed.actuality === 'actual') return '~';
  if (decomposed.actuality === 'inactual') return '%';
  if (
    decomposed.kind === 'arc' ||
    decomposed.kind === 'connector' ||
    scType === ScType.MembershipArc.value ||
    (decomposed.kind === 'membership_arc' &&
      decomposed.positivity !== 'fuz' &&
      (decomposed.constancy === 'unspecified' ||
        decomposed.positivity === 'unspecified' ||
        decomposed.permanency === 'unspecified'))
  ) {
    return '?';
  }
  return null;
}

function drawPairCenterBadge(
  ctx: Canvas2DContext,
  polyline: readonly Point[],
  badge: '~' | '%' | '?',
  color: string,
  theme: RenderTheme,
): void {
  const totalLen = polylineLength(polyline);
  if (totalLen < 18) return;
  const mid = samplePolylineAtLength(polyline, totalLen / 2);
  if (mid === null) return;

  ctx.save();
  ctx.fillStyle = theme.nodeFill;
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.2;
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.arc(mid.point.x, mid.point.y, 6.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = color;
  ctx.font = 'bold 10px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(badge, mid.point.x, mid.point.y + 0.5);
  ctx.restore();
}

function drawArrowHead(ctx: Canvas2DContext, from: Point, tip: Point, color: string): void {
  const angle = Math.atan2(tip.y - from.y, tip.x - from.x);
  ctx.save();
  ctx.translate(tip.x, tip.y);
  ctx.rotate(angle);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(-ARROW_LENGTH, -ARROW_HALF_WIDTH);
  ctx.lineTo(-ARROW_LENGTH, ARROW_HALF_WIDTH);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

/** Draws a styled SCg connector polyline (membership arc, common arc, or common edge) with dashes, ticks, arrowhead, and badges. */
export function drawPairPolyline(
  ctx: Canvas2DContext,
  scType: number,
  polyline: readonly Point[],
  color: string,
  theme: RenderTheme,
  state: ElementDrawState = {},
): void {
  if (polyline.length < 2) return;
  const decomposed = decomposeConnectorScType(scType);
  const style = {
    accessory: decomposed.kind === 'membership_arc',
    oriented: decomposed.kind !== 'common_edge',
    constness: decomposed.constancy === 'unspecified' ? ('undef' as const) : decomposed.constancy,
    sign: decomposed.positivity === 'unspecified' ? ('undef' as const) : decomposed.positivity,
    temporal: decomposed.permanency === 'unspecified' ? ('undef' as const) : decomposed.permanency,
  };
  const drawPts = polyline.map((p) => ({ x: p.x, y: p.y }));

  const lastIdx = drawPts.length - 1;
  const prevPt = drawPts[lastIdx - 1]!;
  const tipPt = drawPts[lastIdx]!;

  if (style.oriented) {
    const segDx = tipPt.x - prevPt.x;
    const segDy = tipPt.y - prevPt.y;
    const segLen = Math.hypot(segDx, segDy);
    if (segLen > ARROW_LENGTH) {
      drawPts[lastIdx] = {
        x: tipPt.x - (segDx / segLen) * ARROW_LENGTH,
        y: tipPt.y - (segDy / segLen) * ARROW_LENGTH,
      };
    }
  }

  ctx.save();
  ctx.lineCap = 'butt';
  ctx.lineJoin = 'round';

  if (state.selected || state.hovered) {
    ctx.strokeStyle = state.selected ? theme.selectionColor : theme.hoverColor;
    ctx.lineWidth = (style.accessory ? 2 : PAIR_RAIL_OUTER) + (state.selected ? 6 : 4);
    ctx.globalAlpha = 0.35;
    ctx.setLineDash([]);
    strokePolyline(ctx, polyline);
    ctx.globalAlpha = 1;
  }

  if (style.accessory) {
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.8;

    if (style.constness === 'undef' && style.sign === 'undef') {
      ctx.setLineDash([]);
      strokePolyline(ctx, drawPts);
      ctx.lineWidth = 3.6;
      ctx.setLineDash([4, 4]);
      strokePolyline(ctx, drawPts);
    } else {
      if (style.temporal === 'temp') {
        ctx.setLineDash(style.constness === 'var' ? [2, 2, 2, 2, 2, 2, 2, 10] : [2, 3]);
      } else if (style.constness === 'var') {
        ctx.setLineDash([12, 10]);
      } else {
        ctx.setLineDash([]);
      }
      strokePolyline(ctx, drawPts);
    }

    if (style.sign === 'neg' || style.sign === 'fuz') {
      ctx.setLineDash([]);
      ctx.lineWidth = 1.6;
      const totalLen = polylineLength(drawPts);
      const maxTickDist = totalLen - 4;
      const step = style.constness === 'var' && style.temporal !== 'temp' ? 22 : 24;
      const offset = style.constness === 'var' ? (style.temporal === 'temp' ? 19 : 17) : 18;
      let i = 0;
      for (let dist = offset; dist < maxTickDist; dist = ++i * step + offset) {
        const sample = samplePolylineAtLength(drawPts, dist);
        if (sample === null) break;
        ctx.save();
        ctx.translate(sample.point.x, sample.point.y);
        ctx.rotate(sample.angle);
        ctx.beginPath();
        if (style.sign === 'neg') {
          ctx.moveTo(0, -TICK_HALF);
          ctx.lineTo(0, TICK_HALF);
        } else if (i % 2 === 0) {
          ctx.moveTo(0, -TICK_HALF);
          ctx.lineTo(0, 0);
        } else {
          ctx.moveTo(0, 0);
          ctx.lineTo(0, TICK_HALF);
        }
        ctx.stroke();
        ctx.restore();
      }
    }
  } else {
    // Binary pairs: double rails (`=` / `= = =` for var per MOIS p. 218).
    ctx.strokeStyle = color;
    ctx.lineWidth = PAIR_RAIL_OUTER;
    ctx.setLineDash(style.constness === 'var' ? [12, 8] : []);
    strokePolyline(ctx, drawPts);

    ctx.strokeStyle = theme.background;
    ctx.lineWidth = PAIR_RAIL_INNER;
    ctx.setLineDash([]);
    strokePolyline(ctx, drawPts);

    if (style.constness === 'undef') {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([10, 8]);
      strokePolyline(ctx, drawPts);
    }
  }

  if (style.oriented) {
    drawArrowHead(ctx, prevPt, tipPt, color);
  }

  const badge = resolvePairBadge(scType, decomposed);
  if (badge !== null) {
    drawPairCenterBadge(ctx, drawPts, badge, color, theme);
  }

  ctx.restore();
}

/** Draws an `ScgPair` using its resolved scene polyline and theme color. */
export function drawPair(
  ctx: Canvas2DContext,
  pair: ScgPair,
  polyline: readonly Point[],
  theme: RenderTheme,
  state: ElementDrawState = {},
): void {
  const color = resolveElementColor(pair.shapeColor, theme);
  drawPairPolyline(ctx, pair.scType, polyline, color, theme, state);
}

/* ------------------------------------------------------- bus & contour */

/** Draws an `ScgBus` thick polyline trunk with optional selection/hover halo. */
export function drawBus(
  ctx: Canvas2DContext,
  bus: ScgBus,
  polyline: readonly Point[],
  theme: RenderTheme,
  state: ElementDrawState = {},
): void {
  if (polyline.length < 2) return;
  const color = resolveElementColor(bus.shapeColor, theme);
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.setLineDash([]);

  if (state.selected || state.hovered) {
    ctx.strokeStyle = state.selected ? theme.selectionColor : theme.hoverColor;
    ctx.lineWidth = BUS_WIDTH + (state.selected ? 6 : 4);
    ctx.globalAlpha = 0.35;
    strokePolyline(ctx, polyline);
    ctx.globalAlpha = 1;
  }

  ctx.strokeStyle = color;
  ctx.lineWidth = BUS_WIDTH;
  strokePolyline(ctx, polyline);
  ctx.restore();
}

/** Draws a rounded-corner `ScgContour` polygon with translucent fill and outline. */
export function drawContour(
  ctx: Canvas2DContext,
  contour: ScgContour,
  theme: RenderTheme,
  state: ElementDrawState = {},
): void {
  const pts = contour.points;
  if (pts.length < 3) return;
  const color = contour.shapeColor !== 0 ? resolveElementColor(contour.shapeColor, theme) : theme.contourStroke;

  ctx.save();
  ctx.beginPath();
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const prev = pts[(i - 1 + n) % n]!;
    const curr = pts[i]!;
    const next = pts[(i + 1) % n]!;

    const v1x = prev.x - curr.x;
    const v1y = prev.y - curr.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);

    const radius = Math.min(CONTOUR_CORNER_RADIUS, len1 / 2, len2 / 2);
    const startX = len1 > 0 ? curr.x + (v1x / len1) * radius : curr.x;
    const startY = len1 > 0 ? curr.y + (v1y / len1) * radius : curr.y;
    const endX = len2 > 0 ? curr.x + (v2x / len2) * radius : curr.x;
    const endY = len2 > 0 ? curr.y + (v2y / len2) * radius : curr.y;

    if (i === 0) ctx.moveTo(startX, startY);
    else ctx.lineTo(startX, startY);
    ctx.quadraticCurveTo(curr.x, curr.y, endX, endY);
  }
  ctx.closePath();

  ctx.fillStyle = theme.contourFill;
  ctx.fill();

  if (state.selected || state.hovered) {
    ctx.strokeStyle = state.selected ? theme.selectionColor : theme.hoverColor;
    ctx.lineWidth = state.selected ? 5 : 4;
    ctx.globalAlpha = 0.35;
    ctx.setLineDash([]);
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  ctx.strokeStyle = color;
  ctx.lineWidth = 1.8;
  ctx.setLineDash([]);
  ctx.stroke();
  ctx.restore();
}

/** Draws an italic SCg element identifier label with a subtle background halo for readability. */
export function drawLabel(
  ctx: Canvas2DContext,
  text: string,
  anchor: Point,
  theme: RenderTheme,
  textStyle?: ScgText,
): void {
  if (text.length === 0) return;
  const fontSize = textStyle?.fontSize ?? 13;
  const fontFamily =
    textStyle?.font && textStyle.font.length > 0 ? textStyle.font : 'system-ui, -apple-system, sans-serif';
  const fill =
    textStyle?.color !== undefined && textStyle.color !== 0
      ? resolveElementColor(textStyle.color, theme)
      : theme.labelColor;

  ctx.save();
  ctx.font = `italic 600 ${fontSize}px ${fontFamily}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';

  const metrics = ctx.measureText(text);
  const padX = 4;
  const padY = 2;
  ctx.fillStyle = theme.background;
  ctx.globalAlpha = 0.8;
  ctx.fillRect(anchor.x - padX, anchor.y - fontSize / 2 - padY, metrics.width + padX * 2, fontSize + padY * 2);

  ctx.globalAlpha = 1;
  ctx.fillStyle = fill;
  ctx.fillText(text, anchor.x, anchor.y);
  ctx.restore();
}
