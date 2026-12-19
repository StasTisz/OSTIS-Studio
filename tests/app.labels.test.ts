import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createElement } from 'react';
import { createDocument } from '../src/core/document.ts';
import { CANONICAL_NODE_TYPES_010, CANONICAL_PAIR_TYPES_010, ScType } from '../src/core/types.ts';
import { EditorController } from '../src/input/controller.ts';
import { EDITOR_TOOLS, TOOL_HOTKEY } from '../src/input/types.ts';
import { LIGHT_THEME } from '../src/rendering/alphabet.ts';
import type * as IconsModule from '../src/app/icons.tsx';
import type * as LabelsModule from '../src/app/labels.ts';
import type * as ToolDockModule from '../src/app/ToolDock.tsx';
import { clickElement, createDomTestEnv, createViteLoader } from './helpers/domHarness.ts';

const loader = await createViteLoader();
after(async () => {
  await loader.close();
});

const labels = await loader.load<typeof LabelsModule>('/src/app/labels.ts');
const { ToolDock } = await loader.load<typeof ToolDockModule>('/src/app/ToolDock.tsx');
const icons = await loader.load<typeof IconsModule>('/src/app/icons.tsx');

test('labels.ts palette groups form exact bijections with canonical OSTIS 0.10 types and TOOL_META', () => {
  // Node palette bijection.
  const paletteNodes = labels.NODE_PALETTE_GROUPS.flatMap((g) => g.types);
  assert.equal(new Set(paletteNodes).size, paletteNodes.length, 'duplicate node types in NODE_PALETTE_GROUPS');
  assert.deepEqual(
    [...paletteNodes].sort((a, b) => a - b),
    [...CANONICAL_NODE_TYPES_010].sort((a, b) => a - b),
  );

  // Pair palette bijection.
  const palettePairs = labels.PAIR_PALETTE_GROUPS.flatMap((g) => g.types);
  assert.equal(new Set(palettePairs).size, palettePairs.length, 'duplicate pair types in PAIR_PALETTE_GROUPS');
  assert.deepEqual(
    [...palettePairs].sort((a, b) => a - b),
    [...CANONICAL_PAIR_TYPES_010].sort((a, b) => a - b),
  );

  // Tool metadata bijection with EDITOR_TOOLS & TOOL_HOTKEY.
  assert.deepEqual(
    labels.TOOL_META.map((m) => m.id),
    [...EDITOR_TOOLS],
  );
  for (const meta of labels.TOOL_META) {
    assert.equal(meta.hotkey, TOOL_HOTKEY[meta.id]);
    assert.ok(meta.label.length > 0 && meta.hint.length > 0);
  }

  // UI-M6: NodeLinkClass short label, Material labels, fallback 0, and legacyTemporalFuzzy.
  assert.equal(labels.getShortNodeLabel(ScType.NodeLinkClass.value), 'Кл. ссыл.');
  assert.equal(labels.getShortNodeLabel(ScType.ConstNodeLinkClass.value), 'Кл. ссыл.');
  assert.equal(labels.getShortNodeLabel(ScType.VarNodeLinkClass.value), 'Кл. ссыл._');
  assert.match(labels.getNodeTypeLabel(ScType.ConstNodeMaterial.value), /Материальный/);
  assert.match(labels.getNodeTypeLabel(ScType.VarNodeMaterial.value), /Переменный материальный/);
  assert.equal(labels.getShortNodeLabel(0), 'Узел');
  assert.match(labels.getNodeTypeLabel(0), /^sc-узел \(/);
  assert.match(labels.getPairTypeLabel(ScType.ConstFuzArc.value, true), /Константная временная нечёткая.*legacy GWF/);
  assert.match(labels.getPairTypeLabel(ScType.VarFuzArc.value, true), /Переменная временная нечёткая.*legacy GWF/);
  assert.ok(labels.getShortPairLabel(ScType.ConstPermPosArc.value).length > 0);
  assert.match(labels.getPairTypeLabel(0), /Коннектор 0\.10/);
});

test('ToolDock switches tools/types with aria-pressed and icons.tsx renders valid SVG primitives', () => {
  const env = createDomTestEnv();
  try {
    const controller = new EditorController(createDocument());
    const mounted = env.mountReact(createElement(ToolDock, { controller, theme: LIGHT_THEME }));

    const toolButtons = [...mounted.container.querySelectorAll<HTMLButtonElement>('.cad-tool-btn')];
    assert.equal(toolButtons.length, EDITOR_TOOLS.length);
    assert.equal(toolButtons[0]!.getAttribute('aria-pressed'), 'true');
    assert.equal(mounted.container.querySelector('.type-palette'), null);

    // Switch to 'node' tool → shows node palette.
    const nodeToolBtn = mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Узел"]')!;
    clickElement(nodeToolBtn);
    mounted.rerender(createElement(ToolDock, { controller, theme: LIGHT_THEME }));
    assert.equal(controller.getTool(), 'node');
    assert.equal(nodeToolBtn.getAttribute('aria-pressed'), 'true');
    const nodePaletteBtns = [...mounted.container.querySelectorAll<HTMLButtonElement>('.type-palette .glyph-btn')];
    assert.equal(nodePaletteBtns.length, CANONICAL_NODE_TYPES_010.length);

    // Click ConstNodeClass button → updates controller active node type.
    const classBtn = nodePaletteBtns.find((b) => b.title === labels.getNodeTypeLabel(ScType.ConstNodeClass.value))!;
    clickElement(classBtn);
    mounted.rerender(createElement(ToolDock, { controller, theme: LIGHT_THEME }));
    assert.equal(controller.getActiveNodeType(), ScType.ConstNodeClass.value);
    assert.equal(classBtn.getAttribute('aria-pressed'), 'true');

    // Switch to 'pair' tool → shows pair palette.
    const pairToolBtn = mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Коннектор"]')!;
    clickElement(pairToolBtn);
    mounted.rerender(createElement(ToolDock, { controller, theme: LIGHT_THEME }));
    assert.equal(controller.getTool(), 'pair');
    const pairPaletteBtns = [...mounted.container.querySelectorAll<HTMLButtonElement>('.type-palette .glyph-btn')];
    assert.equal(pairPaletteBtns.length, CANONICAL_PAIR_TYPES_010.length);
    const commonArcBtn = pairPaletteBtns.find((b) => b.title === labels.getPairTypeLabel(ScType.ConstCommonArc.value))!;
    clickElement(commonArcBtn);
    mounted.rerender(createElement(ToolDock, { controller, theme: LIGHT_THEME }));
    assert.equal(controller.getActivePairType(), ScType.ConstCommonArc.value);
    assert.equal(commonArcBtn.getAttribute('aria-pressed'), 'true');

    mounted.unmount();

    // Render all icon components from icons.tsx and confirm every one outputs an <svg> with viewBox.
    const iconElements = [
      createElement(icons.UndoIcon, { key: 'undo' }),
      createElement(icons.RedoIcon, { key: 'redo' }),
      createElement(icons.ChevronIcon, { key: 'chev' }),
      createElement(icons.PropertiesIcon, { key: 'props' }),
      createElement(icons.CodeIcon, { key: 'code' }),
      createElement(icons.BookIcon, { key: 'book' }),
      createElement(icons.SettingsIcon, { key: 'settings' }),
      createElement(icons.FullscreenEnterIcon, { key: 'fs-in' }),
      createElement(icons.FullscreenExitIcon, { key: 'fs-out' }),
      ...EDITOR_TOOLS.map((tool) => createElement(icons.ToolIcon, { key: `tool-${tool}`, tool })),
    ];
    const iconRoot = env.mountReact(createElement('div', null, ...iconElements));
    const svgs = [...iconRoot.container.querySelectorAll('svg')];
    assert.equal(svgs.length, iconElements.length);
    for (const svg of svgs) {
      assert.ok(svg.getAttribute('viewBox') !== null, 'every icon SVG must define viewBox');
      assert.ok(svg.children.length > 0, 'every icon SVG must render at least one primitive');
    }
    iconRoot.unmount();
    env.assertNoLeaks();
  } finally {
    env.dispose();
  }
});
