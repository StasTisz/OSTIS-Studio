/*
 * Shared `happy-dom` + Vite SSR test harness for `tests/app.*.test.ts`.
 * Provides strict Canvas 2D, Image, ResizeObserver, matchMedia, rAF, timer, clipboard,
 * download-anchor, and ObjectURL mocks with automatic leak detection on unmount.
 */

import assert from 'node:assert/strict';
import { act, type ReactElement } from 'react';
import type * as ReactDomClient from 'react-dom/client';
import { Window } from 'happy-dom';
import { createServer, type ViteDevServer } from 'vite';

// React DOM evaluates `canUseDOM` and `isInputEventSupported` once at module load time.
// Temporarily provide a `happy-dom` window while importing `react-dom/client` so controlled
// `<input>` / `<textarea>` `onChange` delegation works identically to real browsers.
async function importReactDomClient(): Promise<typeof ReactDomClient> {
  if (typeof globalThis.document !== 'undefined') {
    return await import('react-dom/client');
  }
  const g = globalThis as unknown as Record<string, unknown>;
  const bootstrapWin = new Window({ url: 'http://localhost:5173/' });
  g['window'] = bootstrapWin;
  g['document'] = bootstrapWin.document;
  try {
    return await import('react-dom/client');
  } finally {
    bootstrapWin.close();
    delete g['window'];
    delete g['document'];
  }
}

const { createRoot } = await importReactDomClient();

/** Vite SSR module loader configured with `watch: null` and `optimizeDeps.noDiscovery: true` for parallel tests. */
export interface ViteModuleLoader {
  load<T>(specifier: string): Promise<T>;
  close(): Promise<void>;
}

/** Creates an isolated Vite SSR loader suitable for loading `src/app/*.{ts,tsx}` and `?url`/`?raw` assets. */
export async function createViteLoader(): Promise<ViteModuleLoader> {
  const server: ViteDevServer = await createServer({
    server: { middlewareMode: true, watch: null },
    optimizeDeps: { noDiscovery: true },
    appType: 'custom',
    logLevel: 'silent',
  });
  return {
    async load<T>(specifier: string): Promise<T> {
      return (await server.ssrLoadModule(specifier)) as T;
    },
    async close(): Promise<void> {
      await server.close();
    },
  };
}

/** Recorded `drawImage` call arguments from `MockCanvas2DContext`. */
export interface DrawImageCall {
  readonly img: unknown;
  readonly dx: number;
  readonly dy: number;
  readonly dw: number;
  readonly dh: number;
}

/** Strict Canvas 2D mock tracking save/restore balance, draw calls, and canvas mutations. */
export class MockCanvas2DContext {
  fillStyle = '#000000';
  strokeStyle = '#000000';
  lineWidth = 1;
  lineCap = 'butt';
  lineJoin = 'miter';
  font = '12px sans-serif';
  textAlign = 'left';
  textBaseline = 'alphabetic';
  globalAlpha = 1;

  saveDepth = 0;
  maxSaveDepth = 0;
  readonly drawImageCalls: DrawImageCall[] = [];
  readonly fillTextCalls: { readonly text: string; readonly x: number; readonly y: number }[] = [];
  readonly setTransformCalls: readonly number[][] = [];
  readonly clearRectCalls: { readonly x: number; readonly y: number; readonly w: number; readonly h: number }[] = [];
  strokeCount = 0;
  fillCount = 0;
  private lineDash: number[] = [];
  private readonly options: {
    readonly drawImageThrows?: () => Error | null;
    readonly measureTextWidth?: (text: string, font: string) => number;
  };

  constructor(
    options: {
      readonly drawImageThrows?: () => Error | null;
      readonly measureTextWidth?: (text: string, font: string) => number;
    } = {},
  ) {
    this.options = options;
  }

  save(): void {
    this.saveDepth += 1;
    if (this.saveDepth > this.maxSaveDepth) this.maxSaveDepth = this.saveDepth;
  }
  restore(): void {
    this.saveDepth -= 1;
  }
  beginPath(): void {}
  closePath(): void {}
  moveTo(): void {}
  lineTo(): void {}
  quadraticCurveTo(): void {}
  arc(): void {}
  rect(): void {}
  roundRect(): void {}
  clip(): void {}
  translate(): void {}
  rotate(): void {}
  scale(): void {}
  stroke(): void {
    this.strokeCount += 1;
  }
  fill(): void {
    this.fillCount += 1;
  }
  strokeRect(): void {}
  fillRect(): void {}
  clearRect(x: number, y: number, w: number, h: number): void {
    this.clearRectCalls.push({ x, y, w, h });
  }
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    (this.setTransformCalls as number[][]).push([a, b, c, d, e, f]);
  }
  setLineDash(segments: number[]): void {
    this.lineDash = [...segments];
  }
  getLineDash(): number[] {
    return [...this.lineDash];
  }
  fillText(text: string, x: number, y: number): void {
    this.fillTextCalls.push({ text, x, y });
  }
  measureText(text: string): { readonly width: number } {
    const width =
      this.options.measureTextWidth !== undefined ? this.options.measureTextWidth(text, this.font) : text.length * 7;
    return { width };
  }
  drawImage(img: unknown, dx: number, dy: number, dw: number, dh: number): void {
    const err = this.options.drawImageThrows?.() ?? null;
    if (err !== null) throw err;
    this.drawImageCalls.push({ img, dx, dy, dw, dh });
  }
}

/** Controllable `Image` mock for testing `createCanvasImageCache` and `exportSceneToPngBlob`. */
export class MockImage {
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  complete = false;
  naturalWidth = 0;
  naturalHeight = 0;
  private _src = '';
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly onSrcSet: (img: MockImage, src: string) => void;

  constructor(onSrcSet: (img: MockImage, src: string) => void) {
    this.onSrcSet = onSrcSet;
  }

  get src(): string {
    return this._src;
  }

  set src(value: string) {
    this._src = value;
    this.onSrcSet(this, value);
  }

  addEventListener(type: string, cb: () => void): void {
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(cb);
  }

  removeEventListener(type: string, cb: () => void): void {
    this.listeners.get(type)?.delete(cb);
  }

  listenerCount(type?: string): number {
    if (type !== undefined) return this.listeners.get(type)?.size ?? 0;
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }

  triggerLoad(width = 64, height = 48): void {
    this.complete = true;
    this.naturalWidth = width;
    this.naturalHeight = height;
    this.onload?.();
    for (const cb of [...(this.listeners.get('load') ?? [])]) cb();
  }

  triggerError(): void {
    this.complete = true;
    this.naturalWidth = 0;
    this.naturalHeight = 0;
    this.onerror?.();
    for (const cb of [...(this.listeners.get('error') ?? [])]) cb();
  }
}

/** Recorded anchor download click event. */
export interface RecordedDownload {
  readonly href: string;
  readonly download: string;
  readonly isConnected: boolean;
}

/** Configuration options for `createDomTestEnv`. */
export interface DomTestEnvOptions {
  readonly innerWidth?: number;
  readonly innerHeight?: number;
  readonly devicePixelRatio?: number;
  readonly imageMode?: 'sync-ready' | 'sync-broken' | 'async';
  readonly onImageSrc?: (img: MockImage, src: string) => void;
  readonly getContextReturnsNull?: boolean;
  readonly toBlobReturnsNull?: boolean;
  readonly drawImageThrows?: () => Error | null;
  readonly clipboardRejects?: boolean;
  readonly fullscreenSupported?: boolean;
}

/** Mounted React test root handle. */
export interface MountedReact {
  readonly container: HTMLDivElement;
  rerender(element: ReactElement): void;
  unmount(): void;
}

/** Full isolated `happy-dom` browser test environment with strict mocks and leak counters. */
export interface DomTestEnv {
  readonly window: Window;
  readonly document: Document;
  readonly createdCanvases: HTMLCanvasElement[];
  readonly canvasContexts: Map<HTMLCanvasElement, MockCanvas2DContext>;
  readonly createdImages: MockImage[];
  readonly downloads: RecordedDownload[];
  readonly copiedTexts: string[];
  readonly createdObjectUrls: Map<string, Blob>;
  readonly activeObjectUrls: Set<string>;
  readonly activeTimers: Set<ReturnType<typeof setTimeout>>;
  readonly pendingRafs: Map<number, (ts: number) => void>;
  readonly activeResizeObservers: Set<unknown>;
  setImageBehavior(mode: 'sync-ready' | 'sync-broken' | 'async' | ((img: MockImage, src: string) => void)): void;
  setGetContextReturnsNull(value: boolean): void;
  setToBlobReturnsNull(value: boolean): void;
  setDrawImageThrows(fn: (() => Error | null) | undefined): void;
  setClipboardRejects(value: boolean): void;
  setCanvasRect(canvas: HTMLCanvasElement, rect: { width: number; height: number; left?: number; top?: number }): void;
  triggerResize(): void;
  triggerDprChange(nextDpr: number): void;
  flushRafs(): void;
  flushTimers(): void;
  mountReact(element: ReactElement): MountedReact;
  assertNoLeaks(): void;
  dispose(): void;
}

const GLOBAL_KEYS = [
  'window',
  'document',
  'navigator',
  'Element',
  'HTMLElement',
  'HTMLCanvasElement',
  'HTMLInputElement',
  'HTMLSelectElement',
  'HTMLTextAreaElement',
  'HTMLButtonElement',
  'HTMLAnchorElement',
  'Node',
  'Event',
  'CustomEvent',
  'MouseEvent',
  'PointerEvent',
  'KeyboardEvent',
  'WheelEvent',
  'FocusEvent',
  'DOMRect',
  'ResizeObserver',
  'Image',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'IS_REACT_ACT_ENVIRONMENT',
] as const;

type GlobalBag = Record<string, unknown>;

/** Creates a self-contained `happy-dom` DOM environment installed onto `globalThis` with clean restore on `dispose()`. */
export function createDomTestEnv(options: DomTestEnvOptions = {}): DomTestEnv {
  const g = globalThis as unknown as GlobalBag;
  const savedDescriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const key of GLOBAL_KEYS) {
    savedDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }
  const savedSetTimeout = globalThis.setTimeout;
  const savedClearTimeout = globalThis.clearTimeout;
  const savedCreateObjectURL = URL.createObjectURL;
  const savedRevokeObjectURL = URL.revokeObjectURL;

  const win = new Window({
    url: 'http://localhost:5173/',
    width: options.innerWidth ?? 1280,
    height: options.innerHeight ?? 800,
  });

  Object.defineProperty(win, 'devicePixelRatio', {
    configurable: true,
    writable: true,
    value: options.devicePixelRatio ?? 1,
  });

  const createdCanvases: HTMLCanvasElement[] = [];
  const canvasContexts = new Map<HTMLCanvasElement, MockCanvas2DContext>();
  const createdImages: MockImage[] = [];
  const downloads: RecordedDownload[] = [];
  const copiedTexts: string[] = [];
  const createdObjectUrls = new Map<string, Blob>();
  const activeObjectUrls = new Set<string>();
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  const timerCallbacks = new Map<ReturnType<typeof setTimeout>, () => void>();
  const pendingRafs = new Map<number, (ts: number) => void>();
  const activeResizeObservers = new Set<{ cb: () => void; targets: Set<Element> }>();
  const mediaListeners = new Set<{ query: string; listener: () => void }>();

  let getContextReturnsNull = options.getContextReturnsNull ?? false;
  let toBlobReturnsNull = options.toBlobReturnsNull ?? false;
  let drawImageThrows = options.drawImageThrows;
  let clipboardRejects = options.clipboardRejects ?? false;
  let imageHandler: (img: MockImage, src: string) => void =
    options.onImageSrc ??
    ((img) => {
      const mode = options.imageMode ?? 'sync-ready';
      if (mode === 'sync-ready') {
        img.complete = true;
        img.naturalWidth = 64;
        img.naturalHeight = 48;
      } else if (mode === 'sync-broken') {
        img.complete = true;
        img.naturalWidth = 0;
        img.naturalHeight = 0;
      }
    });

  // Track timers across both `globalThis` and `window`.
  const wrappedSetTimeout = ((cb: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    const runner = (): void => {
      activeTimers.delete(handle);
      timerCallbacks.delete(handle);
      cb(...args);
    };
    const handle = savedSetTimeout(runner, delay);
    activeTimers.add(handle);
    timerCallbacks.set(handle, runner);
    return handle;
  }) as typeof setTimeout;

  const wrappedClearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
    if (handle !== undefined) {
      activeTimers.delete(handle);
      timerCallbacks.delete(handle);
    }
    savedClearTimeout(handle);
  }) as typeof clearTimeout;

  globalThis.setTimeout = wrappedSetTimeout;
  globalThis.clearTimeout = wrappedClearTimeout;
  Object.defineProperty(win, 'setTimeout', { configurable: true, writable: true, value: wrappedSetTimeout });
  Object.defineProperty(win, 'clearTimeout', { configurable: true, writable: true, value: wrappedClearTimeout });

  // Track rAF.
  let nextRafId = 1;
  const mockRequestAnimationFrame = (cb: (ts: number) => void): number => {
    const id = nextRafId++;
    pendingRafs.set(id, cb);
    return id;
  };
  const mockCancelAnimationFrame = (id: number): void => {
    pendingRafs.delete(id);
  };
  Object.defineProperty(win, 'requestAnimationFrame', {
    configurable: true,
    writable: true,
    value: mockRequestAnimationFrame,
  });
  Object.defineProperty(win, 'cancelAnimationFrame', {
    configurable: true,
    writable: true,
    value: mockCancelAnimationFrame,
  });

  // Track ObjectURL lifecycle.
  let nextBlobUrlId = 1;
  URL.createObjectURL = (obj: Blob | MediaSource): string => {
    const url = `blob:ostis-test-${nextBlobUrlId++}`;
    if (obj instanceof Blob) {
      createdObjectUrls.set(url, obj);
    }
    activeObjectUrls.add(url);
    return url;
  };
  URL.revokeObjectURL = (url: string): void => {
    activeObjectUrls.delete(url);
  };

  // Controllable matchMedia.
  Object.defineProperty(win, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      media: query,
      matches: true,
      addEventListener: (_type: string, listener: () => void) => {
        mediaListeners.add({ query, listener });
      },
      removeEventListener: (_type: string, listener: () => void) => {
        for (const item of [...mediaListeners]) {
          if (item.query === query && item.listener === listener) mediaListeners.delete(item);
        }
      },
    }),
  });

  // Controllable ResizeObserver.
  class MockResizeObserver {
    private readonly entry: { cb: () => void; targets: Set<Element> };
    constructor(cb: () => void) {
      this.entry = { cb, targets: new Set() };
    }
    observe(target: Element): void {
      this.entry.targets.add(target);
      activeResizeObservers.add(this.entry);
    }
    unobserve(target: Element): void {
      this.entry.targets.delete(target);
      if (this.entry.targets.size === 0) activeResizeObservers.delete(this.entry);
    }
    disconnect(): void {
      this.entry.targets.clear();
      activeResizeObservers.delete(this.entry);
    }
  }
  Object.defineProperty(win, 'ResizeObserver', { configurable: true, writable: true, value: MockResizeObserver });

  // Controllable Image.
  class BoundMockImage extends MockImage {
    constructor() {
      super((img, src) => imageHandler(img, src));
      createdImages.push(this);
    }
  }
  Object.defineProperty(win, 'Image', { configurable: true, writable: true, value: BoundMockImage });

  // Clipboard mock.
  Object.defineProperty(win.navigator, 'clipboard', {
    configurable: true,
    writable: true,
    value: {
      writeText: async (text: string): Promise<void> => {
        if (clipboardRejects) throw new Error('Clipboard denied');
        copiedTexts.push(text);
      },
    },
  });

  // Fullscreen setup (can simulate iOS/iPadOS Safari where fullscreenElement is undefined).
  if (options.fullscreenSupported === false) {
    Object.defineProperty(win.document, 'fullscreenElement', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    Object.defineProperty(win.document, 'exitFullscreen', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    Object.defineProperty(win.document.documentElement, 'requestFullscreen', {
      configurable: true,
      writable: true,
      value: undefined,
    });
  } else {
    Object.defineProperty(win.document, 'fullscreenElement', {
      configurable: true,
      writable: true,
      value: null,
    });
  }

  // Canvas 2D and toBlob mocks + tracking every created canvas.
  const canvasRects = new WeakMap<HTMLCanvasElement, DOMRect>();
  const origCreateElement = win.document.createElement.bind(win.document);
  win.document.createElement = ((tagName: string, createOpts?: ElementCreationOptions) => {
    const el = origCreateElement(tagName, createOpts);
    if (tagName.toLowerCase() === 'canvas') {
      const canvas = el as unknown as HTMLCanvasElement;
      createdCanvases.push(canvas);
      Object.defineProperty(canvas, 'getContext', {
        configurable: true,
        writable: true,
        value: (contextId: string) => {
          if (contextId !== '2d' || getContextReturnsNull) return null;
          let ctx = canvasContexts.get(canvas);
          if (ctx === undefined) {
            ctx = new MockCanvas2DContext({
              drawImageThrows: () => drawImageThrows?.() ?? null,
            });
            canvasContexts.set(canvas, ctx);
          }
          return ctx;
        },
      });
      Object.defineProperty(canvas, 'toBlob', {
        configurable: true,
        writable: true,
        value: (callback: (blob: Blob | null) => void, type?: string) => {
          if (toBlobReturnsNull) {
            callback(null);
            return;
          }
          callback(new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: type ?? 'image/png' }));
        },
      });
      const origGetBoundingClientRect = canvas.getBoundingClientRect.bind(canvas);
      Object.defineProperty(canvas, 'getBoundingClientRect', {
        configurable: true,
        writable: true,
        value: () => canvasRects.get(canvas) ?? origGetBoundingClientRect(),
      });
    } else if (tagName.toLowerCase() === 'a') {
      const anchor = el as unknown as HTMLAnchorElement;
      Object.defineProperty(anchor, 'click', {
        configurable: true,
        writable: true,
        value: () => {
          downloads.push({
            href: anchor.href,
            download: anchor.download,
            isConnected: anchor.isConnected,
          });
        },
      });
    }
    return el;
  }) as typeof win.document.createElement;

  // Polyfill PointerEvent if missing or lacking pointerId in happy-dom.
  class TestPointerEvent extends (win.MouseEvent as unknown as typeof MouseEvent) {
    readonly pointerId: number;
    readonly pointerType: string;
    readonly pressure: number;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 1;
      this.pointerType = init.pointerType ?? 'mouse';
      this.pressure = init.pressure ?? 0.5;
    }
  }
  Object.defineProperty(win, 'PointerEvent', { configurable: true, writable: true, value: TestPointerEvent });

  class TestWheelEvent extends (win.MouseEvent as unknown as typeof MouseEvent) {
    readonly deltaX: number;
    readonly deltaY: number;
    readonly deltaZ: number;
    readonly deltaMode: number;
    constructor(type: string, init: WheelEventInit = {}) {
      super(type, init);
      this.deltaX = init.deltaX ?? 0;
      this.deltaY = init.deltaY ?? 0;
      this.deltaZ = init.deltaZ ?? 0;
      this.deltaMode = init.deltaMode ?? 0;
    }
  }
  Object.defineProperty(win, 'WheelEvent', { configurable: true, writable: true, value: TestWheelEvent });

  // Install globals.
  const assignGlobal = (key: string, value: unknown): void => {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  };
  assignGlobal('window', win);
  assignGlobal('document', win.document);
  assignGlobal('navigator', win.navigator);
  assignGlobal('Element', win.Element);
  assignGlobal('HTMLElement', win.HTMLElement);
  assignGlobal('HTMLCanvasElement', win.HTMLCanvasElement);
  assignGlobal('HTMLInputElement', win.HTMLInputElement);
  assignGlobal('HTMLSelectElement', win.HTMLSelectElement);
  assignGlobal('HTMLTextAreaElement', win.HTMLTextAreaElement);
  assignGlobal('HTMLButtonElement', win.HTMLButtonElement);
  assignGlobal('HTMLAnchorElement', win.HTMLAnchorElement);
  assignGlobal('Node', win.Node);
  assignGlobal('Event', win.Event);
  assignGlobal('CustomEvent', win.CustomEvent);
  assignGlobal('MouseEvent', win.MouseEvent);
  assignGlobal('PointerEvent', TestPointerEvent);
  assignGlobal('KeyboardEvent', win.KeyboardEvent);
  assignGlobal('WheelEvent', TestWheelEvent);
  assignGlobal('FocusEvent', win.FocusEvent);
  assignGlobal('DOMRect', win.DOMRect);
  assignGlobal('ResizeObserver', MockResizeObserver);
  assignGlobal('Image', BoundMockImage);
  assignGlobal('requestAnimationFrame', mockRequestAnimationFrame);
  assignGlobal('cancelAnimationFrame', mockCancelAnimationFrame);
  assignGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  const mountedRoots = new Set<{ root: ReactDomClient.Root; container: HTMLDivElement }>();

  const env: DomTestEnv = {
    window: win,
    document: win.document as unknown as Document,
    createdCanvases,
    canvasContexts,
    createdImages,
    downloads,
    copiedTexts,
    createdObjectUrls,
    activeObjectUrls,
    activeTimers,
    pendingRafs,
    activeResizeObservers,
    setImageBehavior(mode) {
      if (typeof mode === 'function') {
        imageHandler = mode;
      } else {
        imageHandler = (img) => {
          if (mode === 'sync-ready') {
            img.complete = true;
            img.naturalWidth = 64;
            img.naturalHeight = 48;
          } else if (mode === 'sync-broken') {
            img.complete = true;
            img.naturalWidth = 0;
            img.naturalHeight = 0;
          }
        };
      }
    },
    setGetContextReturnsNull(value) {
      getContextReturnsNull = value;
    },
    setToBlobReturnsNull(value) {
      toBlobReturnsNull = value;
    },
    setDrawImageThrows(fn) {
      drawImageThrows = fn;
    },
    setClipboardRejects(value) {
      clipboardRejects = value;
    },
    setCanvasRect(canvas, rect) {
      const left = rect.left ?? 0;
      const top = rect.top ?? 0;
      const domRect = new win.DOMRect(left, top, rect.width, rect.height) as unknown as DOMRect;
      canvasRects.set(canvas, domRect);
    },
    triggerResize() {
      act(() => {
        for (const entry of [...activeResizeObservers]) {
          entry.cb();
        }
      });
    },
    triggerDprChange(nextDpr) {
      act(() => {
        Object.defineProperty(win, 'devicePixelRatio', { configurable: true, writable: true, value: nextDpr });
        for (const item of [...mediaListeners]) {
          item.listener();
        }
      });
    },
    flushRafs() {
      act(() => {
        const snapshot = [...pendingRafs.entries()];
        pendingRafs.clear();
        for (const [, cb] of snapshot) {
          cb(performance.now());
        }
      });
    },
    flushTimers() {
      act(() => {
        const runners = [...timerCallbacks.values()];
        for (const runner of runners) runner();
      });
    },
    mountReact(element) {
      const rawContainer = win.document.createElement('div');
      win.document.body.appendChild(rawContainer);
      const container = rawContainer as unknown as HTMLDivElement;
      const root = createRoot(container);
      const record = { root, container };
      mountedRoots.add(record);
      act(() => {
        root.render(element);
      });
      return {
        container,
        rerender(nextEl) {
          act(() => {
            root.render(nextEl);
          });
        },
        unmount() {
          if (!mountedRoots.has(record)) return;
          mountedRoots.delete(record);
          act(() => {
            root.unmount();
          });
          container.remove();
        },
      };
    },
    assertNoLeaks() {
      assert.equal(activeTimers.size, 0, `Expected 0 leaked timers, found ${activeTimers.size}`);
      assert.equal(pendingRafs.size, 0, `Expected 0 leaked rAF callbacks, found ${pendingRafs.size}`);
      assert.equal(activeObjectUrls.size, 0, `Expected 0 leaked ObjectURLs, found ${activeObjectUrls.size}`);
      assert.equal(
        activeResizeObservers.size,
        0,
        `Expected 0 leaked ResizeObservers, found ${activeResizeObservers.size}`,
      );
      assert.equal(mediaListeners.size, 0, `Expected 0 leaked matchMedia listeners, found ${mediaListeners.size}`);
    },
    dispose() {
      for (const rec of [...mountedRoots]) {
        mountedRoots.delete(rec);
        act(() => {
          rec.root.unmount();
        });
        rec.container.remove();
      }
      for (const timer of [...activeTimers]) {
        savedClearTimeout(timer);
      }
      activeTimers.clear();
      timerCallbacks.clear();
      pendingRafs.clear();
      activeResizeObservers.clear();
      mediaListeners.clear();
      activeObjectUrls.clear();
      win.close();
      globalThis.setTimeout = savedSetTimeout;
      globalThis.clearTimeout = savedClearTimeout;
      URL.createObjectURL = savedCreateObjectURL;
      URL.revokeObjectURL = savedRevokeObjectURL;
      for (const key of GLOBAL_KEYS) {
        const desc = savedDescriptors.get(key);
        if (desc === undefined) {
          delete g[key];
        } else {
          Object.defineProperty(globalThis, key, desc);
        }
      }
    },
  };

  return env;
}

/** Dispatches a React-observable value change on `<input>`, `<textarea>`, or `<select>` inside `act()`. */
export function changeControlValue(
  el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
): void {
  act(() => {
    const proto = Object.getPrototypeOf(el) as { value?: string };
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter !== undefined) {
      setter.call(el, value);
    } else {
      el.value = value;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

/** Dispatches a bubbling click event on an element inside `act()`. */
export function clickElement(el: Element): void {
  act(() => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

/** Flushes pending microtasks inside `act()` so async state transitions settle deterministically. */
export async function flushAsync(turns = 4): Promise<void> {
  await act(async () => {
    for (let i = 0; i < turns; i++) {
      await Promise.resolve();
    }
  });
}
