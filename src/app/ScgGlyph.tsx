import { useEffect, useRef } from 'react';
import type { ScgNode } from '../core/model.ts';
import { drawNode, drawPairPolyline, type RenderTheme } from '../rendering/alphabet.ts';
import type { Canvas2DContext } from '../rendering/canvas.ts';
import type { LinkBox } from '../rendering/geometry.ts';

interface ScgGlyphProps {
  readonly kind: 'node' | 'pair' | 'link';
  readonly scType: number;
  readonly theme: RenderTheme;
  readonly size?: number;
}

/** Renders a miniature live Canvas 2D preview of any OSTIS 0.10 SCg node, link, or connector glyph. */
export function ScgGlyph({ kind, scType, theme, size = 28 }: ScgGlyphProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    const rawDpr = window.devicePixelRatio;
    const dpr = Number.isFinite(rawDpr) && rawDpr > 0 ? Math.min(4, Math.max(0.5, rawDpr)) : 1;
    const safeSize = Number.isFinite(size) && size > 0 ? size : 28;
    const scale = 0.7;
    const baseWidth = kind === 'pair' ? safeSize + 20 : kind === 'link' ? Math.max(48, safeSize + 18) : safeSize;
    const baseHeight = safeSize;
    const cssWidth = Math.max(1, Math.round(baseWidth * scale));
    const cssHeight = Math.max(1, Math.round(baseHeight * scale));
    canvas.width = Math.max(1, Math.round(cssWidth * dpr));
    canvas.height = Math.max(1, Math.round(cssHeight * dpr));
    canvas.style.width = `${cssWidth}px`;
    canvas.style.height = `${cssHeight}px`;

    const rawCtx = canvas.getContext('2d');
    if (rawCtx === null) {
      return () => {
        canvas.width = 0;
        canvas.height = 0;
      };
    }
    const ctx = rawCtx as unknown as Canvas2DContext;
    ctx.setTransform(dpr * scale, 0, 0, dpr * scale, 0, 0);
    ctx.clearRect(0, 0, baseWidth, baseHeight);

    if (kind === 'link') {
      const dummyLink: ScgNode = {
        kind: 'node',
        id: 'glyph-link',
        systemIdtf: '',
        mainIdtfs: {},
        parentId: '0',
        shapeColor: 0,
        text: {},
        scType,
        pos: { x: baseWidth / 2, y: baseHeight / 2 },
        content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'abc' },
      };
      const linkBox: LinkBox = { width: 40, height: 20, lines: ['abc'] };
      drawNode(ctx, dummyLink, linkBox, theme);
    } else if (kind === 'node') {
      const dummyNode: ScgNode = {
        kind: 'node',
        id: 'glyph',
        systemIdtf: '',
        mainIdtfs: {},
        parentId: '0',
        shapeColor: 0,
        text: {},
        scType,
        pos: { x: baseWidth / 2, y: baseHeight / 2 },
        content: { kind: 'empty', mimeType: '', fileName: '', visible: false, data: '' },
      };
      drawNode(ctx, dummyNode, undefined, theme);
    } else {
      drawPairPolyline(
        ctx,
        scType,
        [
          { x: 4, y: baseHeight / 2 },
          { x: baseWidth - 4, y: baseHeight / 2 },
        ],
        theme.defaultStroke,
        theme,
      );
    }

    return () => {
      canvas.width = 0;
      canvas.height = 0;
    };
  }, [kind, scType, theme, size]);

  return <canvas ref={canvasRef} className="scg-glyph" aria-hidden="true" />;
}
