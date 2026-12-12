/*
 * Minimal structural Canvas 2D context interface so `src/rendering/` remains DOM-free and
 * compiles under `tsconfig.core.json` (`types: []`, `lib: ["es2023"]`). Standard browser
 * `CanvasRenderingContext2D` satisfies this interface automatically.
 */

/** Minimal text measurement result returned by `Canvas2DContext.measureText`. */
export interface CanvasTextMetricsLike {
  readonly width: number;
}

/**
 * DOM-free 2D drawing surface implemented by both browser `CanvasRenderingContext2D`
 * and pure-ES2023 `SvgCanvas2DContext` for 1:1 Canvas/SVG/PNG rendering parity.
 */
export interface Canvas2DContext {
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  lineCap: 'butt' | 'round' | 'square';
  lineJoin: 'bevel' | 'round' | 'miter';
  font: string;
  textAlign: 'left' | 'right' | 'center' | 'start' | 'end';
  textBaseline: 'top' | 'hanging' | 'middle' | 'alphabetic' | 'ideographic' | 'bottom';
  globalAlpha: number;

  save(): void;
  restore(): void;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  translate(x: number, y: number): void;
  rotate(angle: number): void;
  scale(x: number, y: number): void;

  beginPath(): void;
  closePath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void;
  arc(x: number, y: number, radius: number, startAngle: number, endAngle: number, counterclockwise?: boolean): void;
  rect(x: number, y: number, w: number, h: number): void;
  clip(): void;

  stroke(): void;
  fill(): void;
  setLineDash(segments: number[]): void;

  clearRect(x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  strokeRect(x: number, y: number, w: number, h: number): void;

  fillText(text: string, x: number, y: number, maxWidth?: number): void;
  measureText(text: string): CanvasTextMetricsLike;
  /** Optional: draws an inline data URL image inside `(x, y, w, h)`; returns true when drawn synchronously. */
  drawDataImage?(dataUrl: string, x: number, y: number, w: number, h: number): boolean;
}
