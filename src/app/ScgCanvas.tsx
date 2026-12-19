import { useEffect, useRef } from 'react';
import type { Point } from '../core/model.ts';
import type { EditorController } from '../input/controller.ts';
import type { PointerSample } from '../input/types.ts';
import type { Canvas2DContext } from '../rendering/canvas.ts';
import type { InputPointerKind } from '../rendering/hitTest.ts';
import type { RenderTheme } from '../rendering/alphabet.ts';
import { renderScene, type GridStyle } from '../rendering/renderer.ts';
import { createCanvasImageCache, wrapCanvas2DContext } from './imageExport.ts';

interface ScgCanvasProps {
  readonly controller: EditorController;
  readonly theme: RenderTheme;
  readonly gridStyle: GridStyle;
  readonly hiddenIds?: ReadonlySet<string>;
}

function clampDpr(raw: number): number {
  return Number.isFinite(raw) && raw > 0 ? Math.min(4, Math.max(0.5, raw)) : 1;
}

function normalizeWheelDeltaY(event: WheelEvent, rectHeight: number): number {
  if (event.deltaMode === 1) return event.deltaY * 16;
  if (event.deltaMode === 2) {
    const pageHeight = Number.isFinite(rectHeight) && rectHeight > 100 ? rectHeight : 100;
    return event.deltaY * pageHeight;
  }
  return event.deltaY;
}

function normalizePointerKind(pointerType: string): InputPointerKind {
  if (pointerType === 'pen') return 'pen';
  if (pointerType === 'touch') return 'touch';
  return 'mouse';
}

function toPointerSample(
  event: React.PointerEvent<HTMLCanvasElement>,
  rect: DOMRect,
  includeCoalesced: boolean,
): PointerSample {
  let coalesced: Point[] | undefined;
  if (includeCoalesced) {
    const native = event.nativeEvent as PointerEvent & { getCoalescedEvents?: () => PointerEvent[] };
    const list = native.getCoalescedEvents?.();
    if (list !== undefined && list.length > 0) {
      coalesced = list.map((item) => ({
        x: item.clientX - rect.left,
        y: item.clientY - rect.top,
      }));
    }
  }

  return {
    pointerId: event.pointerId,
    pointerType: normalizePointerKind(event.pointerType),
    x: event.clientX - rect.left,
    y: event.clientY - rect.top,
    button: event.button,
    buttons: event.buttons,
    pressure: event.pressure,
    shiftKey: event.shiftKey,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    altKey: event.altKey,
    timeStamp: event.timeStamp,
    ...(coalesced !== undefined ? { coalesced } : {}),
  };
}

/** Interactive HiDPI HTML5 Canvas 2D surface bound to `EditorController` via Pointer Events API. */
export function ScgCanvas({ controller, theme, gridStyle, hiddenIds }: ScgCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const activePointersRef = useRef<Set<number>>(new Set());
  const sizeRef = useRef<{ width: number; height: number; dpr: number }>({ width: 0, height: 0, dpr: 1 });
  const rafRef = useRef<number | null>(null);
  const renderOptionsRef = useRef<{
    theme: RenderTheme;
    gridStyle: GridStyle;
    hiddenIds: ReadonlySet<string> | undefined;
  }>({ theme, gridStyle, hiddenIds });
  const scheduleDrawRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) return;

    const imageCache = createCanvasImageCache(() => scheduleDrawRef.current?.());
    let cachedRawCtx: CanvasRenderingContext2D | null = null;
    let cachedCtx: Canvas2DContext | null = null;

    const drawFrame = (): void => {
      rafRef.current = null;
      const { width, height, dpr } = sizeRef.current;
      if (width <= 0 || height <= 0) return;
      const rawCtx = canvas.getContext('2d');
      if (rawCtx === null) return;
      if (cachedRawCtx !== rawCtx || cachedCtx === null) {
        cachedRawCtx = rawCtx;
        cachedCtx = wrapCanvas2DContext(rawCtx, imageCache);
      }
      const overlay = controller.getOverlay();
      const { theme: currentTheme, gridStyle: currentGrid, hiddenIds: currentHiddenIds } = renderOptionsRef.current;
      renderScene(
        cachedCtx,
        controller.getDocument(),
        controller.getGeometry(),
        controller.getViewport(),
        { width, height, pixelRatio: dpr },
        {
          theme: currentTheme,
          overlay: {
            ...overlay,
            gridStyle: currentGrid,
            ...(currentHiddenIds !== undefined ? { hiddenIds: currentHiddenIds } : {}),
          },
        },
      );
    };

    const scheduleDraw = (): void => {
      if (rafRef.current !== null) return;
      rafRef.current = requestAnimationFrame(drawFrame);
    };
    scheduleDrawRef.current = scheduleDraw;

    let dprMediaQuery: MediaQueryList | null = null;
    const onDprChange = (): void => {
      attachDprListener();
      updateSize();
    };
    const detachDprListener = (): void => {
      if (dprMediaQuery === null) return;
      if (typeof dprMediaQuery.removeEventListener === 'function') {
        dprMediaQuery.removeEventListener('change', onDprChange);
      }
      dprMediaQuery = null;
    };
    const attachDprListener = (): void => {
      detachDprListener();
      if (typeof window.matchMedia !== 'function') return;
      const currentDpr = clampDpr(window.devicePixelRatio);
      dprMediaQuery = window.matchMedia(`(resolution: ${currentDpr}dppx)`);
      if (typeof dprMediaQuery.addEventListener === 'function') {
        dprMediaQuery.addEventListener('change', onDprChange);
      }
    };

    const updateSize = (): void => {
      const rect = canvas.getBoundingClientRect();
      if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width < 1 || rect.height < 1) {
        return;
      }
      const dpr = clampDpr(window.devicePixelRatio);
      const width = Math.max(1, Math.floor(rect.width));
      const height = Math.max(1, Math.floor(rect.height));
      const pixelWidth = Math.max(1, Math.round(width * dpr));
      const pixelHeight = Math.max(1, Math.round(height * dpr));
      const prevSize = sizeRef.current;
      const logicalChanged = prevSize.width !== width || prevSize.height !== height;
      const backingChanged = canvas.width !== pixelWidth || canvas.height !== pixelHeight || prevSize.dpr !== dpr;
      sizeRef.current = { width, height, dpr };

      if (logicalChanged) {
        controller.setSurfaceSize(width, height);
      }
      if (backingChanged) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
        if (rafRef.current !== null) {
          cancelAnimationFrame(rafRef.current);
          rafRef.current = null;
        }
        // Changing canvas dimensions resets the bitmap; redraw synchronously to avoid a blank frame.
        drawFrame();
        return;
      }
      scheduleDraw();
    };

    updateSize();
    attachDprListener();
    const observer = new ResizeObserver(updateSize);
    observer.observe(canvas);
    const unsubscribe = controller.subscribe(scheduleDraw);

    const onWheel = (event: WheelEvent): void => {
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      controller.onWheel({
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
        deltaY: normalizeWheelDeltaY(event, rect.height),
        ctrlKey: event.ctrlKey,
      });
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });

    const onWindowBlur = (): void => {
      activePointersRef.current.clear();
      controller.resetInput();
    };
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'hidden') {
        activePointersRef.current.clear();
        controller.resetInput();
      }
    };
    window.addEventListener('blur', onWindowBlur);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      scheduleDrawRef.current = null;
      detachDprListener();
      observer.disconnect();
      unsubscribe();
      canvas.removeEventListener('wheel', onWheel);
      window.removeEventListener('blur', onWindowBlur);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      imageCache.dispose();
      canvas.width = 0;
      canvas.height = 0;
    };
  }, [controller]);

  useEffect(() => {
    renderOptionsRef.current = { theme, gridStyle, hiddenIds };
    scheduleDrawRef.current?.();
  }, [theme, gridStyle, hiddenIds]);

  const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    activePointersRef.current.add(event.pointerId);
    try {
      canvas.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic pointer ids that cannot be captured.
    }
    const rect = canvas.getBoundingClientRect();
    controller.onPointerDown(toPointerSample(event, rect, false));
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    const rect = canvas.getBoundingClientRect();
    controller.onPointerMove(toPointerSample(event, rect, true));
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    activePointersRef.current.delete(event.pointerId);
    const rect = canvas.getBoundingClientRect();
    controller.onPointerUp(toPointerSample(event, rect, false));
  };

  const handlePointerCancel = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    activePointersRef.current.delete(event.pointerId);
    const rect = canvas.getBoundingClientRect();
    controller.onPointerCancel(toPointerSample(event, rect, false));
  };

  const handleLostPointerCapture = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    if (!activePointersRef.current.has(event.pointerId)) return;
    activePointersRef.current.clear();
    controller.resetInput();
  };

  return (
    <canvas
      ref={canvasRef}
      className="scg-canvas"
      aria-label="Холст SCg-графа"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onLostPointerCapture={handleLostPointerCapture}
      onContextMenu={(e) => e.preventDefault()}
    />
  );
}
