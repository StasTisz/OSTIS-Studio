import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, test } from 'node:test';
import { act, createElement } from 'react';
import { NO_PARENT, addElement, buildBus, buildNode, createDocument } from '../src/core/document.ts';
import { findRedundantDictionaryNodeIds, type ScgNode } from '../src/core/model.ts';
import { ScType } from '../src/core/types.ts';
import { EditorController } from '../src/input/controller.ts';
import { LIGHT_THEME } from '../src/rendering/alphabet.ts';
import { sceneToScreen } from '../src/rendering/viewport.ts';
import { readScs } from '../src/serialization/scs/read.ts';
import type * as AppModule from '../src/app/App.tsx';
import type * as MainModule from '../src/app/main.tsx';
import type * as ScgCanvasModule from '../src/app/ScgCanvas.tsx';
import type * as ScgGlyphModule from '../src/app/ScgGlyph.tsx';
import { clickElement, createDomTestEnv, createViteLoader, flushAsync } from './helpers/domHarness.ts';

const loader = await createViteLoader();
after(async () => {
  await loader.close();
});

const { App } = await loader.load<typeof AppModule>('/src/app/App.tsx');
const { ScgCanvas } = await loader.load<typeof ScgCanvasModule>('/src/app/ScgCanvas.tsx');
const { ScgGlyph } = await loader.load<typeof ScgGlyphModule>('/src/app/ScgGlyph.tsx');
const { mountApp } = await loader.load<typeof MainModule>('/src/app/main.tsx');

function makeOfflineFetch(): typeof fetch {
  return (async () => ({
    ok: false,
    status: 503,
    async arrayBuffer() {
      return new ArrayBuffer(0);
    },
  })) as unknown as typeof fetch;
}

test('UI-C4: hidden dictionary nodes on infosec_kb.scs cannot be clicked, erased, snapped, swallowed by contour, or distort fitToDocument', () => {
  const scsText = readFileSync(resolve('src/app/samples/infosec_kb.scs'), 'utf8');
  const { document: doc } = readScs(scsText, { foldMainIdtf: true });
  const hiddenIds = findRedundantDictionaryNodeIds(doc);
  assert.ok(hiddenIds.size >= 30, `expected >= 30 hidden dictionary nodes in infosec_kb.scs, got ${hiddenIds.size}`);

  const hiddenId = hiddenIds.has('106') ? '106' : [...hiddenIds][0]!;
  const hiddenNode = doc.elements.get(hiddenId) as ScgNode;
  assert.equal(hiddenNode.kind, 'node');
  // Move hidden node to an isolated clear spot far from visible elements so we test empty-space clicks over it.
  hiddenNode.pos = { x: 50_000, y: 50_000 };

  const controller = new EditorController(doc, { surfaceWidth: 1000, surfaceHeight: 800 });
  controller.loadDocument(doc, true, hiddenIds);

  // fitToDocument must ignore the hidden node at (50000, 50000), keeping reasonable zoom.
  const zoomWithHidden = controller.getViewport().zoom;
  assert.ok(zoomWithHidden > 0.15, `hidden node at 50000 distorted fitToDocument zoom to ${zoomWithHidden}`);

  const screenPt = sceneToScreen(controller.getViewport(), hiddenNode.pos);
  const tapped: string[] = [];
  controller.onElementTap((id) => tapped.push(id));

  // 1. Select click directly over hidden node must NOT select or tap it.
  controller.setTool('select');
  controller.onPointerDown({
    pointerId: 1,
    pointerType: 'mouse',
    x: screenPt.x,
    y: screenPt.y,
    button: 0,
    buttons: 1,
    timeStamp: 1,
  });
  controller.onPointerUp({
    pointerId: 1,
    pointerType: 'mouse',
    x: screenPt.x,
    y: screenPt.y,
    button: 0,
    buttons: 0,
    timeStamp: 2,
  });
  assert.equal(controller.getSelectedIds().has(hiddenId), false);
  assert.deepEqual(tapped, []);

  // 2. Eraser over hidden node must NOT delete it.
  controller.setTool('eraser');
  controller.onPointerDown({
    pointerId: 2,
    pointerType: 'mouse',
    x: screenPt.x,
    y: screenPt.y,
    button: 0,
    buttons: 1,
    timeStamp: 3,
  });
  controller.onPointerUp({
    pointerId: 2,
    pointerType: 'mouse',
    x: screenPt.x,
    y: screenPt.y,
    button: 0,
    buttons: 0,
    timeStamp: 4,
  });
  assert.equal(doc.elements.has(hiddenId), true);

  // 3. Pair tool over hidden node must NOT snap to it.
  controller.setTool('pair');
  controller.onPointerDown({
    pointerId: 3,
    pointerType: 'mouse',
    x: screenPt.x,
    y: screenPt.y,
    button: 0,
    buttons: 1,
    timeStamp: 5,
  });
  const pairGesture = controller.getGesture();
  assert.equal(pairGesture?.mode, 'pair');
  assert.equal(pairGesture.beginSnap, null, 'pair tool must not snap onto hidden dictionary node');
  controller.onPointerCancel({
    pointerId: 3,
    pointerType: 'mouse',
    x: screenPt.x,
    y: screenPt.y,
    button: 0,
    buttons: 0,
    timeStamp: 6,
  });

  // 4. Contour drawn around hidden node must NOT swallow it into the new contour!
  controller.setTool('contour');
  const r = 120;
  controller.onPointerDown({
    pointerId: 4,
    pointerType: 'mouse',
    x: screenPt.x - r,
    y: screenPt.y - r,
    button: 0,
    buttons: 1,
    timeStamp: 7,
  });
  let ts = 8;
  for (const [dx, dy] of [
    [r, -r],
    [r, r],
    [-r, r],
    [-r, -r],
  ] as const) {
    controller.onPointerMove({
      pointerId: 4,
      pointerType: 'mouse',
      x: screenPt.x + dx,
      y: screenPt.y + dy,
      button: 0,
      buttons: 1,
      timeStamp: ts++,
    });
  }
  controller.onPointerUp({
    pointerId: 4,
    pointerType: 'mouse',
    x: screenPt.x - r,
    y: screenPt.y - r,
    button: 0,
    buttons: 0,
    timeStamp: ts,
  });
  assert.equal(hiddenNode.parentId, NO_PARENT, 'contour drawn over hidden dictionary node must not swallow it');

  // 5. Programmatic selection APIs also uphold `selection ∩ hiddenIds = ∅`, and toggling hiddenIds prunes selection/hover.
  controller.select([hiddenId]);
  assert.equal(controller.getSelectedIds().has(hiddenId), false);
  controller.addToSelection(hiddenId);
  assert.equal(controller.getSelectedIds().has(hiddenId), false);
  controller.toggleSelection(hiddenId);
  assert.equal(controller.getSelectedIds().has(hiddenId), false);

  // Temporarily unhide, select & hover hiddenId, then re-hide -> both selection and hover are cleared.
  controller.setHiddenIds(new Set());
  controller.select([hiddenId]);
  assert.equal(controller.getSelectedIds().has(hiddenId), true);
  controller.onPointerMove({
    pointerId: 5,
    pointerType: 'mouse',
    x: screenPt.x,
    y: screenPt.y,
    button: 0,
    buttons: 0,
    timeStamp: ts + 1,
  });
  assert.equal(controller.getOverlay().hoveredId, hiddenId);
  controller.setHiddenIds(hiddenIds);
  assert.equal(controller.getSelectedIds().has(hiddenId), false);
  assert.equal(controller.getOverlay().hoveredId, null);
});

test('UI-C8: keyboard shortcuts support Russian layout Ctrl+Я (Undo) and Ctrl+Н / Ctrl+Shift+Я (Redo)', () => {
  const doc = createDocument();
  const controller = new EditorController(doc);
  controller.setTool('node');
  controller.onPointerDown({ pointerId: 1, pointerType: 'mouse', x: 50, y: 50, button: 0, buttons: 1, timeStamp: 1 });
  assert.equal(doc.elements.size, 1);

  // Russian Ctrl+Я (`key: 'я', code: 'KeyZ'`) triggers undo.
  assert.equal(controller.onKeyDown({ key: 'я', code: 'KeyZ', ctrlKey: true }), true);
  assert.equal(doc.elements.size, 0);

  // Russian Ctrl+Н (`key: 'н', code: 'KeyY'`) triggers redo.
  assert.equal(controller.onKeyDown({ key: 'н', code: 'KeyY', ctrlKey: true }), true);
  assert.equal(doc.elements.size, 1);

  // Russian Ctrl+Shift+Я triggers redo after undo.
  assert.equal(controller.onKeyDown({ key: 'Я', code: 'KeyZ', ctrlKey: true }), true);
  assert.equal(doc.elements.size, 0);
  assert.equal(controller.onKeyDown({ key: 'Я', code: 'KeyZ', ctrlKey: true, shiftKey: true }), true);
  assert.equal(doc.elements.size, 1);
});

test('UI-M7 & UI-M10: ScgCanvas ignores 0x0 rect, reacts to DPR changes, normalizes WheelEvent deltaMode, and ScgGlyph sanitizes invalid sizes', () => {
  const env = createDomTestEnv({ devicePixelRatio: 1 });
  try {
    const doc = createDocument();
    addElement(doc, buildNode(doc, { scType: ScType.ConstNode.value, pos: { x: 100, y: 100 } }, '1'));
    const controller = new EditorController(doc, { surfaceWidth: 800, surfaceHeight: 600 });
    controller.fitToDocument();
    const initialZoom = controller.getViewport().zoom;

    const mounted = env.mountReact(createElement(ScgCanvas, { controller, theme: LIGHT_THEME, gridStyle: 'lines' }));
    const canvas = mounted.container.querySelector<HTMLCanvasElement>('canvas.scg-canvas')!;
    assert.equal(canvas.getAttribute('aria-label'), 'Холст SCg-графа');

    // Default happy-dom rect is 0×0: must NOT call setSurfaceSize(1, 1) or shrink fitToDocument zoom to 10%!
    env.setCanvasRect(canvas, { width: 0, height: 0 });
    env.triggerResize();
    controller.fitToDocument();
    assert.equal(controller.getViewport().zoom, initialZoom, '0×0 canvas rect must not overwrite surface size to 1×1');

    // Resize to 800×600 -> updates backing store & renders with balanced saveDepth === 0.
    env.setCanvasRect(canvas, { width: 800, height: 600 });
    env.triggerResize();
    assert.equal(canvas.width, 800);
    assert.equal(canvas.height, 600);
    assert.equal(env.canvasContexts.get(canvas)?.saveDepth, 0);

    // DPR change from 1 -> 2 updates backing store to 1600×1200.
    env.triggerDprChange(2);
    assert.equal(canvas.width, 1600);
    assert.equal(canvas.height, 1200);

    // WheelEvent deltaMode normalization: DOM_DELTA_LINE (1) multiplies by 16, DOM_DELTA_PAGE (2) by rect.height.
    controller.setViewport({ zoom: 1, panX: 0, panY: 0 });
    act(() => {
      canvas.dispatchEvent(
        new WheelEvent('wheel', {
          deltaY: -3,
          deltaMode: 0,
          clientX: 400,
          clientY: 300,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    const zoomPixel = controller.getViewport().zoom;

    controller.setViewport({ zoom: 1, panX: 0, panY: 0 });
    act(() => {
      canvas.dispatchEvent(
        new WheelEvent('wheel', {
          deltaY: -3,
          deltaMode: 1,
          clientX: 400,
          clientY: 300,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    const zoomLine = controller.getViewport().zoom;
    assert.ok(
      zoomLine - 1 > (zoomPixel - 1) * 10,
      `expected deltaMode=1 zoom (${zoomLine}) >> deltaMode=0 (${zoomPixel})`,
    );

    controller.setViewport({ zoom: 1, panX: 0, panY: 0 });
    act(() => {
      canvas.dispatchEvent(
        new WheelEvent('wheel', {
          deltaY: -1,
          deltaMode: 2,
          clientX: 400,
          clientY: 300,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    const zoomPage = controller.getViewport().zoom;
    assert.ok(zoomPage > 1.5, `expected deltaMode=2 page zoom > 1.5, got ${zoomPage}`);

    mounted.unmount();
    assert.equal(canvas.width, 0, 'ScgCanvas unmount must release canvas width');
    assert.equal(canvas.height, 0, 'ScgCanvas unmount must release canvas height');

    // ScgGlyph with invalid sizes (NaN, 0, -10) stays positive and releases backing store on unmount.
    for (const badSize of [Number.NaN, 0, -10]) {
      const gMounted = env.mountReact(
        createElement(ScgGlyph, { kind: 'node', scType: ScType.ConstNode.value, theme: LIGHT_THEME, size: badSize }),
      );
      const gCanvas = gMounted.container.querySelector<HTMLCanvasElement>('canvas.scg-glyph')!;
      assert.ok(
        gCanvas.width >= 1 && gCanvas.height >= 1,
        `badSize=${String(badSize)} produced ${gCanvas.width}×${gCanvas.height}`,
      );
      gMounted.unmount();
      assert.equal(gCanvas.width, 0);
      assert.equal(gCanvas.height, 0);
    }

    env.assertNoLeaks();
  } finally {
    env.dispose();
  }
});

test('UI-C7, UI-M1, UI-M5, UI-M13, UI-m1, UI-m4: App handles iOS Safari fullscreen=undefined, Space/checkbox/button keys, HUD, Spec narrow clamp, and mountApp unmount with 0 leaks', async () => {
  const env = createDomTestEnv({ innerWidth: 320, innerHeight: 640, fullscreenSupported: false });
  const savedFetch = globalThis.fetch;
  try {
    globalThis.fetch = makeOfflineFetch();

    // UI-m4: mountApp(null) returns null safely.
    assert.equal(mountApp(null), null);

    // Mount full App via mountApp() into a root div.
    const rootDiv = env.document.createElement('div');
    env.document.body.appendChild(rootDiv);
    let appRoot: ReturnType<typeof mountApp> = null;
    act(() => {
      appRoot = mountApp(rootDiv);
    });
    assert.ok(appRoot !== null);
    await flushAsync();

    // UI-C7: fullscreenElement === undefined -> starts NOT fullscreen (`aria-pressed="false"`), click shows toast safely!
    const fsBtn = rootDiv.querySelector<HTMLButtonElement>('button[aria-label="На весь экран"]')!;
    assert.ok(fsBtn !== null, 'expected enter-fullscreen button when fullscreenElement === undefined');
    assert.equal(fsBtn.getAttribute('aria-pressed'), 'false');
    clickElement(fsBtn);
    await flushAsync();
    const toastEl = rootDiv.querySelector<HTMLElement>('.toast')!;
    assert.ok(toastEl !== null);
    assert.equal(toastEl.getAttribute('role'), 'status');
    assert.equal(toastEl.getAttribute('aria-live'), 'polite');
    assert.match(toastEl.textContent ?? '', /Полноэкранный режим недоступен/);

    // UI-m1: narrow viewport (< 340px) opening Spec tab clamps panel width <= innerWidth (320px).
    const specTabBtn = [...rootDiv.querySelectorAll<HTMLButtonElement>('.cad-top-right button')].find((b) =>
      b.textContent?.includes('Стандарт 0.10'),
    )!;
    clickElement(specTabBtn);
    const panel = rootDiv.querySelector<HTMLElement>('aside.side-panel')!;
    const panelWidthPx = Number.parseFloat(panel.style.width);
    assert.ok(
      Number.isFinite(panelWidthPx) && panelWidthPx <= 320,
      `Spec panel width ${panelWidthPx} overflowed 320px`,
    );

    // UI-M1: Space pressed on window then released inside a text input does NOT stick; Space on <button> is not hijacked;
    // digit hotkey '2' on checkbox STILL switches tool to 'node'!
    const textInput = env.document.createElement('input');
    textInput.type = 'text';
    rootDiv.appendChild(textInput);
    const checkbox = env.document.createElement('input');
    checkbox.type = 'checkbox';
    rootDiv.appendChild(checkbox);
    const btn = env.document.createElement('button');
    rootDiv.appendChild(btn);

    // Space down on button must NOT be preventDefault'd by canvas.
    const btnSpaceEv = new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true });
    act(() => {
      btn.dispatchEvent(btnSpaceEv);
    });
    assert.equal(btnSpaceEv.defaultPrevented, false, 'Space on <button> must not be hijacked by canvas');

    // Space down on canvas, then Space up inside textInput must still clear Space state.
    const spaceDownEv = new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true });
    act(() => {
      rootDiv.dispatchEvent(spaceDownEv);
    });
    assert.equal(spaceDownEv.defaultPrevented, true);
    act(() => {
      textInput.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', code: 'Space', bubbles: true }));
    });

    // Digit '2' on checkbox switches active tool to 'node' (aria-pressed="true" on Node tool button).
    act(() => {
      checkbox.dispatchEvent(
        new KeyboardEvent('keydown', { key: '2', code: 'Digit2', bubbles: true, cancelable: true }),
      );
    });
    const nodeBtn = rootDiv.querySelector<HTMLButtonElement>('button[aria-label="Узел"]')!;
    assert.equal(nodeBtn.getAttribute('aria-pressed'), 'true', 'hotkeys must work while checkbox is focused');

    // Create a node on canvas, then switch to 'select' and tap it -> opens QuickIdtf, then Delete closes QuickIdtf (UI-M5)!
    const canvas = rootDiv.querySelector<HTMLCanvasElement>('canvas.scg-canvas')!;
    env.setCanvasRect(canvas, { width: 800, height: 600 });
    env.triggerResize();
    act(() => {
      canvas.dispatchEvent(
        new PointerEvent('pointerdown', {
          pointerId: 10,
          pointerType: 'mouse',
          clientX: 200,
          clientY: 200,
          button: 0,
          buttons: 1,
          bubbles: true,
        }),
      );
      canvas.dispatchEvent(
        new PointerEvent('pointerup', {
          pointerId: 10,
          pointerType: 'mouse',
          clientX: 200,
          clientY: 200,
          button: 0,
          buttons: 0,
          bubbles: true,
        }),
      );
    });
    assert.match(rootDiv.querySelector('.cad-hud')?.textContent ?? '', /Узлы: 1/);

    // Switch to select ('1'), tap the node -> QuickIdtf opens, then press Delete -> node deleted & QuickIdtf closes!
    act(() => {
      rootDiv.dispatchEvent(
        new KeyboardEvent('keydown', { key: '1', code: 'Digit1', bubbles: true, cancelable: true }),
      );
    });
    act(() => {
      canvas.dispatchEvent(
        new PointerEvent('pointerdown', {
          pointerId: 11,
          pointerType: 'mouse',
          clientX: 200,
          clientY: 200,
          button: 0,
          buttons: 1,
          bubbles: true,
        }),
      );
      canvas.dispatchEvent(
        new PointerEvent('pointerup', {
          pointerId: 11,
          pointerType: 'mouse',
          clientX: 200,
          clientY: 200,
          button: 0,
          buttons: 0,
          bubbles: true,
        }),
      );
    });
    assert.ok(rootDiv.querySelector('.quick-idtf-wrap') !== null, 'tapping node should open QuickIdtf');
    // UI-M5: replacing the document with another document that ALSO contains node #'1' (via SpecTab "На холст") must close QuickIdtf!
    const loadSpecBtn = rootDiv.querySelector<HTMLButtonElement>('.spec-mini-btn.accent')!;
    clickElement(loadSpecBtn);
    assert.equal(
      rootDiv.querySelector('.quick-idtf-wrap'),
      null,
      'loading a replacement document that also has id "1" must close QuickIdtf immediately',
    );
    // Start a fresh document, add a node, tap to open QuickIdtf, then Delete -> QuickIdtf closes immediately.
    const fileBtnForNew = rootDiv.querySelector<HTMLButtonElement>('.office-file-btn')!;
    clickElement(fileBtnForNew);
    const newDocItem = [...rootDiv.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) =>
      b.textContent?.includes('Новый документ'),
    )!;
    clickElement(newDocItem);
    act(() => {
      rootDiv.dispatchEvent(
        new KeyboardEvent('keydown', { key: '2', code: 'Digit2', bubbles: true, cancelable: true }),
      );
      canvas.dispatchEvent(
        new PointerEvent('pointerdown', {
          pointerId: 101,
          pointerType: 'mouse',
          clientX: 200,
          clientY: 200,
          button: 0,
          buttons: 1,
          bubbles: true,
        }),
      );
      canvas.dispatchEvent(
        new PointerEvent('pointerup', {
          pointerId: 101,
          pointerType: 'mouse',
          clientX: 200,
          clientY: 200,
          button: 0,
          buttons: 0,
          bubbles: true,
        }),
      );
      rootDiv.dispatchEvent(
        new KeyboardEvent('keydown', { key: '1', code: 'Digit1', bubbles: true, cancelable: true }),
      );
      canvas.dispatchEvent(
        new PointerEvent('pointerdown', {
          pointerId: 102,
          pointerType: 'mouse',
          clientX: 200,
          clientY: 200,
          button: 0,
          buttons: 1,
          bubbles: true,
        }),
      );
      canvas.dispatchEvent(
        new PointerEvent('pointerup', {
          pointerId: 102,
          pointerType: 'mouse',
          clientX: 200,
          clientY: 200,
          button: 0,
          buttons: 0,
          bubbles: true,
        }),
      );
    });
    assert.ok(rootDiv.querySelector('.quick-idtf-wrap') !== null);
    act(() => {
      rootDiv.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Delete', code: 'Delete', bubbles: true, cancelable: true }),
      );
    });
    assert.equal(rootDiv.querySelector('.quick-idtf-wrap'), null, 'deleting node must close QuickIdtf immediately');

    // UI-M9: saveScsWithLayout in TopBarFileMenu stays strictly synchronized with ScsPreviewTab includeLayout!
    const scsTabBtn = [...rootDiv.querySelectorAll<HTMLButtonElement>('.cad-top-right button')].find(
      (b) => b.textContent === 'SCs',
    )!;
    clickElement(scsTabBtn);
    const scsLayoutCheckbox = [
      ...rootDiv.querySelectorAll<HTMLInputElement>('.scs-option-row input[type="checkbox"]'),
    ].find((cb) => cb.closest('label')?.textContent?.includes('@ostis-studio-layout'))!;
    assert.equal(scsLayoutCheckbox.checked, true);
    const fileMenuBtn = rootDiv.querySelector<HTMLButtonElement>('.office-file-btn')!;
    clickElement(fileMenuBtn);
    const fileLayoutCheckbox = rootDiv.querySelector<HTMLInputElement>('.menu-inline-check input[type="checkbox"]')!;
    assert.equal(fileLayoutCheckbox.checked, true);
    clickElement(fileLayoutCheckbox);
    assert.equal(fileLayoutCheckbox.checked, false);
    assert.equal(scsLayoutCheckbox.checked, false, 'TopBarFileMenu layout toggle must sync to ScsPreviewTab');
    clickElement(fileMenuBtn);

    // UI-m1: draw a node + bus and verify .cad-hud displays "Шины: 1".
    act(() => {
      rootDiv.dispatchEvent(
        new KeyboardEvent('keydown', { key: '2', code: 'Digit2', bubbles: true, cancelable: true }),
      );
    });
    act(() => {
      canvas.dispatchEvent(
        new PointerEvent('pointerdown', {
          pointerId: 12,
          pointerType: 'mouse',
          clientX: 200,
          clientY: 200,
          button: 0,
          buttons: 1,
          bubbles: true,
        }),
      );
      canvas.dispatchEvent(
        new PointerEvent('pointerup', {
          pointerId: 12,
          pointerType: 'mouse',
          clientX: 200,
          clientY: 200,
          button: 0,
          buttons: 0,
          bubbles: true,
        }),
      );
    });
    act(() => {
      rootDiv.dispatchEvent(
        new KeyboardEvent('keydown', { key: '4', code: 'Digit4', bubbles: true, cancelable: true }),
      );
    });
    act(() => {
      canvas.dispatchEvent(
        new PointerEvent('pointerdown', {
          pointerId: 13,
          pointerType: 'mouse',
          clientX: 200,
          clientY: 200,
          button: 0,
          buttons: 1,
          bubbles: true,
        }),
      );
      canvas.dispatchEvent(
        new PointerEvent('pointermove', {
          pointerId: 13,
          pointerType: 'mouse',
          clientX: 200,
          clientY: 280,
          button: 0,
          buttons: 1,
          bubbles: true,
        }),
      );
      canvas.dispatchEvent(
        new PointerEvent('pointerup', {
          pointerId: 13,
          pointerType: 'mouse',
          clientX: 200,
          clientY: 280,
          button: 0,
          buttons: 0,
          bubbles: true,
        }),
      );
    });
    assert.match(rootDiv.querySelector('.cad-hud')?.textContent ?? '', /Шины: 1/);

    // UI-M5 & UI-M13: unmount while toast timer is active must leave 0 leaked timers/rAF/observers/ObjectURLs!
    act(() => {
      appRoot!.unmount();
    });
    rootDiv.remove();
    env.assertNoLeaks();

    // Direct App render + bus helper import sanity check.
    const checkDoc = createDocument();
    const owner = addElement(
      checkDoc,
      buildNode(checkDoc, { scType: ScType.ConstNode.value, pos: { x: 0, y: 0 } }, '1'),
    );
    addElement(
      checkDoc,
      buildBus(
        checkDoc,
        {
          ownerId: owner.id,
          points: [
            { x: 0, y: 0 },
            { x: 0, y: 40 },
          ],
        },
        '2',
      ),
    );
    assert.equal(checkDoc.elements.size, 2);
    const directMount = env.mountReact(createElement(App));
    await flushAsync();
    directMount.unmount();
    env.assertNoLeaks();
  } finally {
    globalThis.fetch = savedFetch;
    env.dispose();
  }
});
