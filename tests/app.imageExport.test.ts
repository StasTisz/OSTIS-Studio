import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { addElement, buildNode, createDocument } from '../src/core/document.ts';
import { ScType } from '../src/core/types.ts';
import { LIGHT_THEME } from '../src/rendering/alphabet.ts';
import { buildSceneGeometry } from '../src/rendering/geometry.ts';
import { buildContentDataUrl, isRenderableImageNode } from '../src/rendering/linkBox.ts';
import { parseXml } from '../src/serialization/xml/xml.ts';
import type * as ImageExportModule from '../src/app/imageExport.ts';
import { createDomTestEnv, createViteLoader } from './helpers/domHarness.ts';

const loader = await createViteLoader();
after(async () => {
  await loader.close();
});

const imageExportMod = await loader.load<typeof ImageExportModule>('/src/app/imageExport.ts');

function makeTwoNodeDoc(span: number) {
  const doc = createDocument();
  addElement(doc, buildNode(doc, { scType: ScType.ConstNode.value, pos: { x: 0, y: 0 }, systemIdtf: 'node_a' }, '1'));
  addElement(
    doc,
    buildNode(doc, { scType: ScType.ConstNode.value, pos: { x: span, y: span }, systemIdtf: 'node_b' }, '2'),
  );
  return doc;
}

test('UI-C1: exportSceneToPngBlob enforces 12288px / 80MP GPU caps, sanitizes preferredScale, and releases canvases on error', async () => {
  const env = createDomTestEnv();
  try {
    // Huge 25000×25000 scene must clamp below 12288px and 80MP (scale < 1).
    const hugeDoc = makeTwoNodeDoc(25_000);
    const hugeGeom = buildSceneGeometry(hugeDoc);
    const hugeRes = await imageExportMod.exportSceneToPngBlob(hugeDoc, hugeGeom, {
      theme: LIGHT_THEME,
      preferredScale: 4,
    });
    assert.ok(hugeRes.width <= 12288, `width ${hugeRes.width} exceeded 12288`);
    assert.ok(hugeRes.height <= 12288, `height ${hugeRes.height} exceeded 12288`);
    assert.ok(hugeRes.width * hugeRes.height <= 80_000_000, `pixels ${hugeRes.width * hugeRes.height} exceeded 80MP`);
    assert.ok(hugeRes.scale > 0 && hugeRes.scale < 1, `expected scale < 1 on 25000px scene, got ${hugeRes.scale}`);
    assert.equal(hugeRes.blob.type, 'image/png');

    // Extreme 1e9×1e9 scene must ALSO stay strictly within 12288px AND 80MP (no 1e-4 floor bypass!).
    const extremeDoc = makeTwoNodeDoc(1e9);
    const extremeGeom = buildSceneGeometry(extremeDoc);
    const extremeRes = await imageExportMod.exportSceneToPngBlob(extremeDoc, extremeGeom, {
      theme: LIGHT_THEME,
      preferredScale: 4,
    });
    assert.ok(extremeRes.width <= 12288, `extreme width ${extremeRes.width} exceeded 12288`);
    assert.ok(extremeRes.height <= 12288, `extreme height ${extremeRes.height} exceeded 12288`);
    assert.ok(
      extremeRes.width * extremeRes.height <= 80_000_000,
      `extreme pixels ${extremeRes.width * extremeRes.height} exceeded 80MP`,
    );

    // Exporting > 64 visible embedded image cards must not evict early images before draw.
    const manyImgDoc = createDocument();
    for (let i = 0; i < 70; i++) {
      addElement(
        manyImgDoc,
        buildNode(
          manyImgDoc,
          {
            scType: ScType.ConstNodeLink.value,
            pos: { x: (i % 10) * 160, y: Math.floor(i / 10) * 120 },
            content: {
              kind: 'data',
              mimeType: 'image/png',
              fileName: `img_${i}.png`,
              visible: true,
              data: `AAAA${i}`,
            },
          },
          String(i + 1),
        ),
      );
    }
    const manyImgGeom = buildSceneGeometry(manyImgDoc);
    env.createdCanvases.length = 0;
    await imageExportMod.exportSceneToPngBlob(manyImgDoc, manyImgGeom, { theme: LIGHT_THEME, preferredScale: 1 });
    const exportCanvas = env.createdCanvases[env.createdCanvases.length - 1]!;
    assert.equal(
      env.canvasContexts.get(exportCanvas)?.drawImageCalls.length,
      70,
      'all 70 preloaded images must be drawn without LRU eviction during PNG export',
    );
    for (const c of env.createdCanvases) {
      assert.equal(c.width, 0, 'every export/measure canvas must release backing width');
      assert.equal(c.height, 0, 'every export/measure canvas must release backing height');
    }
    for (const ctx of env.canvasContexts.values()) {
      assert.equal(ctx.saveDepth, 0, 'Canvas 2D save/restore depth must stay balanced');
    }

    // Invalid preferredScale values (NaN, 0, -4, Infinity) fall back cleanly without NaN dimensions.
    const smallDoc = makeTwoNodeDoc(200);
    const smallGeom = buildSceneGeometry(smallDoc);
    for (const badScale of [Number.NaN, 0, -4, Number.POSITIVE_INFINITY]) {
      const res = await imageExportMod.exportSceneToPngBlob(smallDoc, smallGeom, {
        theme: LIGHT_THEME,
        preferredScale: badScale,
      });
      assert.ok(Number.isFinite(res.scale) && res.scale > 0 && res.scale <= 4, `bad scale ${String(badScale)}`);
      assert.ok(Number.isInteger(res.width) && res.width >= 1);
      assert.ok(Number.isInteger(res.height) && res.height >= 1);
    }

    // Negative: getContext('2d') === null throws exact message and still zeros canvas backing store.
    env.createdCanvases.length = 0;
    env.setGetContextReturnsNull(true);
    await assert.rejects(
      () => imageExportMod.exportSceneToPngBlob(smallDoc, smallGeom, { theme: LIGHT_THEME }),
      /2D контекст холста недоступен для экспорта PNG/,
    );
    assert.ok(env.createdCanvases.length >= 2);
    for (const c of env.createdCanvases) {
      assert.equal(c.width, 0);
      assert.equal(c.height, 0);
    }

    // Negative: toBlob(null) throws exact message and still zeros canvas backing store.
    env.setGetContextReturnsNull(false);
    env.setToBlobReturnsNull(true);
    env.createdCanvases.length = 0;
    await assert.rejects(
      () => imageExportMod.exportSceneToPngBlob(smallDoc, smallGeom, { theme: LIGHT_THEME }),
      /Не удалось сформировать PNG-файл/,
    );
    for (const c of env.createdCanvases) {
      assert.equal(c.width, 0);
      assert.equal(c.height, 0);
    }

    // SVG export produces well-formed XML 1.0 and releases its measureCanvas.
    env.setToBlobReturnsNull(false);
    env.createdCanvases.length = 0;
    const svgRes = imageExportMod.exportSceneToSvgText(smallDoc, smallGeom, { theme: LIGHT_THEME });
    const parsedSvg = parseXml(svgRes.svg);
    assert.equal(parsedSvg.root.name, 'svg');
    assert.ok(svgRes.width > 0 && svgRes.height > 0);
    for (const c of env.createdCanvases) {
      assert.equal(c.width, 0);
      assert.equal(c.height, 0);
    }

    env.assertNoLeaks();
  } finally {
    env.dispose();
  }
});

test('UI-C2: createCanvasImageCache enforces 64-entry LRU, settles broken preload, catches drawImage errors, and never mutates rawCtx', async () => {
  const env = createDomTestEnv({ imageMode: 'sync-broken' });
  try {
    const canvas = env.document.createElement('canvas');
    const rawCtx = canvas.getContext('2d')!;

    // 1. complete && naturalWidth === 0 must settle preload immediately (no eternal hang) and draw -> false.
    const brokenCache = imageExportMod.createCanvasImageCache();
    await brokenCache.preload(['data:image/png;base64,BROKEN']);
    assert.equal(brokenCache.draw(rawCtx, 'data:image/png;base64,BROKEN', 0, 0, 40, 40), false);
    brokenCache.dispose();

    // 2. wrapCanvas2DContext must NOT mutate rawCtx with drawDataImage.
    env.setImageBehavior('sync-ready');
    const readyCache = imageExportMod.createCanvasImageCache();
    const wrapped = imageExportMod.wrapCanvas2DContext(rawCtx, readyCache);
    assert.equal(Object.hasOwn(rawCtx, 'drawDataImage'), false, 'rawCtx must not be mutated');
    assert.equal(wrapped.drawDataImage?.('data:image/png;base64,AAAA', 0, 0, 64, 48), true);
    const mockCtx = env.canvasContexts.get(canvas)!;
    assert.equal(mockCtx.drawImageCalls.length, 1);

    // 3. InvalidStateError in drawImage is caught, returns false, and marks entry error.
    env.setDrawImageThrows(() => new Error('InvalidStateError: broken image'));
    assert.equal(readyCache.draw(rawCtx, 'data:image/png;base64,AAAA', 0, 0, 64, 48), false);
    env.setDrawImageThrows(undefined);
    assert.equal(readyCache.draw(rawCtx, 'data:image/png;base64,AAAA', 0, 0, 64, 48), false);
    readyCache.dispose();

    // 4. Boundary crossing: > 64 entries evicts oldest entries (detaches handlers).
    env.createdImages.length = 0;
    const lruCache = imageExportMod.createCanvasImageCache();
    for (let i = 0; i < 70; i++) {
      assert.equal(lruCache.draw(rawCtx, `data:image/png;base64,IMG_${i}`, 0, 0, 32, 32), true);
    }
    assert.equal(env.createdImages.length, 70);
    // First 6 images were evicted from the 64-entry LRU and detached.
    for (let i = 0; i < 6; i++) {
      assert.equal(env.createdImages[i]!.onload, null);
      assert.equal(env.createdImages[i]!.onerror, null);
    }
    // Re-requesting an evicted key creates a new Image (71st), whereas a hot key (69) hits cache.
    lruCache.draw(rawCtx, 'data:image/png;base64,IMG_69', 0, 0, 32, 32);
    assert.equal(env.createdImages.length, 70);
    lruCache.draw(rawCtx, 'data:image/png;base64,IMG_0', 0, 0, 32, 32);
    assert.equal(env.createdImages.length, 71);
    lruCache.dispose();

    // 5. Async preload resolves cleanly on LRU eviction and on dispose() without dangling listeners.
    env.setImageBehavior('async');
    env.createdImages.length = 0;
    const tinyCache = imageExportMod.createCanvasImageCache(undefined, 1);
    const evictedPreload = tinyCache.preload(['data:image/png;base64,EVICT_ME']);
    assert.equal(env.createdImages[0]!.listenerCount(), 2);
    // Loading a second URL evicts EVICT_ME and settles its pending preload immediately.
    tinyCache.draw(rawCtx, 'data:image/png;base64,REPLACEMENT', 0, 0, 20, 20);
    await evictedPreload;
    assert.equal(env.createdImages[0]!.listenerCount(), 0);
    tinyCache.dispose();

    env.createdImages.length = 0;
    let loadNotifications = 0;
    const asyncCache = imageExportMod.createCanvasImageCache(() => {
      loadNotifications += 1;
    });
    const preloadPromise = asyncCache.preload(['data:image/png;base64,PENDING']);
    assert.equal(env.createdImages.length, 1);
    assert.equal(env.createdImages[0]!.listenerCount(), 2);
    asyncCache.dispose();
    await preloadPromise;
    assert.equal(env.createdImages[0]!.listenerCount(), 0);
    assert.equal(env.createdImages[0]!.onload, null);
    assert.equal(asyncCache.draw(rawCtx, 'data:image/png;base64,PENDING', 0, 0, 20, 20), false);
    assert.equal(loadNotifications, 0);

    env.assertNoLeaks();
  } finally {
    env.dispose();
  }
});

test('UI-M2: buildContentDataUrl strips whitespace/newlines and validates MIME types safely', () => {
  const doc = createDocument();
  const node = buildNode(
    doc,
    {
      scType: ScType.ConstNodeLink.value,
      pos: { x: 0, y: 0 },
      content: { kind: 'data', mimeType: ' image/png ', fileName: 'a.png', visible: true, data: 'AA ==\nBB\t==' },
    },
    '1',
  );
  assert.equal(buildContentDataUrl(node), 'data:image/png;base64,AA==BB==');
  assert.equal(isRenderableImageNode(node), true);

  // Invalid / injected MIME falls back to application/octet-stream and is NOT a renderable image.
  node.content = { kind: 'data', mimeType: 'image/png;charset=evil', fileName: '', visible: true, data: 'AQID' };
  assert.equal(buildContentDataUrl(node), 'data:application/octet-stream;base64,AQID');
  assert.equal(isRenderableImageNode(node), false);

  node.content = { kind: 'data', mimeType: 'image/', fileName: '', visible: true, data: 'AQID' };
  assert.equal(buildContentDataUrl(node), 'data:application/octet-stream;base64,AQID');
  assert.equal(isRenderableImageNode(node), false);

  // Whitespace-only payload is not renderable and produces undefined URL.
  node.content = { kind: 'data', mimeType: 'image/png', fileName: '', visible: true, data: ' \n\t ' };
  assert.equal(buildContentDataUrl(node), undefined);
  assert.equal(isRenderableImageNode(node), false);
});
