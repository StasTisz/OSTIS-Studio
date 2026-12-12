/*
 * SCg node, inner semantic symbol, and `sc-link` / URL card glyph drawing on `Canvas2DContext`.
 */

import { getEffectiveScType, hasInferredScType, type ScgNode } from '../core/model.ts';
import {
  ScType,
  decomposeNodeScType,
  isNotDefineNodeScType,
  isVarNodeScType,
  type ScNodeSemantic,
} from '../core/types.ts';
import type { Canvas2DContext } from './canvas.ts';
import {
  NODE_NOT_DEFINE_RADIUS,
  NODE_RADIUS,
  NODE_VAR_HALF,
  buildContentDataUrl,
  isRenderableImageNode,
  isVisibleLink,
  type LinkBox,
} from './geometry.ts';
import { resolveElementColor, type ElementDrawState, type RenderTheme } from './theme.ts';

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

/** Draws an `ScgNode` as either a visible `sc-link` card (text/image/file) or a canonical SCg node glyph. */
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

  const isInferred = hasInferredScType(node);
  const struct = decomposeNodeScType(getEffectiveScType(node)).semantic;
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
  if (isRenderableImageNode(node) && ctx.drawDataImage !== undefined) {
    const dataUrl = buildContentDataUrl(node);
    if (dataUrl !== undefined && ctx.drawDataImage(dataUrl, x + 4, y + 4, box.width - 8, box.height - 8)) {
      ctx.restore();
      return;
    }
  }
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
