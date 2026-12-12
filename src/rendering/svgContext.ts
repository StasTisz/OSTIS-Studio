/*
 * Pure-ES2023 vector SVG generator implementing `Canvas2DContext`: runs the exact same
 * `renderScene` pipeline so exported SVGs match Canvas 2D geometry, glyphs, dashes,
 * contours, labels, and embedded images 1-to-1 at infinite vector resolution.
 */

import type { Canvas2DContext, CanvasTextMetricsLike } from './canvas.ts';

type Matrix = [number, number, number, number, number, number];

interface SvgState {
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  lineCap: 'butt' | 'round' | 'square';
  lineJoin: 'bevel' | 'round' | 'miter';
  font: string;
  textAlign: 'left' | 'right' | 'center' | 'start' | 'end';
  textBaseline: 'top' | 'hanging' | 'middle' | 'alphabetic' | 'ideographic' | 'bottom';
  globalAlpha: number;
  lineDash: number[];
  matrix: Matrix;
  clipIds: string[];
}

const IDENTITY_MATRIX: Matrix = [1, 0, 0, 1, 0, 0];

function cloneState(s: SvgState): SvgState {
  return {
    fillStyle: s.fillStyle,
    strokeStyle: s.strokeStyle,
    lineWidth: s.lineWidth,
    lineCap: s.lineCap,
    lineJoin: s.lineJoin,
    font: s.font,
    textAlign: s.textAlign,
    textBaseline: s.textBaseline,
    globalAlpha: s.globalAlpha,
    lineDash: [...s.lineDash],
    matrix: [...s.matrix] as Matrix,
    clipIds: [...s.clipIds],
  };
}

function mulMatrix(m: Matrix, o: Matrix): Matrix {
  return [
    m[0] * o[0] + m[2] * o[1],
    m[1] * o[0] + m[3] * o[1],
    m[0] * o[2] + m[2] * o[3],
    m[1] * o[2] + m[3] * o[3],
    m[0] * o[4] + m[2] * o[5] + m[4],
    m[1] * o[4] + m[3] * o[5] + m[5],
  ];
}

function fmt(n: number): string {
  const r = Math.round(n * 1000) / 1000;
  return String(Object.is(r, -0) ? 0 : r);
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function matrixAttr(m: Matrix): string {
  if (
    Math.abs(m[0] - 1) < 1e-6 &&
    Math.abs(m[1]) < 1e-6 &&
    Math.abs(m[2]) < 1e-6 &&
    Math.abs(m[3] - 1) < 1e-6 &&
    Math.abs(m[4]) < 1e-6 &&
    Math.abs(m[5]) < 1e-6
  ) {
    return '';
  }
  return ` transform="matrix(${fmt(m[0])} ${fmt(m[1])} ${fmt(m[2])} ${fmt(m[3])} ${fmt(m[4])} ${fmt(m[5])})"`;
}

function parseCssFont(font: string): { style?: string; weight?: string; size: string; family: string } {
  const match = /^(?:(italic|oblique)\s+)?(?:(bold|\d{3})\s+)?(\d+(?:\.\d+)?px)\s+(.+)$/.exec(font.trim());
  if (match === null) {
    return { size: '12px', family: 'system-ui, -apple-system, sans-serif' };
  }
  return {
    ...(match[1] !== undefined ? { style: match[1] } : {}),
    ...(match[2] !== undefined ? { weight: match[2] } : {}),
    size: match[3]!,
    family: match[4]!,
  };
}

function svgTextAnchor(align: SvgState['textAlign']): 'start' | 'middle' | 'end' {
  if (align === 'center') return 'middle';
  if (align === 'right' || align === 'end') return 'end';
  return 'start';
}

function svgDominantBaseline(baseline: SvgState['textBaseline']): string {
  if (baseline === 'middle') return 'central';
  if (baseline === 'top' || baseline === 'hanging') return 'hanging';
  if (baseline === 'bottom' || baseline === 'ideographic') return 'text-after-edge';
  return 'alphabetic';
}

/**
 * Pure-ES2023 `Canvas2DContext` implementation recording draw calls into standalone SVG 1.1 markup
 * (matrix stack, paths, split 180° circle arcs, `<clipPath>` defs, dashes, labels, and `<image>`).
 */
export class SvgCanvas2DContext implements Canvas2DContext {
  private readonly defs: string[] = [];
  private readonly body: string[] = [];
  private readonly stack: SvgState[] = [];
  private pathParts: string[] = [];
  private hasSubpath = false;
  private clipSeq = 0;
  private readonly measureTextFn: ((text: string, font: string) => number) | undefined;

  private state: SvgState = {
    fillStyle: '#000000',
    strokeStyle: '#000000',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    font: '12px system-ui, -apple-system, sans-serif',
    textAlign: 'start',
    textBaseline: 'alphabetic',
    globalAlpha: 1,
    lineDash: [],
    matrix: [...IDENTITY_MATRIX] as Matrix,
    clipIds: [],
  };

  constructor(measureTextFn?: (text: string, font: string) => number) {
    this.measureTextFn = measureTextFn;
  }

  get fillStyle(): string {
    return this.state.fillStyle;
  }
  set fillStyle(v: string) {
    this.state.fillStyle = v;
  }
  get strokeStyle(): string {
    return this.state.strokeStyle;
  }
  set strokeStyle(v: string) {
    this.state.strokeStyle = v;
  }
  get lineWidth(): number {
    return this.state.lineWidth;
  }
  set lineWidth(v: number) {
    this.state.lineWidth = v;
  }
  get lineCap(): 'butt' | 'round' | 'square' {
    return this.state.lineCap;
  }
  set lineCap(v: 'butt' | 'round' | 'square') {
    this.state.lineCap = v;
  }
  get lineJoin(): 'bevel' | 'round' | 'miter' {
    return this.state.lineJoin;
  }
  set lineJoin(v: 'bevel' | 'round' | 'miter') {
    this.state.lineJoin = v;
  }
  get font(): string {
    return this.state.font;
  }
  set font(v: string) {
    this.state.font = v;
  }
  get textAlign(): 'left' | 'right' | 'center' | 'start' | 'end' {
    return this.state.textAlign;
  }
  set textAlign(v: 'left' | 'right' | 'center' | 'start' | 'end') {
    this.state.textAlign = v;
  }
  get textBaseline(): 'top' | 'hanging' | 'middle' | 'alphabetic' | 'ideographic' | 'bottom' {
    return this.state.textBaseline;
  }
  set textBaseline(v: 'top' | 'hanging' | 'middle' | 'alphabetic' | 'ideographic' | 'bottom') {
    this.state.textBaseline = v;
  }
  get globalAlpha(): number {
    return this.state.globalAlpha;
  }
  set globalAlpha(v: number) {
    this.state.globalAlpha = v;
  }

  save(): void {
    this.stack.push(cloneState(this.state));
  }

  restore(): void {
    const prev = this.stack.pop();
    if (prev !== undefined) this.state = prev;
  }

  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.state.matrix = [a, b, c, d, e, f];
  }

  translate(x: number, y: number): void {
    this.state.matrix = mulMatrix(this.state.matrix, [1, 0, 0, 1, x, y]);
  }

  rotate(angle: number): void {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    this.state.matrix = mulMatrix(this.state.matrix, [cos, sin, -sin, cos, 0, 0]);
  }

  scale(x: number, y: number): void {
    this.state.matrix = mulMatrix(this.state.matrix, [x, 0, 0, y, 0, 0]);
  }

  beginPath(): void {
    this.pathParts = [];
    this.hasSubpath = false;
  }

  closePath(): void {
    if (this.hasSubpath) this.pathParts.push('Z');
  }

  moveTo(x: number, y: number): void {
    this.pathParts.push(`M${fmt(x)} ${fmt(y)}`);
    this.hasSubpath = true;
  }

  lineTo(x: number, y: number): void {
    if (!this.hasSubpath) this.moveTo(x, y);
    else this.pathParts.push(`L${fmt(x)} ${fmt(y)}`);
  }

  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void {
    if (!this.hasSubpath) this.moveTo(cpx, cpy);
    this.pathParts.push(`Q${fmt(cpx)} ${fmt(cpy)} ${fmt(x)} ${fmt(y)}`);
  }

  arc(x: number, y: number, radius: number, startAngle: number, endAngle: number, counterclockwise = false): void {
    if (radius < 0) return;
    const sweep = counterclockwise ? startAngle - endAngle : endAngle - startAngle;
    if (Math.abs(sweep) >= Math.PI * 2 - 1e-6) {
      const startX = x + radius * Math.cos(startAngle);
      const startY = y + radius * Math.sin(startAngle);
      const midX = x - radius * Math.cos(startAngle);
      const midY = y - radius * Math.sin(startAngle);
      const sweepFlag = counterclockwise ? 0 : 1;
      const cmd = this.hasSubpath ? 'L' : 'M';
      this.pathParts.push(
        `${cmd}${fmt(startX)} ${fmt(startY)}`,
        `A${fmt(radius)} ${fmt(radius)} 0 0 ${sweepFlag} ${fmt(midX)} ${fmt(midY)}`,
        `A${fmt(radius)} ${fmt(radius)} 0 0 ${sweepFlag} ${fmt(startX)} ${fmt(startY)}`,
      );
      this.hasSubpath = true;
      return;
    }

    const x1 = x + radius * Math.cos(startAngle);
    const y1 = y + radius * Math.sin(startAngle);
    const x2 = x + radius * Math.cos(endAngle);
    const y2 = y + radius * Math.sin(endAngle);
    let delta = sweep % (Math.PI * 2);
    if (delta < 0) delta += Math.PI * 2;
    const largeArc = delta > Math.PI ? 1 : 0;
    const sweepFlag = counterclockwise ? 0 : 1;
    this.pathParts.push(
      `${this.hasSubpath ? 'L' : 'M'}${fmt(x1)} ${fmt(y1)}`,
      `A${fmt(radius)} ${fmt(radius)} 0 ${largeArc} ${sweepFlag} ${fmt(x2)} ${fmt(y2)}`,
    );
    this.hasSubpath = true;
  }

  rect(x: number, y: number, w: number, h: number): void {
    this.pathParts.push(
      `M${fmt(x)} ${fmt(y)} L${fmt(x + w)} ${fmt(y)} L${fmt(x + w)} ${fmt(y + h)} L${fmt(x)} ${fmt(y + h)} Z`,
    );
    this.hasSubpath = true;
  }

  clip(): void {
    if (this.pathParts.length === 0) return;
    const id = `c${++this.clipSeq}`;
    this.defs.push(
      `<clipPath id="${id}" clipPathUnits="userSpaceOnUse"><path d="${this.pathParts.join(' ')}"${matrixAttr(this.state.matrix)}/></clipPath>`,
    );
    this.state.clipIds.push(id);
  }

  private pushElement(element: string): void {
    let wrapped = element;
    for (let i = this.state.clipIds.length - 1; i >= 0; i--) {
      wrapped = `<g clip-path="url(#${this.state.clipIds[i]!})">${wrapped}</g>`;
    }
    this.body.push(wrapped);
  }

  fill(): void {
    if (this.pathParts.length === 0) return;
    const alpha = this.state.globalAlpha < 1 ? ` fill-opacity="${fmt(this.state.globalAlpha)}"` : '';
    this.pushElement(
      `<path d="${this.pathParts.join(' ')}" fill="${escapeXmlAttr(this.state.fillStyle)}"${alpha} stroke="none"${matrixAttr(this.state.matrix)}/>`,
    );
  }

  stroke(): void {
    if (this.pathParts.length === 0) return;
    const alpha = this.state.globalAlpha < 1 ? ` stroke-opacity="${fmt(this.state.globalAlpha)}"` : '';
    const dash = this.state.lineDash.length > 0 ? ` stroke-dasharray="${this.state.lineDash.map(fmt).join(' ')}"` : '';
    this.pushElement(
      `<path d="${this.pathParts.join(' ')}" fill="none" stroke="${escapeXmlAttr(this.state.strokeStyle)}" stroke-width="${fmt(this.state.lineWidth)}" stroke-linecap="${this.state.lineCap}" stroke-linejoin="${this.state.lineJoin}"${dash}${alpha}${matrixAttr(this.state.matrix)}/>`,
    );
  }

  setLineDash(segments: number[]): void {
    this.state.lineDash = [...segments];
  }

  clearRect(): void {
    // SVG starts clean before the background rectangle is painted.
  }

  fillRect(x: number, y: number, w: number, h: number): void {
    const alpha = this.state.globalAlpha < 1 ? ` fill-opacity="${fmt(this.state.globalAlpha)}"` : '';
    this.pushElement(
      `<rect x="${fmt(x)}" y="${fmt(y)}" width="${fmt(w)}" height="${fmt(h)}" fill="${escapeXmlAttr(this.state.fillStyle)}"${alpha}${matrixAttr(this.state.matrix)}/>`,
    );
  }

  strokeRect(x: number, y: number, w: number, h: number): void {
    const alpha = this.state.globalAlpha < 1 ? ` stroke-opacity="${fmt(this.state.globalAlpha)}"` : '';
    const dash = this.state.lineDash.length > 0 ? ` stroke-dasharray="${this.state.lineDash.map(fmt).join(' ')}"` : '';
    this.pushElement(
      `<rect x="${fmt(x)}" y="${fmt(y)}" width="${fmt(w)}" height="${fmt(h)}" fill="none" stroke="${escapeXmlAttr(this.state.strokeStyle)}" stroke-width="${fmt(this.state.lineWidth)}"${dash}${alpha}${matrixAttr(this.state.matrix)}/>`,
    );
  }

  fillText(text: string, x: number, y: number): void {
    if (text.length === 0) return;
    const parsed = parseCssFont(this.state.font);
    const styleAttr = parsed.style !== undefined ? ` font-style="${escapeXmlAttr(parsed.style)}"` : '';
    const weightAttr = parsed.weight !== undefined ? ` font-weight="${escapeXmlAttr(parsed.weight)}"` : '';
    const alpha = this.state.globalAlpha < 1 ? ` fill-opacity="${fmt(this.state.globalAlpha)}"` : '';
    this.pushElement(
      `<text x="${fmt(x)}" y="${fmt(y)}" fill="${escapeXmlAttr(this.state.fillStyle)}"${alpha} font-family="${escapeXmlAttr(parsed.family)}" font-size="${escapeXmlAttr(parsed.size)}"${styleAttr}${weightAttr} text-anchor="${svgTextAnchor(this.state.textAlign)}" dominant-baseline="${svgDominantBaseline(this.state.textBaseline)}"${matrixAttr(this.state.matrix)}>${escapeXmlAttr(text)}</text>`,
    );
  }

  measureText(text: string): CanvasTextMetricsLike {
    if (this.measureTextFn !== undefined) {
      return { width: this.measureTextFn(text, this.state.font) };
    }
    const sizeMatch = /(\d+(?:\.\d+)?)px/.exec(this.state.font);
    const fontSize = sizeMatch !== null ? Number(sizeMatch[1]) : 12;
    return { width: text.length * fontSize * 0.58 };
  }

  drawDataImage(dataUrl: string, x: number, y: number, w: number, h: number): boolean {
    const alpha = this.state.globalAlpha < 1 ? ` opacity="${fmt(this.state.globalAlpha)}"` : '';
    this.pushElement(
      `<image href="${escapeXmlAttr(dataUrl)}" x="${fmt(x)}" y="${fmt(y)}" width="${fmt(w)}" height="${fmt(h)}" preserveAspectRatio="xMidYMid meet"${alpha}${matrixAttr(this.state.matrix)}/>`,
    );
    return true;
  }

  toSvgString(width: number, height: number): string {
    const defsBlock = this.defs.length > 0 ? `\n  <defs>\n    ${this.defs.join('\n    ')}\n  </defs>` : '';
    const bodyBlock = this.body.length > 0 ? `\n  ${this.body.join('\n  ')}\n` : '\n';
    return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${fmt(width)}" height="${fmt(height)}" viewBox="0 0 ${fmt(width)} ${fmt(height)}">${defsBlock}${bodyBlock}</svg>\n`;
  }
}
