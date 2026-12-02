import { useEffect, useRef } from 'react';
import type { ScgNode } from '../core/model.ts';
import type { NodeTypeAlias, PairTypeAlias } from '../core/types.ts';
import { drawNode, drawPairPolyline, type RenderTheme } from '../rendering/alphabet.ts';
import type { Canvas2DContext } from '../rendering/canvas.ts';

interface ScgGlyphProps {
  readonly kind: 'node' | 'pair';
  readonly type: NodeTypeAlias | PairTypeAlias;
  readonly theme: RenderTheme;
  readonly size?: number;
}

export function ScgGlyph({ kind, type, theme, size = 28 }: ScgGlyphProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    const dpr = window.devicePixelRatio || 1;
    const scale = 0.7;
    const baseWidth = kind === 'pair' ? size + 12 : size;
    const baseHeight = size;
    const cssWidth = Math.round(baseWidth * scale);
    const cssHeight = Math.round(baseHeight * scale);
    canvas.width = Math.round(cssWidth * dpr);
    canvas.height = Math.round(cssHeight * dpr);
    canvas.style.width = `${cssWidth}px`;
    canvas.style.height = `${cssHeight}px`;

    const rawCtx = canvas.getContext('2d');
    if (rawCtx === null) return;
    const ctx = rawCtx as unknown as Canvas2DContext;
    ctx.setTransform(dpr * scale, 0, 0, dpr * scale, 0, 0);
    ctx.clearRect(0, 0, baseWidth, baseHeight);

    if (kind === 'node') {
      const dummyNode: ScgNode = {
        kind: 'node',
        id: 'glyph',
        idtf: '',
        parentId: '0',
        shapeColor: 0,
        text: {},
        type: type as NodeTypeAlias,
        pos: { x: baseWidth / 2, y: baseHeight / 2 },
        content: { kind: 'empty', mimeType: '', fileName: '', visible: false, data: '' },
        idtfPos: 0,
      };
      drawNode(ctx, dummyNode, undefined, theme);
    } else {
      drawPairPolyline(
        ctx,
        type as PairTypeAlias,
        [
          { x: 4, y: baseHeight / 2 },
          { x: baseWidth - 4, y: baseHeight / 2 },
        ],
        theme.defaultStroke,
        theme,
      );
    }
  }, [kind, type, theme, size]);

  return <canvas ref={canvasRef} className="scg-glyph" aria-hidden="true" />;
}
