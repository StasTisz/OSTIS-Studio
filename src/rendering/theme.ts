/*
 * Shared color themes and element draw states for SCg rendering.
 */

/** Palette of semantic CSS colors used by the SCg renderer across light and dark themes. */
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

/** Default light-mode SCg canvas palette. */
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

/** Default dark-mode SCg canvas palette. */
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

/** Per-element interactive highlight flags passed to glyph drawing functions. */
export interface ElementDrawState {
  readonly selected?: boolean;
  readonly hovered?: boolean;
}

/** Converts a 24-bit `0xRRGGBB` element `shapeColor` to `#rrggbb`, falling back to `theme.defaultStroke` when `0`. */
export function resolveElementColor(shapeColor: number, theme: RenderTheme): string {
  if (!Number.isFinite(shapeColor) || shapeColor === 0) return theme.defaultStroke;
  const rgb = Math.trunc(shapeColor) & 0xffffff;
  return `#${rgb.toString(16).padStart(6, '0')}`;
}
