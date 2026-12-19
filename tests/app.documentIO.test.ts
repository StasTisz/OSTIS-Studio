import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, test } from 'node:test';
import { act, createElement, useEffect } from 'react';
import { addElement, buildNode, createDocument } from '../src/core/document.ts';
import { ScType } from '../src/core/types.ts';
import { EditorController } from '../src/input/controller.ts';
import { LIGHT_THEME } from '../src/rendering/alphabet.ts';
import type * as SamplesModule from '../src/app/samples.ts';
import type * as TopBarModule from '../src/app/TopBar.tsx';
import type * as UseDocumentIOModule from '../src/app/useDocumentIO.ts';
import type { DocumentIO } from '../src/app/useDocumentIO.ts';
import {
  changeControlValue,
  clickElement,
  createDomTestEnv,
  createViteLoader,
  flushAsync,
} from './helpers/domHarness.ts';

const loader = await createViteLoader();
after(async () => {
  await loader.close();
});

const samplesMod = await loader.load<typeof SamplesModule>('/src/app/samples.ts');
const ioMod = await loader.load<typeof UseDocumentIOModule>('/src/app/useDocumentIO.ts');
const { TopBar } = await loader.load<typeof TopBarModule>('/src/app/TopBar.tsx');

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(err: unknown): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeOkResponse(bytes: Uint8Array): Response {
  return {
    ok: true,
    status: 200,
    async arrayBuffer() {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    },
  } as unknown as Response;
}

function readRepoSample(fileName: string): Uint8Array {
  return new Uint8Array(readFileSync(resolve('src/app/samples', fileName)));
}

test('samples.ts binds valid Vite ?url entries for every built-in sample', () => {
  assert.equal(samplesMod.BUILTIN_SAMPLES.length, samplesMod.BUILTIN_SAMPLE_CATALOG.length);
  for (const sample of samplesMod.BUILTIN_SAMPLES) {
    assert.ok(sample.url.length > 0, `expected non-empty Vite URL for ${sample.id}`);
    assert.ok(sample.fileName.endsWith('.gwf') || sample.fileName.endsWith('.scs'));
  }
});

test('UI-C3: useDocumentIO cancels startup fetch, handles out-of-order samples, avoids selectedSampleId poisoning, and falls back to untitled.scs', async () => {
  const env = createDomTestEnv();
  const savedFetch = globalThis.fetch;
  try {
    const sample0 = samplesMod.BUILTIN_SAMPLES[0]!;
    const sampleScs = samplesMod.BUILTIN_SAMPLES.find((s) => s.id === 'kr_variant_100_scs')!;
    const sampleEn = samplesMod.BUILTIN_SAMPLES.find((s) => s.id === 'kr_variant_100_en_scs')!;
    const sampleErr = samplesMod.BUILTIN_SAMPLES.find((s) => s.id === 'kr_variant_100_syntax_error_scs')!;

    const bytes0 = readRepoSample(sample0.fileName);
    const bytesScs = readRepoSample(sampleScs.fileName);
    const bytesEn = readRepoSample(sampleEn.fileName);
    const bytesErr = readRepoSample(sampleErr.fileName);

    const pendingFetches: {
      url: string;
      signal: AbortSignal | undefined;
      deferred: Deferred<Response>;
    }[] = [];

    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const deferred = createDeferred<Response>();
      pendingFetches.push({ url, signal: init?.signal ?? undefined, deferred });
      return deferred.promise;
    }) as typeof fetch;

    const controller = new EditorController(createDocument());
    const toasts: string[] = [];
    let latestIo!: DocumentIO;

    function Harness() {
      const io = ioMod.useDocumentIO(controller, (m) => toasts.push(m), true, true, true, LIGHT_THEME);
      useEffect(() => {
        latestIo = io;
      });
      latestIo = io;
      return null;
    }

    const mounted = env.mountReact(createElement(Harness));
    assert.equal(pendingFetches.length, 1, 'startup must initiate fetch for BUILTIN_SAMPLES[0]');

    // 1. Calling newDocument() while startup fetch is in flight aborts startup fetch and keeps empty doc.
    act(() => {
      latestIo.newDocument();
    });
    assert.equal(pendingFetches[0]!.signal?.aborted, true, 'startup AbortSignal must be aborted by newDocument()');
    pendingFetches[0]!.deferred.resolve(makeOkResponse(bytes0));
    await flushAsync();
    assert.equal(controller.getDocument().elements.size, 0, 'stale startup response must NOT overwrite newDocument');
    assert.equal(latestIo.docName, 'untitled.scs');
    assert.equal(latestIo.selectedSampleId, '');

    // 2. Out-of-order loadSample(A slow) then loadSample(B fast): A resolving late must NOT overwrite B.
    let pA!: Promise<void>;
    let pB!: Promise<void>;
    act(() => {
      pA = latestIo.loadSample(sampleScs.id);
      pB = latestIo.loadSample(sampleEn.id);
    });
    const fetchA = pendingFetches[1]!;
    const fetchB = pendingFetches[2]!;
    assert.equal(fetchA.signal?.aborted, true, 'superseded loadSample A must be aborted');
    fetchB.deferred.resolve(makeOkResponse(bytesEn));
    await act(async () => {
      await pB;
    });
    assert.equal(latestIo.docName, sampleEn.fileName);
    assert.equal(latestIo.selectedSampleId, sampleEn.id);
    const enCount = controller.getDocument().elements.size;
    assert.ok(enCount > 0);

    fetchA.deferred.resolve(makeOkResponse(bytesScs));
    await act(async () => {
      await pA;
    });
    assert.equal(latestIo.docName, sampleEn.fileName, 'stale response A must not overwrite B');
    assert.equal(latestIo.selectedSampleId, sampleEn.id);
    assert.equal(controller.getDocument().elements.size, enCount);

    // 3. Loading broken sample must NOT poison selectedSampleId.
    let pErr!: Promise<void>;
    act(() => {
      pErr = latestIo.loadSample(sampleErr.id);
    });
    pendingFetches[3]!.deferred.resolve(makeOkResponse(bytesErr));
    await act(async () => {
      await pErr;
    });
    assert.equal(latestIo.selectedSampleId, sampleEn.id, 'syntax-error sample must not poison selectedSampleId');
    assert.ok(toasts.length > 0);

    // 4. openFile resets selectedSampleId to '' so user can re-select sample 0 later.
    const fakeFile = {
      name: 'custom.scs',
      async arrayBuffer() {
        const encoded = new TextEncoder().encode('alpha -> beta;;');
        return encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
      },
    } as unknown as File;
    await act(async () => {
      await latestIo.openFile(fakeFile);
    });
    assert.equal(latestIo.docName, 'custom.scs');
    assert.equal(latestIo.selectedSampleId, '');
    assert.equal(controller.getDocument().elements.size, 3);

    mounted.unmount();

    // 5. Startup failure sets docName = 'untitled.scs', selectedSampleId = '', and shows soft toast.
    pendingFetches.length = 0;
    toasts.length = 0;
    const ctrl2 = new EditorController(createDocument());
    let latestIo2!: DocumentIO;
    function FailHarness() {
      const io = ioMod.useDocumentIO(ctrl2, (m) => toasts.push(m), true, true, true, LIGHT_THEME);
      latestIo2 = io;
      return null;
    }
    const mounted2 = env.mountReact(createElement(FailHarness));
    pendingFetches[0]!.deferred.reject(new Error('network offline'));
    await flushAsync();
    assert.equal(latestIo2.docName, 'untitled.scs');
    assert.equal(latestIo2.selectedSampleId, '');
    assert.ok(toasts.some((t) => t.includes('Не удалось загрузить стартовый пример')));
    mounted2.unmount();
    env.assertNoLeaks();
  } finally {
    globalThis.fetch = savedFetch;
    env.dispose();
  }
});

test('UI-M4 & UI-M13: downloads mount <a> in DOM, exportPng guards double click, downloadScs catches errors, and unmount leaks 0 resources', async () => {
  const env = createDomTestEnv();
  const savedFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => ({
      ok: false,
      status: 404,
      async arrayBuffer() {
        return new ArrayBuffer(0);
      },
    })) as unknown as typeof fetch;

    const doc = createDocument();
    addElement(doc, buildNode(doc, { scType: ScType.ConstNode.value, pos: { x: 10, y: 20 }, systemIdtf: 'a' }, '1'));
    const controller = new EditorController(doc);
    const toasts: string[] = [];
    let latestIo!: DocumentIO;

    function Harness() {
      const io = ioMod.useDocumentIO(controller, (m) => toasts.push(m), true, true, true, LIGHT_THEME);
      latestIo = io;
      return null;
    }

    const mounted = env.mountReact(createElement(Harness));
    await flushAsync();
    toasts.length = 0;

    // Trigger all sync exports and verify <a> was connected to DOM during click and removed afterward.
    act(() => {
      latestIo.saveGwf();
      latestIo.saveScsFile();
      latestIo.downloadScs('a -> b;;');
      latestIo.exportSvg();
    });
    assert.equal(env.downloads.length, 4);
    for (const d of env.downloads) {
      assert.equal(d.isConnected, true, `download anchor for ${d.download} must be mounted in DOM when clicked`);
      assert.ok(d.href.startsWith('blob:'));
    }
    assert.equal(env.document.querySelectorAll('a').length, 0, 'anchors must be removed in finally');

    // Double-click exportPng guard: calling exportPng twice concurrently triggers only 1 PNG download.
    env.downloads.length = 0;
    await act(async () => {
      await Promise.all([latestIo.exportPng(), latestIo.exportPng()]);
    });
    assert.equal(env.downloads.length, 1, 'concurrent exportPng calls must be deduplicated');
    assert.equal(env.downloads[0]!.download, 'untitled.png');

    // downloadScs error path is caught via try/catch and surfaces a toast without leaking ObjectURLs.
    const savedCreateObj = URL.createObjectURL;
    URL.createObjectURL = () => {
      throw new Error('Blob quota exceeded');
    };
    try {
      toasts.length = 0;
      act(() => {
        latestIo.downloadScs('a -> b;;');
      });
      assert.ok(toasts.some((t) => t.includes('Blob quota exceeded')));
    } finally {
      URL.createObjectURL = savedCreateObj;
    }

    // If anchor.click() throws after URL.createObjectURL succeeded, the ObjectURL must be revoked immediately.
    const activeBeforeThrow = env.activeObjectUrls.size;
    const origCreateEl = env.document.createElement.bind(env.document);
    env.document.createElement = ((tag: string, opts?: ElementCreationOptions) => {
      const el = origCreateEl(tag, opts);
      if (tag.toLowerCase() === 'a') {
        Object.defineProperty(el, 'click', {
          configurable: true,
          value: () => {
            throw new Error('Synthetic anchor click failure');
          },
        });
      }
      return el;
    }) as typeof env.document.createElement;
    try {
      toasts.length = 0;
      act(() => {
        latestIo.downloadScs('a -> b;;');
      });
      assert.ok(toasts.some((t) => t.includes('Synthetic anchor click failure')));
      assert.equal(env.activeObjectUrls.size, activeBeforeThrow, 'failed click must revoke ObjectURL immediately');
    } finally {
      env.document.createElement = origCreateEl;
    }

    // Unmount cleans up all pending ObjectURL revoke timers and revokes URLs cleanly.
    mounted.unmount();
    env.assertNoLeaks();
  } finally {
    globalThis.fetch = savedFetch;
    env.dispose();
  }
});

test('UI-m2 & UI-C3: TopBar menus support ARIA, Escape closes menu without clearing selection, sample 0 re-selection works, and empty auto-layout reports honest toast', async () => {
  const env = createDomTestEnv();
  const savedFetch = globalThis.fetch;
  try {
    const sample0 = samplesMod.BUILTIN_SAMPLES[0]!;
    const bytes0 = readRepoSample(sample0.fileName);
    globalThis.fetch = (async () => makeOkResponse(bytes0)) as unknown as typeof fetch;

    const controller = new EditorController(createDocument());
    const toasts: string[] = [];
    let latestIo!: DocumentIO;

    function Shell() {
      const io = ioMod.useDocumentIO(controller, (m) => toasts.push(m), true, true, true, LIGHT_THEME);
      latestIo = io;
      return createElement(TopBar, {
        controller,
        io,
        panelOpen: false,
        panelTab: 'inspector',
        onTogglePanel: () => {},
        themeMode: 'light',
        onToggleTheme: () => {},
        compactScsImport: true,
        onToggleCompactScsImport: () => {},
        hideDictionaryNodes: true,
        redundantDictCount: 0,
        onToggleHideDictionaryNodes: () => {},
        saveScsWithLayout: true,
        onToggleSaveScsWithLayout: () => {},
        gridStyle: 'lines',
        onSetGridStyle: () => {},
        zoomPercent: 100,
        counts: { nodes: controller.getDocument().elements.size, pairs: 0, buses: 0, contours: 0 },
        isFullscreen: false,
        onToggleFullscreen: () => {},
        showToast: (m) => toasts.push(m),
      });
    }

    const mounted = env.mountReact(createElement(Shell));
    await flushAsync();
    assert.equal(latestIo.selectedSampleId, sample0.id);

    // Select a node and register a bubble window keydown listener simulating App canvas Escape handler.
    const firstNodeId = [...controller.getDocument().elements.keys()][0]!;
    controller.select([firstNodeId]);
    let bubbleEscapeSeen = false;
    const onBubbleKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') bubbleEscapeSeen = true;
    };
    window.addEventListener('keydown', onBubbleKeyDown);
    try {
      // Open File menu and verify ARIA.
      const fileBtn = mounted.container.querySelector<HTMLButtonElement>('.office-file-btn')!;
      assert.equal(fileBtn.getAttribute('aria-haspopup'), 'menu');
      assert.equal(fileBtn.getAttribute('aria-expanded'), 'false');
      clickElement(fileBtn);
      assert.equal(fileBtn.getAttribute('aria-expanded'), 'true');
      assert.ok(mounted.container.querySelectorAll('[role="menuitem"]').length >= 5);

      // Press Escape: menu closes AND selection is NOT cleared (propagation stopped!).
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      assert.equal(fileBtn.getAttribute('aria-expanded'), 'false');
      assert.equal(bubbleEscapeSeen, false, 'Escape on open menu must stop propagation before canvas handler');
      assert.equal(controller.getSelectedIds().has(firstNodeId), true);

      // Re-open File menu, click "Новый документ" -> selectedSampleId becomes '', then re-select sample 0!
      clickElement(fileBtn);
      const newDocBtn = [...mounted.container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) =>
        b.textContent?.includes('Новый документ'),
      )!;
      clickElement(newDocBtn);
      assert.equal(latestIo.selectedSampleId, '');
      assert.equal(controller.getDocument().elements.size, 0);

      // Empty document: open View menu and click "Автораскладка графа" -> honest empty toast!
      const viewBtn = mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Параметры и вид"]')!;
      assert.equal(viewBtn.getAttribute('aria-haspopup'), 'menu');
      clickElement(viewBtn);
      toasts.length = 0;
      const layoutBtn = [...mounted.container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) =>
        b.textContent?.includes('Автораскладка графа'),
      )!;
      clickElement(layoutBtn);
      assert.ok(
        toasts.some((t) => t.includes('документ пуст')),
        `expected empty layout toast, got ${JSON.stringify(toasts)}`,
      );

      // Now open File menu and re-select the 1st sample via <select aria-label="Примеры">.
      clickElement(fileBtn);
      const sampleSelect = mounted.container.querySelector<HTMLSelectElement>('select[aria-label="Примеры"]')!;
      assert.equal(sampleSelect.value, '');
      changeControlValue(sampleSelect, sample0.id);
      await flushAsync();
      assert.equal(latestIo.selectedSampleId, sample0.id);
      assert.ok(controller.getDocument().elements.size > 0, 're-selecting 1st sample must reload it');
    } finally {
      window.removeEventListener('keydown', onBubbleKeyDown);
    }

    mounted.unmount();
    env.assertNoLeaks();
  } finally {
    globalThis.fetch = savedFetch;
    env.dispose();
  }
});
