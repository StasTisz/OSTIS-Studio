/*
 * Canonical SCg graphical alphabet on `Canvas2DContext`, aligned with the modern OSTIS/MOIS
 * textbook standard (pp. 216–219, 226–227): all 17 node types, visible `sc-link` cards,
 * all 19 pair types, buses, rounded contours, and italic labels.
 */

import type { Point, ScgBus, ScgContour, ScgNode, ScgPair, ScgText } from '../core/model.ts';
import {
  ScType,
  decomposeConnectorScType,
  decomposeNodeScType,
  isNotDefineNodeScType,
  isVarNodeScType,
  type DecomposedConnectorScType,
  type ScNodeSemantic,
} from '../core/types.ts';
import type { Canvas2DContext } from './canvas.ts';
import {
  BUS_WIDTH,
  CONTOUR_CORNER_RADIUS,
  NODE_NOT_DEFINE_RADIUS,
  NODE_RADIUS,
  NODE_VAR_HALF,
  isVisibleLink,
  polylineLength,
  samplePolylineAtLength,
  type LinkBox,
} from './geometry.ts';

export interface RenderTheme {
  readonly name: 'light' | 'dark';
  readonly background: string;
  readonly gridDot: string;
  readonly gridMajor: string;
  readonly axisX: string;
  readonly axisY: string;
  readonly defaultStroke: string;
  readonly nodeFill: string;
  readonly linkFill: string;
  readonly linkBorder: string;
  readonly linkText: string;
  readonly labelColor: string;
  readonly contourFill: string;
  readonly contourStroke: string;
  readonly selectionColor: string;
  readonly hoverColor: string;
  readonly snapColor: string;
  readonly previewStroke: string;
}

export const LIGHT_THEME: RenderTheme = {
  name: 'light',
  background: '#faf9f5',
  gridDot: 'rgba(60, 56, 48, 0.065)',
  gridMajor: 'rgba(60, 56, 48, 0.14)',
  axisX: 'rgba(196, 68, 56, 0.30)',
  axisY: 'rgba(42, 138, 86, 0.30)',
  defaultStroke: '#1c1e21',
  nodeFill: '#faf9f5',
  linkFill: '#f0eee8',
  linkBorder: '#5f6368',
  linkText: '#1c1e21',
  labelColor: '#0f5ca8',
  contourFill: 'rgba(237, 234, 226, 0.55)',
  contourStroke: '#4d5259',
  selectionColor: '#0f6cbd',
  hoverColor: '#115ea3',
  snapColor: '#16803c',
  previewStroke: '#0f6cbd',
};

export const DARK_THEME: RenderTheme = {
  name: 'dark',
  background: '#212830',
  gridDot: 'rgba(255, 255, 255, 0.045)',
  gridMajor: 'rgba(255, 255, 255, 0.105)',
  axisX: 'rgba(224, 92, 92, 0.38)',
  axisY: 'rgba(82, 188, 122, 0.38)',
  defaultStroke: '#e6edf3',
  nodeFill: '#212830',
  linkFill: '#2b333d',
  linkBorder: '#8b98a8',
  linkText: '#f0f6fc',
  labelColor: '#6cb6ff',
  contourFill: 'rgba(43, 52, 64, 0.42)',
  contourStroke: '#8b98a8',
  selectionColor: '#3898ff',
  hoverColor: '#58a6ff',
  snapColor: '#22c55e',
  previewStroke: '#3898ff',
};

export interface ElementDrawState {
  readonly selected?: boolean;
  readonly hovered?: boolean;
}

const ARROW_LENGTH = 10;
const ARROW_HALF_WIDTH = 3.5;
const PAIR_RAIL_OUTER = 6.5;
const PAIR_RAIL_INNER = 3.5;
const TICK_HALF = 5;

export function resolveElementColor(shapeColor: number, theme: RenderTheme): string {
  if (!Number.isFinite(shapeColor) || shapeColor === 0) return theme.defaultStroke;
  const rgb = Math.trunc(shapeColor) & 0xffffff;
  return `#${rgb.toString(16).padStart(6, '0')}`;
}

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

function traceRoundedRect(ctx: Canvas2DContext, x: number, y: number, w: number, h: number, r: number): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

/* ---------------------------------------------------------------- nodes */

function drawNodeInnerMark(
  ctx: Canvas2DContext,
  struct: ScNodeSemantic,
  color: string,
  extent: number,
  isVar: boolean,
): void {
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineCap = 'butt';

  switch (struct) {
    case 'general':
      break;
    case 'tuple':
      // sc-tuple: horizontal middle bar (-).
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(-extent, 0);
      ctx.lineTo(extent, 0);
      ctx.stroke();
      break;
    case 'structure':
      // sc-structure: center dot (•).
      ctx.beginPath();
      ctx.arc(0, 0, 2.5, 0, Math.PI * 2);
      ctx.fill();
      break;
    case 'role':
      // role relation: upright plus (+).
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(-extent, 0);
      ctx.lineTo(extent, 0);
      ctx.moveTo(0, -extent);
      ctx.lineTo(0, extent);
      ctx.stroke();
      break;
    case 'non_role':
      // non-role relation: diagonal cross (×).
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(-extent, -extent);
      ctx.lineTo(extent, extent);
      ctx.moveTo(extent, -extent);
      ctx.lineTo(-extent, extent);
      ctx.stroke();
      break;
    case 'class': {
      // sc-class (sc_node_class): 3x3 hash grid (#) per MOIS p. 217.
      const offset = extent * 0.34;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(-offset, -extent);
      ctx.lineTo(-offset, extent);
      ctx.moveTo(offset, -extent);
      ctx.lineTo(offset, extent);
      ctx.moveTo(-extent, -offset);
      ctx.lineTo(extent, -offset);
      ctx.moveTo(-extent, offset);
      ctx.lineTo(extent, offset);
      ctx.stroke();
      break;
    }
    case 'superclass': {
      // sc-class of sc-classes (sc_node_superclass): upward chevron (∧) per MOIS p. 217.
      ctx.lineWidth = 1.8;
      ctx.lineJoin = 'miter';
      ctx.beginPath();
      if (isVar) {
        ctx.moveTo(-extent + 1, extent - 1);
        ctx.lineTo(0, -extent + 1);
        ctx.lineTo(extent - 1, extent - 1);
      } else {
        const bottom = extent * 0.78;
        ctx.moveTo(-bottom, bottom);
        ctx.lineTo(0, -extent + 1.5);
        ctx.lineTo(bottom, bottom);
      }
      ctx.stroke();
      break;
    }
    case 'material':
      // Legacy GWF material node: diagonal hatching.
      ctx.lineWidth = 1.1;
      ctx.save();
      ctx.rotate(-Math.PI / 4);
      ctx.beginPath();
      for (let y = -6; y <= 6; y += 3) {
        ctx.moveTo(-extent, y);
        ctx.lineTo(extent, y);
      }
      ctx.stroke();
      ctx.restore();
      break;
  }
}

export function drawNode(
  ctx: Canvas2DContext,
  node: ScgNode,
  linkBox: LinkBox | undefined,
  theme: RenderTheme,
  state: ElementDrawState = {},
): void {
  const color = resolveElementColor(node.shapeColor, theme);

  if (isVisibleLink(node) && linkBox !== undefined) {
    drawLinkCard(ctx, node, linkBox, color, theme, state);
    return;
  }

  ctx.save();
  ctx.translate(node.pos.x, node.pos.y);

  const isNotDefine = isNotDefineNodeScType(node.scType);
  const isVar = isVarNodeScType(node.scType);

  if (state.selected || state.hovered) {
    ctx.strokeStyle = state.selected ? theme.selectionColor : theme.hoverColor;
    ctx.lineWidth = state.selected ? 2.5 : 1.75;
    ctx.setLineDash([]);
    if (isNotDefine) {
      ctx.beginPath();
      ctx.arc(0, 0, NODE_NOT_DEFINE_RADIUS + 4, 0, Math.PI * 2);
      ctx.stroke();
    } else if (isVar) {
      const h = NODE_VAR_HALF + 4;
      ctx.strokeRect(-h, -h, h * 2, h * 2);
    } else {
      ctx.beginPath();
      ctx.arc(0, 0, NODE_RADIUS + 4, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  if (isNotDefine) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(0, 0, NODE_NOT_DEFINE_RADIUS, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }

  const isInferred = node.inferredScType !== undefined;
  const struct = decomposeNodeScType(node.inferredScType ?? node.scType).semantic;
  ctx.fillStyle = theme.nodeFill;
  ctx.strokeStyle = color;
  ctx.lineWidth = 2.0;
  ctx.setLineDash([]);

  const renderInnerMark = (radius: number, varBox: boolean): void => {
    if (isInferred) {
      ctx.save();
      ctx.globalAlpha *= 0.36;
      drawNodeInnerMark(ctx, struct, color, radius, varBox);
      ctx.restore();
      return;
    }
    drawNodeInnerMark(ctx, struct, color, radius, varBox);
  };

  if (isVar) {
    const h = NODE_VAR_HALF;
    ctx.beginPath();
    ctx.rect(-h, -h, h * 2, h * 2);
    ctx.fill();
    ctx.stroke();
    ctx.clip();
    renderInnerMark(h, true);
  } else {
    ctx.beginPath();
    ctx.arc(0, 0, NODE_RADIUS, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.clip();
    renderInnerMark(NODE_RADIUS, false);
  }

  ctx.restore();
}

function drawLinkCard(
  ctx: Canvas2DContext,
  node: ScgNode,
  box: LinkBox,
  color: string,
  theme: RenderTheme,
  state: ElementDrawState,
): void {
  const x = node.pos.x - box.width / 2;
  const y = node.pos.y - box.height / 2;
  const isVar = isVarNodeScType(node.scType);
  const isUrl = node.content.kind === 'url';
  const isLinkClass = ScType.from(node.scType).isLinkClass();
  const borderColor = color === theme.defaultStroke ? (isUrl ? theme.labelColor : theme.linkBorder) : color;

  ctx.save();
  if (state.selected || state.hovered) {
    ctx.strokeStyle = state.selected ? theme.selectionColor : theme.hoverColor;
    ctx.lineWidth = state.selected ? 2.5 : 1.75;
    ctx.setLineDash([]);
    traceRoundedRect(ctx, x - 4, y - 4, box.width + 8, box.height + 8, 7);
    ctx.stroke();
  }

  ctx.fillStyle = theme.linkFill;
  ctx.strokeStyle = borderColor;
  ctx.lineWidth = 2;
  ctx.setLineDash(isVar ? [10, 8] : []);
  traceRoundedRect(ctx, x, y, box.width, box.height, 4);
  ctx.fill();
  ctx.stroke();

  if (isLinkClass) {
    ctx.lineWidth = 1;
    ctx.setLineDash(isVar ? [6, 5] : []);
    traceRoundedRect(ctx, x + 2.5, y + 2.5, Math.max(2, box.width - 5), Math.max(2, box.height - 5), 2.5);
    ctx.stroke();
  }

  ctx.clip();
  ctx.setLineDash([]);
  if (isUrl) {
    ctx.fillStyle = borderColor;
    ctx.fillRect(x, y, 3, box.height);
  }

  const textColor = isUrl && color === theme.defaultStroke ? theme.labelColor : theme.linkText;
  ctx.fillStyle = textColor;
  ctx.font = '12px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  const lineHeight = 16;
  const totalTextHeight = box.lines.length * lineHeight;
  const startY = node.pos.y - totalTextHeight / 2 + lineHeight / 2;
  const maxTextWidth = box.width - 12;
  for (let i = 0; i < box.lines.length; i++) {
    const line = box.lines[i];
    if (line !== undefined) {
      const lineY = startY + i * lineHeight;
      ctx.fillText(line, node.pos.x, lineY, maxTextWidth);
      if (isUrl && line.length > 0) {
        const lineWidth = Math.min(maxTextWidth, ctx.measureText(line).width);
        ctx.fillRect(node.pos.x - lineWidth / 2, lineY + 6.5, lineWidth, 1);
      }
    }
  }
  ctx.restore();
}

/* ---------------------------------------------------------------- pairs */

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
