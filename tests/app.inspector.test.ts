import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, test } from 'node:test';
import { act, createElement, useState } from 'react';
import { addElement, buildBus, buildContour, buildNode, buildPair, createDocument } from '../src/core/document.ts';
import { hasLegacyTypeHint, type ScgPair } from '../src/core/model.ts';
import { ScType } from '../src/core/types.ts';
import { EditorController } from '../src/input/controller.ts';
import { LIGHT_THEME } from '../src/rendering/alphabet.ts';
import { readGwf } from '../src/serialization/gwf/read.ts';
import type * as InspectorIdtfMod from '../src/app/InspectorIdtfSection.tsx';
import type * as InspectorPanelMod from '../src/app/InspectorPanel.tsx';
import type * as QuickIdtfMod from '../src/app/QuickIdtf.tsx';
import type * as ScsPreviewMod from '../src/app/ScsPreviewTab.tsx';
import type * as SpecTabMod from '../src/app/SpecTab.tsx';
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

const { InspectorPanel } = await loader.load<typeof InspectorPanelMod>('/src/app/InspectorPanel.tsx');
const { validateSystemIdtfForElement } = await loader.load<typeof InspectorIdtfMod>(
  '/src/app/InspectorIdtfSection.tsx',
);
const { QuickIdtf } = await loader.load<typeof QuickIdtfMod>('/src/app/QuickIdtf.tsx');
const { ScsPreviewTab } = await loader.load<typeof ScsPreviewMod>('/src/app/ScsPreviewTab.tsx');
const { SpecTab } = await loader.load<typeof SpecTabMod>('/src/app/SpecTab.tsx');

function mountInspector(
  env: ReturnType<typeof createDomTestEnv>,
  controller: EditorController,
  toasts: string[],
  opts: {
    tab?: 'inspector' | 'scs' | 'spec';
    width?: number;
    onResize?: (w: number) => void;
    saveScsWithLayout?: boolean;
    onToggleSaveScsWithLayout?: () => void;
    onLoadScsExample?: (text: string, name: string) => void;
  } = {},
) {
  function Wrapper() {
    const [, setTick] = useState(0);
    // Subscribe manually via rerender or button clicks in tests; keep reactive via state setter.
    const props = {
      controller,
      theme: LIGHT_THEME,
      activeTab: opts.tab ?? 'inspector',
      ...(opts.width !== undefined ? { width: opts.width } : {}),
      ...(opts.onResize !== undefined ? { onResize: opts.onResize } : {}),
      onChangeTab: () => setTick((t) => t + 1),
      onClose: () => {},
      onDownloadScs: () => {},
      ...(opts.onLoadScsExample !== undefined ? { onLoadScsExample: opts.onLoadScsExample } : {}),
      ...(opts.saveScsWithLayout !== undefined ? { saveScsWithLayout: opts.saveScsWithLayout } : {}),
      ...(opts.onToggleSaveScsWithLayout !== undefined
        ? { onToggleSaveScsWithLayout: opts.onToggleSaveScsWithLayout }
        : {}),
      onToast: (m: string) => toasts.push(m),
    };
    return createElement(InspectorPanel, props);
  }
  const mounted = env.mountReact(createElement(Wrapper));
  const rerender = () => mounted.rerender(createElement(Wrapper));
  return { mounted, rerender };
}

test('UI-C5, UI-M2, UI-M12: MediaContentEditor validates kinds/MIME/sizes/async races, uses Blob download, and isolates Node A->B->A undo sessions', async () => {
  const env = createDomTestEnv();
  try {
    const doc = createDocument();
    const n1 = addElement(doc, buildNode(doc, { scType: ScType.ConstNode.value, pos: { x: 0, y: 0 } }, '1'));
    const n2 = addElement(doc, buildNode(doc, { scType: ScType.ConstNode.value, pos: { x: 100, y: 0 } }, '2'));
    const controller = new EditorController(doc);
    controller.select([n1.id]);
    const toasts: string[] = [];

    const { mounted, rerender } = mountInspector(env, controller, toasts);

    const getKindSelect = () =>
      [...mounted.container.querySelectorAll<HTMLSelectElement>('select')].find((s) =>
        [...s.options].some((o) => o.value === 'data'),
      )!;

    // 1. Cycle through all 6 ScgContentKind values & verify text/uri-list reset + scalar validation.
    changeControlValue(getKindSelect(), 'url');
    rerender();
    assert.equal(n1.content.mimeType, 'text/uri-list');
    const urlArea = mounted.container.querySelector<HTMLTextAreaElement>('textarea')!;
    changeControlValue(urlArea, 'not a valid url');
    rerender();
    assert.match(mounted.container.querySelector('.field-error')?.textContent ?? '', /корректный URL/);
    // SCs URL literals require scheme:// and forbid trailing backslash.
    changeControlValue(urlArea, 'mailto:test@ostis.net');
    rerender();
    assert.match(mounted.container.querySelector('.field-error')?.textContent ?? '', /корректный URL/);
    changeControlValue(urlArea, 'https://ostis.net\\');
    rerender();
    assert.match(mounted.container.querySelector('.field-error')?.textContent ?? '', /корректный URL/);
    changeControlValue(urlArea, 'https://ostis.net');
    rerender();
    assert.equal(mounted.container.querySelector('.field-error'), null);

    // Switching url -> string must NOT keep text/uri-list!
    changeControlValue(getKindSelect(), 'string');
    rerender();
    assert.equal(n1.content.mimeType, 'content/term');

    // int validation.
    changeControlValue(getKindSelect(), 'int');
    rerender();
    changeControlValue(mounted.container.querySelector<HTMLTextAreaElement>('textarea')!, '3.14');
    rerender();
    assert.match(mounted.container.querySelector('.field-error')?.textContent ?? '', /целое число/);
    changeControlValue(mounted.container.querySelector<HTMLTextAreaElement>('textarea')!, '-42');
    rerender();
    assert.equal(mounted.container.querySelector('.field-error'), null);

    // real validation.
    changeControlValue(getKindSelect(), 'real');
    rerender();
    changeControlValue(mounted.container.querySelector<HTMLTextAreaElement>('textarea')!, 'abc');
    rerender();
    assert.match(mounted.container.querySelector('.field-error')?.textContent ?? '', /вещественное число/);
    changeControlValue(mounted.container.querySelector<HTMLTextAreaElement>('textarea')!, '3.14e-2');
    rerender();
    assert.equal(mounted.container.querySelector('.field-error'), null);

    // 2. Node A -> B -> A must NOT collide contentSession mergeKey!
    changeControlValue(getKindSelect(), 'string');
    rerender();
    changeControlValue(mounted.container.querySelector<HTMLTextAreaElement>('textarea')!, 'first');
    rerender();
    controller.select([n2.id]);
    rerender();
    controller.select([n1.id]);
    rerender();
    changeControlValue(mounted.container.querySelector<HTMLTextAreaElement>('textarea')!, 'second');
    rerender();
    assert.equal(n1.content.data, 'second');
    controller.undo();
    assert.equal(n1.content.data, 'first', 'Node A -> B -> A must allocate a fresh monotonic content mergeKey');

    // 3. Switch to data mode: test 0-byte, >8MB, rejected arrayBuffer, valid GIF upload + Blob download, and data->empty clears fileName.
    changeControlValue(getKindSelect(), 'data');
    rerender();
    const getFileInput = () => mounted.container.querySelector<HTMLInputElement>('input[type="file"]')!;

    const dispatchFile = async (fakeFile: unknown) => {
      const input = getFileInput();
      Object.defineProperty(input, 'files', { configurable: true, value: [fakeFile] });
      act(() => {
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await flushAsync();
      rerender();
    };

    // Empty 0 B file rejected (UI-M12).
    toasts.length = 0;
    await dispatchFile({
      name: 'empty.bin',
      size: 0,
      type: '',
      async arrayBuffer() {
        return new ArrayBuffer(0);
      },
    });
    assert.ok(toasts.some((t) => t.includes('0 Б')));
    assert.equal(n1.content.data, '');

    // > 8 MB file rejected.
    toasts.length = 0;
    await dispatchFile({
      name: 'huge.bin',
      size: 8 * 1024 * 1024 + 1,
      type: 'application/octet-stream',
      async arrayBuffer() {
        return new ArrayBuffer(1);
      },
    });
    assert.ok(toasts.some((t) => t.includes('больше 8 МБ')));

    // arrayBuffer() rejection caught cleanly without unhandled rejection.
    toasts.length = 0;
    await dispatchFile({
      name: 'broken.png',
      size: 4,
      type: 'image/png',
      async arrayBuffer() {
        throw new Error('Disk I/O read failure');
      },
    });
    assert.ok(toasts.some((t) => t.includes('Disk I/O read failure')));

    // Valid GIF upload -> image/gif + Blob download with .gif extension when fileName empty.
    const gifBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
    await dispatchFile({
      name: 'anim.gif',
      size: gifBytes.byteLength,
      type: '',
      async arrayBuffer() {
        return gifBytes.buffer.slice(0);
      },
    });
    assert.equal(n1.content.mimeType, 'image/gif');
    assert.equal(n1.content.fileName, 'anim.gif');
    n1.content.fileName = '';
    rerender();
    const downloadBtn = [...mounted.container.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent === 'Скачать',
    )!;
    env.downloads.length = 0;
    clickElement(downloadBtn);
    assert.equal(env.downloads.length, 1);
    assert.equal(env.downloads[0]!.isConnected, true);
    assert.ok(env.downloads[0]!.href.startsWith('blob:'), 'must download via Blob ObjectURL instead of data: URL');
    assert.equal(env.downloads[0]!.download, 'sc_link_content.gif');

    // Malformed base64 download catches atob error cleanly with toast and 0 leaked ObjectURLs.
    const activeUrlsBeforeBad = env.activeObjectUrls.size;
    toasts.length = 0;
    n1.content.data = 'привет!!!';
    rerender();
    clickElement(downloadBtn);
    assert.ok(toasts.some((t) => t.includes('некорректный base64')));
    assert.equal(env.activeObjectUrls.size, activeUrlsBeforeBad);

    // Out-of-order upload on the same node: slow.png superseded by fast.gif must NOT overwrite fast.gif!
    let resolveSlow!: (buf: ArrayBuffer) => void;
    const slowBuf = new Promise<ArrayBuffer>((res) => {
      resolveSlow = res;
    });
    const fileInputRace = getFileInput();
    Object.defineProperty(fileInputRace, 'files', {
      configurable: true,
      value: [{ name: 'slow.png', size: 3, type: 'image/png', arrayBuffer: () => slowBuf }],
    });
    act(() => {
      fileInputRace.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await dispatchFile({
      name: 'fast.gif',
      size: gifBytes.byteLength,
      type: 'image/gif',
      async arrayBuffer() {
        return gifBytes.buffer.slice(0);
      },
    });
    assert.equal(n1.content.fileName, 'fast.gif');
    resolveSlow(new Uint8Array([9, 9, 9]).buffer);
    await flushAsync();
    assert.equal(n1.content.fileName, 'fast.gif', 'superseded slow upload must not overwrite newer upload');

    // Switching data -> empty clears fileName (UI-M2).
    n1.content.fileName = 'anim.gif';
    changeControlValue(getKindSelect(), 'empty');
    rerender();
    assert.equal(n1.content.fileName, '');

    // Async race: document swapped while file.arrayBuffer() is pending must NOT corrupt node #1 in new doc!
    changeControlValue(getKindSelect(), 'data');
    rerender();
    let resolveBuf!: (buf: ArrayBuffer) => void;
    const pendingBuf = new Promise<ArrayBuffer>((res) => {
      resolveBuf = res;
    });
    const input = getFileInput();
    Object.defineProperty(input, 'files', {
      configurable: true,
      value: [{ name: 'late.png', size: 3, type: 'image/png', arrayBuffer: () => pendingBuf }],
    });
    act(() => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const doc2 = createDocument();
    const n1Doc2 = addElement(doc2, buildNode(doc2, { scType: ScType.ConstNode.value, pos: { x: 0, y: 0 } }, '1'));
    controller.loadDocument(doc2, false);
    resolveBuf(new Uint8Array([1, 2, 3]).buffer);
    await flushAsync();
    assert.equal(n1Doc2.content.kind, 'empty', 'stale file upload must not corrupt node #1 of replacement document');

    mounted.unmount();
    env.assertNoLeaks();
  } finally {
    env.dispose();
  }
});

test('UI-C6, UI-M3, UI-M11: pair constancy, ScgBus hides IDs, extraLangs pinned, invalid lang safe, and QuickIdtf Option A + 1080p top + reserved keynodes', () => {
  const env = createDomTestEnv({ innerWidth: 1920, innerHeight: 1080 });
  try {
    const doc = createDocument();
    const n1 = addElement(
      doc,
      buildNode(
        doc,
        {
          scType: ScType.ConstNode.value,
          pos: { x: 0, y: 0 },
          systemIdtf: 'concept_old',
          mainIdtfs: {
            lang_ru: 'Угроза',
            lang_en: 'Threat',
            lang_de: 'Gefahr',
            toString: 'ProtoKey',
            'lang-bad': 'Corrupt',
          },
        },
        '1',
      ),
    );
    const n2 = addElement(doc, buildNode(doc, { scType: ScType.ConstNode.value, pos: { x: 100, y: 0 } }, '2'));
    const varPair = addElement(
      doc,
      buildPair(
        doc,
        { scType: ScType.VarPermPosArc.value, beginId: n1.id, endId: n2.id, systemIdtf: 'const_name' },
        '3',
      ),
    );
    const constPair = addElement(
      doc,
      buildPair(
        doc,
        { scType: ScType.ConstPermPosArc.value, beginId: n1.id, endId: n2.id, systemIdtf: '_var_name' },
        '4',
      ),
    );
    const bus = addElement(
      doc,
      buildBus(
        doc,
        {
          ownerId: n1.id,
          points: [
            { x: 0, y: 0 },
            { x: 0, y: 80 },
          ],
        },
        '5',
      ),
    );

    // UI-M3: pair constancy validation.
    assert.match(validateSystemIdtfForElement(varPair) ?? '', /переменного коннектора.*«_»/);
    assert.match(validateSystemIdtfForElement(constPair) ?? '', /константного коннектора.*не должен/);

    const controller = new EditorController(doc);
    const toasts: string[] = [];

    // UI-M3: ScgBus hides system_idtf / main_idtf inputs, shows owner button + explanation.
    controller.select([bus.id]);
    const { mounted, rerender } = mountInspector(env, controller, toasts);
    assert.equal(mounted.container.querySelector('input[placeholder*="concept_threat"]'), null);
    assert.match(mounted.container.textContent ?? '', /не имеет собственных/);
    const ownerBtn = [...mounted.container.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent === 'К владельцу',
    )!;
    clickElement(ownerBtn);
    rerender();
    assert.equal(controller.getSelectedIds().has(n1.id), true);

    // UI-C6: clearing lang_de keeps its <input> mounted; corrupted 'lang-bad' is readOnly with error and doesn't crash!
    const extraInputs = [...mounted.container.querySelectorAll<HTMLInputElement>('label.field input[type="text"]')];
    const deInput = extraInputs.find((i) => i.value === 'Gefahr')!;
    const protoInput = extraInputs.find((i) => i.value === 'ProtoKey')!;
    const badInput = extraInputs.find((i) => i.value === 'Corrupt')!;
    assert.equal(badInput.readOnly, true);
    assert.match(mounted.container.textContent ?? '', /Некорректный идентификатор языка «lang-bad»/);
    changeControlValue(deInput, '');
    rerender();
    assert.equal(deInput.isConnected, true, 'clearing extraLang value must not unmount <input> mid-typing');
    assert.equal(n1.mainIdtfs['lang_de'], undefined);
    // Clearing pinned 'toString' extraLang must render '' and NEVER Object.prototype.toString!
    changeControlValue(protoInput, '');
    rerender();
    assert.equal(protoInput.isConnected, true);
    assert.equal(protoInput.value, '', 'clearing pinned toString lang must not fall back to Object.prototype.toString');
    mounted.unmount();

    // QuickIdtf: 1080p top, reserved keynodes, whitespace trim, Option A (preserve mainIdtfs), invalid lang safety.
    let quickValue = 'concept_new';
    let closed = false;
    const renderQuick = (val: string, y = 900) =>
      createElement(QuickIdtf, {
        controller,
        state: { elementId: n1.id, x: 500, y, value: val },
        onValueChange: (v) => {
          quickValue = v;
        },
        onClose: () => {
          closed = true;
        },
      });

    const qMounted = env.mountReact(renderQuick('concept_new', 900));
    const form = qMounted.container.querySelector<HTMLFormElement>('form.quick-idtf-wrap')!;
    assert.equal(form.style.top, '918px', 'top on 1080p at y=900 must not clamp to 457.6px');

    // Option A hint & commit: updates ONLY systemIdtf, preserves both lang_ru and lang_en!
    assert.match(
      qMounted.container.querySelector('.quick-idtf-hint')?.textContent ?? '',
      /на холсте отображается nrel_main_idtf/,
    );
    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    assert.equal(closed, true);
    assert.equal(n1.systemIdtf, 'concept_new');
    assert.equal(n1.mainIdtfs['lang_ru'], 'Угроза');
    assert.equal(n1.mainIdtfs['lang_en'], 'Threat');

    // Reserved keynode warning & blocked commit.
    closed = false;
    qMounted.rerender(renderQuick('sc_node_class', 200));
    assert.ok(qMounted.container.querySelector('.quick-idtf-hint.warn') !== null);
    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    assert.equal(closed, false, 'reserved keynode must not silently commit and close');
    assert.equal(n1.systemIdtf, 'concept_new');

    // Pressing Escape while focus is on submit button inside QuickIdtf closes it and stops propagation.
    const submitBtn = qMounted.container.querySelector<HTMLButtonElement>('button.quick-ok')!;
    let bubbleEscape = false;
    const onWinEsc = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') bubbleEscape = true;
    };
    window.addEventListener('keydown', onWinEsc);
    try {
      act(() => {
        submitBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      assert.equal(closed, true, 'Escape on QuickIdtf submit button must close popover');
      assert.equal(bubbleEscape, false, 'Escape inside QuickIdtf must not bubble to window');
    } finally {
      window.removeEventListener('keydown', onWinEsc);
    }

    // Whitespace-only input trims to '' (clears displayed lang_ru, does NOT write { lang_en: '   ' }).
    qMounted.rerender(renderQuick('   ', 200));
    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    assert.equal(n1.mainIdtfs['lang_ru'], undefined);
    assert.equal(n1.mainIdtfs['lang_en'], 'Threat');
    assert.equal(quickValue, 'concept_new');

    // Invalid active lang tag ('lang-bad' only) must not crash SetMainIdtfCommand!
    delete n1.mainIdtfs['lang_en'];
    qMounted.rerender(renderQuick('', 200));
    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    assert.equal(n1.mainIdtfs['lang-bad'], 'Corrupt');

    qMounted.unmount();
    env.assertNoLeaks();
  } finally {
    env.dispose();
  }
});

test('UI-M6, UI-M8, UI-M9, UI-M13: legacy pair banner, dangling alias, empty ConstNodeLink, panel resizer, ScsPreviewTab warnings/sync, SpecTab TOC & leak-free timers', async () => {
  const env = createDomTestEnv({ innerWidth: 300, innerHeight: 700 });
  try {
    // 1. Real test2.gwf legacy pair banner & "Закрепить тип 0.10" undoable action.
    const test2Bytes = new Uint8Array(readFileSync(resolve('standards/gwf-samples/test2.gwf')));
    const gwfDoc = readGwf(test2Bytes).document;
    const legacyPair = [...gwfDoc.elements.values()].find(
      (el): el is ScgPair => el.kind === 'pair' && hasLegacyTypeHint(el),
    );
    assert.ok(legacyPair !== undefined, 'expected legacy pair in test2.gwf');
    const gwfCtrl = new EditorController(gwfDoc);
    gwfCtrl.select([legacyPair.id]);
    const toasts: string[] = [];
    const { mounted: mLegacy, rerender: rLegacy } = mountInspector(env, gwfCtrl, toasts);
    assert.match(mLegacy.container.textContent ?? '', /Устаревший тип GWF/);
    const pinBtn = [...mLegacy.container.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent === 'Закрепить тип 0.10',
    )!;
    clickElement(pinBtn);
    rLegacy();
    assert.equal(hasLegacyTypeHint(legacyPair), false);
    gwfCtrl.undo();
    assert.equal(hasLegacyTypeHint(legacyPair), true);
    mLegacy.unmount();

    // 2. Dangling visualAliasOfId + empty ConstNodeLink badge & options + resizer NaN/narrow/lostpointercapture.
    const doc = createDocument();
    const linkNode = addElement(
      doc,
      buildNode(doc, { scType: ScType.ConstNodeLink.value, pos: { x: 0, y: 0 }, visualAliasOfId: '9999' }, '1'),
    );
    const controller = new EditorController(doc);
    controller.select([linkNode.id]);
    const resizedWidths: number[] = [];
    const { mounted } = mountInspector(env, controller, toasts, {
      width: Number.NaN,
      onResize: (w) => resizedWidths.push(w),
    });
    const aside = mounted.container.querySelector<HTMLElement>('aside.side-panel')!;
    assert.equal(aside.style.width, '', 'NaN width must not produce NaNpx style');
    assert.equal(mounted.container.querySelector('.badge')?.textContent, 'ССЫЛКА');
    assert.match(mounted.container.textContent ?? '', /оригинал отсутствует/);
    assert.equal(
      [...mounted.container.querySelectorAll('button')].some((b) => b.textContent === 'К оригиналу'),
      false,
    );
    const typeSelect = mounted.container.querySelector<HTMLSelectElement>('select')!;
    const optionValues = [...typeSelect.options].map((o) => Number(o.value));
    assert.ok(optionValues.includes(ScType.NodeLink.value));
    assert.ok(optionValues.includes(ScType.NodeLinkClass.value));

    // Resizer pointerdown -> pointermove -> lostpointercapture clamps <= innerWidth (300) and clears active state.
    const resizer = mounted.container.querySelector<HTMLDivElement>('.panel-resizer')!;
    act(() => {
      resizer.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 7, clientX: 10, bubbles: true }));
    });
    assert.ok(resizer.classList.contains('active'));
    assert.ok(resizedWidths.length === 1 && resizedWidths[0]! <= 300);
    act(() => {
      resizer.dispatchEvent(new PointerEvent('lostpointercapture', { pointerId: 7, bubbles: true }));
    });
    assert.equal(resizer.classList.contains('active'), false);
    mounted.unmount();

    // 3. ScsPreviewTab: > 12 warnings renders "… и ещё N", synced includeLayout toggle, unmount cleans copy timer.
    const warnDoc = createDocument();
    for (let i = 0; i < 16; i++) {
      addElement(
        warnDoc,
        buildNode(
          warnDoc,
          { scType: ScType.ConstNode.value, pos: { x: i * 40, y: 0 }, systemIdtf: `bad id ${i}` },
          String(10 + i),
        ),
      );
    }
    let layoutFlag = true;
    const scsMounted = env.mountReact(
      createElement(ScsPreviewTab, {
        doc: warnDoc,
        revision: 1,
        includeLayout: layoutFlag,
        onToggleIncludeLayout: () => {
          layoutFlag = !layoutFlag;
        },
        onDownloadScs: () => {},
        onToast: (m) => toasts.push(m),
      }),
    );
    const warnItems = [...scsMounted.container.querySelectorAll('.warnings-box li')];
    assert.equal(warnItems.length, 13, '12 warnings + 1 overflow indicator');
    assert.match(warnItems[12]!.textContent ?? '', /… и ещё 4/);
    assert.match(scsMounted.container.querySelector('.scs-code')?.textContent ?? '', /@ostis-studio-layout:v1/);
    const layoutCheckbox = scsMounted.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    clickElement(layoutCheckbox);
    assert.equal(layoutFlag, false, 'toggling includeLayout checkbox must invoke synced onToggleIncludeLayout');
    scsMounted.rerender(
      createElement(ScsPreviewTab, {
        doc: warnDoc,
        revision: 1,
        includeLayout: layoutFlag,
        onToggleIncludeLayout: () => {
          layoutFlag = !layoutFlag;
        },
        onDownloadScs: () => {},
        onToast: (m) => toasts.push(m),
      }),
    );
    assert.doesNotMatch(scsMounted.container.querySelector('.scs-code')?.textContent ?? '', /@ostis-studio-layout:v1/);
    const copyScsBtn = [...scsMounted.container.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent === 'Копировать',
    )!;
    // Negative clipboard rejection shows error toast and creates 0 timers.
    env.setClipboardRejects(true);
    toasts.length = 0;
    clickElement(copyScsBtn);
    await flushAsync();
    assert.ok(toasts.some((t) => t.includes('Не удалось скопировать')));
    assert.equal(env.activeTimers.size, 0);
    env.setClipboardRejects(false);
    clickElement(copyScsBtn);
    await flushAsync();
    assert.equal(env.copiedTexts.length, 1);
    assert.equal(env.activeTimers.size, 1);
    scsMounted.unmount();
    env.assertNoLeaks();

    // 4. SpecTab: TOC scroll (via dataset lookup), "На холст" callback, and unmount cleans copy timer.
    const loadedExamples: { text: string; name: string }[] = [];
    const specMounted = env.mountReact(
      createElement(SpecTab, {
        theme: LIGHT_THEME,
        onLoadScsExample: (text, name) => loadedExamples.push({ text, name }),
        onToast: (m) => toasts.push(m),
      }),
    );
    const tocButtons = [...specMounted.container.querySelectorAll<HTMLButtonElement>('.spec-toc-btn')];
    assert.ok(tocButtons.length > 0);
    let scrolled = false;
    const firstHeading = specMounted.container.querySelector<HTMLElement>('[data-spec-heading]')!;
    firstHeading.scrollIntoView = () => {
      scrolled = true;
    };
    const matchingToc = tocButtons.find((btn) => btn.textContent !== '');
    assert.ok(matchingToc !== undefined);
    // Attach scroll spy to all headings and click first TOC button.
    for (const h of specMounted.container.querySelectorAll<HTMLElement>('[data-spec-heading]')) {
      h.scrollIntoView = () => {
        scrolled = true;
      };
    }
    clickElement(matchingToc);
    assert.equal(scrolled, true);

    const loadOnCanvasBtns = [...specMounted.container.querySelectorAll<HTMLButtonElement>('.spec-mini-btn.accent')];
    assert.ok(loadOnCanvasBtns.length >= 1);
    clickElement(loadOnCanvasBtns[0]!);
    assert.equal(loadedExamples.length, 1);
    assert.ok(loadedExamples[0]!.text.length > 0);

    const specCopyBtn = specMounted.container.querySelector<HTMLButtonElement>('.spec-mini-btn')!;
    clickElement(specCopyBtn);
    await flushAsync();
    specMounted.unmount();
    env.assertNoLeaks();

    // Also verify contour inspector summary renders cleanly.
    const cDoc = createDocument();
    const contour = addElement(
      cDoc,
      buildContour(
        cDoc,
        {
          points: [
            { x: 0, y: 0 },
            { x: 100, y: 0 },
            { x: 100, y: 100 },
          ],
        },
        '1',
      ),
    );
    const cCtrl = new EditorController(cDoc);
    cCtrl.select([contour.id]);
    const { mounted: cMounted } = mountInspector(env, cCtrl, toasts);
    assert.match(cMounted.container.textContent ?? '', /sc_node_structure/);
    cMounted.unmount();
    env.assertNoLeaks();
  } finally {
    env.dispose();
  }
});
