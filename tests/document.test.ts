import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  NO_PARENT,
  addElement,
  buildBus,
  buildContour,
  buildNode,
  buildPair,
  busOfNode,
  byKind,
  childrenOf,
  createBus,
  createContour,
  createDocument,
  createNode,
  createPair,
  getElement,
  nextId,
  validateDocument,
} from '../src/core/document.ts';
import {
  buildDisplayLabelResolver,
  classifyLegacyIdtf,
  clearInferredScType,
  clearLegacyFormatHints,
  findRedundantDictionaryNodeIds,
  getDisplayIdtf,
  getEffectiveScType,
  getInferredScType,
  hasInferredScType,
  hasLegacyTypeHint,
  isSystemIdtfConst,
  restoreLegacyFormatHints,
  setInferredScType,
} from '../src/core/model.ts';
import { ScType } from '../src/core/types.ts';

const SQUARE = [
  { x: -10, y: -10 },
  { x: 110, y: -10 },
  { x: 110, y: 90 },
  { x: -10, y: 90 },
];

test('a new document starts empty without legacy GWF dialect metadata', () => {
  const document = createDocument();
  assert.equal(document.elements.size, 0);
  assert.equal(document.gwf, undefined);
  assert.equal(createDocument({ gwf: { version: '1.6', encoding: 'windows-1251' } }).gwf?.version, '1.6');
});

test('new objects get counted-up ids and default style', () => {
  const document = createDocument();
  const node = createNode(document, {
    scType: ScType.ConstNode.value,
    mainIdtfs: { lang_ru: 'узел' },
    pos: { x: 5, y: 7 },
  });
  const bus = createBus(document, {
    ownerId: node.id,
    points: [
      { x: 6, y: 7 },
      { x: 40, y: 7 },
    ],
  });
  const pair = createPair(document, { scType: ScType.ConstPermPosArc.value, beginId: bus.id, endId: node.id });
  const contour = createContour(document, { points: SQUARE, mainIdtfs: { lang_ru: 'контур' } });
  assert.deepEqual([node.id, bus.id, pair.id, contour.id], ['1', '2', '3', '4']);
  assert.equal(nextId(document), '5');
  assert.equal(getElement(document, '2'), bus);

  assert.deepEqual(node, {
    kind: 'node',
    id: '1',
    systemIdtf: '',
    mainIdtfs: { lang_ru: 'узел' },
    parentId: NO_PARENT,
    shapeColor: 0,
    text: { font: 'Arial', fontSize: 12 },
    scType: ScType.ConstNode.value,
    pos: { x: 5, y: 7 },
    content: { kind: 'empty', mimeType: '', fileName: '', visible: true, data: '' },
  });
  assert.equal(pair.beginDot, 0);
  assert.deepEqual(pair.points, []);
  assert.equal(contour.parentId, NO_PARENT);
});

test('ids never collide with the pointer-like ids of loaded files', () => {
  const document = createDocument();
  const loaded = createNode(document, { scType: ScType.ConstNode.value });
  loaded.id = '88678056';
  document.elements.clear();
  addElement(document, loaded);
  assert.equal(nextId(document), '88678057');
});

test('ids must be unique and "0" stays reserved', () => {
  const document = createDocument();
  const node = createNode(document, { scType: ScType.ConstNode.value });
  assert.throws(() => addElement(document, node), /Duplicate element id "1"/);
  assert.throws(() => addElement(document, { ...node, id: '0' }), /reserved/);
});

test('shapes need their minimum number of points', () => {
  const document = createDocument();
  const node = createNode(document, { scType: ScType.ConstNode.value });
  assert.throws(() => createBus(document, { ownerId: node.id, points: [{ x: 0, y: 0 }] }), /at least two points/);
  assert.throws(() => createContour(document, { points: SQUARE.slice(0, 2) }), /at least three points/);
});

test('bus points are copied, so later edits of the input do not move the bus', () => {
  const document = createDocument();
  const node = createNode(document, { scType: ScType.ConstNode.value });
  const first = { x: 0, y: 0 };
  const bus = createBus(document, { ownerId: node.id, points: [first, { x: 10, y: 0 }] });
  first.x = 99;
  assert.equal(bus.points[0]?.x, 0);
});

test('queries: by kind, by contour, bus of a node', () => {
  const document = createDocument();
  const a = createNode(document, { scType: ScType.ConstNode.value });
  const b = createNode(document, { scType: ScType.ConstNode.value });
  const bus = createBus(document, {
    ownerId: a.id,
    points: [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
    ],
  });
  const contour = createContour(document, { points: SQUARE });
  const inner = createNode(document, { scType: ScType.ConstNode.value, parentId: contour.id });
  const pair = createPair(document, {
    scType: ScType.ConstCommonArc.value,
    beginId: a.id,
    endId: inner.id,
    parentId: contour.id,
  });

  assert.deepEqual(
    byKind(document, 'node').map((node) => node.id),
    [a.id, b.id, inner.id],
  );
  assert.deepEqual(byKind(document, 'bus'), [bus]);
  assert.equal(byKind(document, 'contour').length, 1);
  assert.equal(byKind(document, 'pair').length, 1);
  assert.deepEqual(
    childrenOf(document, contour.id).map((element) => element.id),
    [inner.id, pair.id],
  );
  assert.deepEqual(
    childrenOf(document, NO_PARENT).map((element) => element.id),
    [a.id, b.id, bus.id, contour.id],
  );
  assert.equal(busOfNode(document, a.id), bus);
  assert.equal(busOfNode(document, b.id), undefined);
});

test('a clean document validates without issues', () => {
  const document = createDocument();
  const a = createNode(document, { scType: ScType.ConstNode.value });
  const b = createNode(document, { scType: ScType.ConstNode.value });
  const bus = createBus(document, {
    ownerId: a.id,
    points: [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
    ],
  });
  const contour = createContour(document, { points: SQUARE });
  createPair(document, {
    scType: ScType.ConstPermPosArc.value,
    beginId: bus.id,
    endId: contour.id,
    parentId: contour.id,
  });
  createPair(document, { scType: ScType.ConstCommonEdge.value, beginId: a.id, endId: b.id });
  assert.deepEqual(validateDocument(document), []);
});

test('validation names every broken reference and malformed shape', () => {
  const document = createDocument();
  const a = createNode(document, { scType: ScType.ConstNode.value }); // 1
  const b = createNode(document, { scType: ScType.ConstNode.value }); // 2
  const contour = createContour(document, { points: SQUARE }); // 3
  createBus(document, {
    ownerId: a.id,
    points: [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
    ],
  }); // 4

  createPair(document, { scType: ScType.ConstCommonArc.value, beginId: a.id, endId: '999' }); // 5: end is missing
  createPair(document, { scType: ScType.ConstCommonArc.value, beginId: '888', endId: b.id }); // 6: begin is missing
  createBus(document, {
    ownerId: '777',
    points: [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
    ],
  }); // 7: owner is missing
  createBus(document, {
    ownerId: contour.id,
    points: [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
    ],
  }); // 8: owner is not a node
  createBus(document, {
    ownerId: a.id,
    points: [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
    ],
  }); // 9: a already has bus 4
  createNode(document, { scType: ScType.ConstNode.value, parentId: b.id }); // 10: parent is a node
  createNode(document, { scType: ScType.ConstNode.value, parentId: '666' }); // 11: parent is missing
  const tiny = createContour(document, { points: SQUARE }); // 12: fewer than three points
  tiny.points = [];
  const self = createContour(document, { points: SQUARE }); // 13: contains itself
  self.parentId = self.id;

  // Issues come in document order, one object at a time.
  assert.deepEqual(validateDocument(document), [
    { elementId: '5', message: 'end object "999" does not exist' },
    { elementId: '6', message: 'begin object "888" does not exist' },
    { elementId: '7', message: 'owner node "777" does not exist' },
    { elementId: '8', message: 'owner "3" is a contour, not a node' },
    { elementId: '9', message: 'owner node "1" already has bus "4"' },
    { elementId: '10', message: 'parent "2" is a node, not a contour' },
    { elementId: '11', message: 'parent "666" does not exist' },
    { elementId: '12', message: 'has fewer than three points' },
    { elementId: '13', message: 'contains itself' },
  ]);
});

test('C3: validateDocument detects all 7+ structural corruption classes and bus length < 2', () => {
  // 1. Parent cycles of length >= 2 (2-cycle and 3-cycle) without duplicating self-loop issue.
  {
    const doc = createDocument();
    const c1 = createContour(doc, { points: SQUARE });
    const c2 = createContour(doc, { points: SQUARE, parentId: c1.id });
    c1.parentId = c2.id;
    const t1 = createContour(doc, { points: SQUARE });
    const t2 = createContour(doc, { points: SQUARE, parentId: t1.id });
    const t3 = createContour(doc, { points: SQUARE, parentId: t2.id });
    t1.parentId = t3.id;
    const selfLoop = createContour(doc, { points: SQUARE });
    selfLoop.parentId = selfLoop.id;
    const issues = validateDocument(doc);
    const cycleIds = issues.filter((i) => /parent.*cycle/i.test(i.message)).map((i) => i.elementId);
    assert.deepEqual(cycleIds, [c1.id, c2.id, t1.id, t2.id, t3.id]);
    assert.equal(issues.filter((i) => i.elementId === selfLoop.id).length, 1);
  }

  // 2. Pair self-loops and pair-on-pair cycles.
  {
    const doc = createDocument();
    const a = createNode(doc, { scType: ScType.ConstNode.value });
    const pSelf = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: a.id, endId: a.id });
    pSelf.beginId = pSelf.id;
    const p1 = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: a.id, endId: a.id });
    const p2 = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: p1.id, endId: a.id });
    p1.endId = p2.id;

    const issues = validateDocument(doc);
    assert.ok(issues.some((i) => i.elementId === pSelf.id && /references itself/.test(i.message)));
    assert.ok(issues.some((i) => i.elementId === p1.id && /pair.*cycle/i.test(i.message)));
    assert.ok(issues.some((i) => i.elementId === p2.id && /pair.*cycle/i.test(i.message)));
    // Self-loop must not be double-reported as a pair cycle.
    assert.equal(issues.filter((i) => i.elementId === pSelf.id).length, 1);
  }

  // 3. Broken visualAliasOfId: missing target, non-node target, self-alias, 2-cycle.
  {
    const doc = createDocument();
    const contour = createContour(doc, { points: SQUARE });
    const missing = createNode(doc, { scType: ScType.ConstNode.value, visualAliasOfId: '999' });
    const nonNode = createNode(doc, { scType: ScType.ConstNode.value, visualAliasOfId: contour.id });
    const selfAlias = createNode(doc, { scType: ScType.ConstNode.value });
    selfAlias.visualAliasOfId = selfAlias.id;
    const cyc1 = createNode(doc, { scType: ScType.ConstNode.value });
    const cyc2 = createNode(doc, { scType: ScType.ConstNode.value, visualAliasOfId: cyc1.id });
    cyc1.visualAliasOfId = cyc2.id;

    const issues = validateDocument(doc);
    assert.ok(issues.some((i) => i.elementId === missing.id && /visualAliasOfId.*does not exist/.test(i.message)));
    assert.ok(issues.some((i) => i.elementId === nonNode.id && /visualAliasOfId.*not a node/.test(i.message)));
    assert.ok(issues.some((i) => i.elementId === selfAlias.id && /visualAliasOfId.*itself/.test(i.message)));
    assert.equal(issues.filter((i) => i.elementId === selfAlias.id).length, 1);
    assert.ok(issues.some((i) => i.elementId === cyc1.id && /visualAliasOfId.*cycle/i.test(i.message)));
    assert.ok(issues.some((i) => i.elementId === cyc2.id && /visualAliasOfId.*cycle/i.test(i.message)));
  }

  // 4. Invalid scAddr (0, -1, 2^32, 1.5, NaN, Infinity), scAddr on ScgBus, and duplicate scAddr
  //    across distinct canonical elements (while allowing alias + canonical sharing the same scAddr).
  {
    const doc = createDocument();
    const badValues = [0, -1, 0x1_0000_0000, 1.5, Number.NaN, Number.POSITIVE_INFINITY];
    const badNodes = badValues.map((addr) => {
      const n = createNode(doc, { scType: ScType.ConstNode.value });
      n.scAddr = addr;
      return n;
    });
    const canon = createNode(doc, { scType: ScType.ConstNode.value });
    canon.scAddr = 0xffffffff;
    const aliasSameAddr = createNode(doc, { scType: ScType.ConstNode.value, visualAliasOfId: canon.id });
    aliasSameAddr.scAddr = 0xffffffff; // Same canonical node -> allowed!
    const dupNode = createNode(doc, { scType: ScType.ConstNode.value });
    dupNode.scAddr = 0xffffffff; // Different canonical node -> must be reported!
    const dupContour = createContour(doc, { points: SQUARE });
    dupContour.scAddr = 0xffffffff; // Distinct contour sharing node's scAddr -> must be reported!
    const bus = createBus(doc, {
      ownerId: canon.id,
      points: [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
      ],
    });
    bus.scAddr = 77;

    // Rho-shaped alias cycle `0_tail -> cycA -> cycB -> cycA` sharing scAddr must NOT emit a spurious duplicate scAddr.
    const cycA = addElement(doc, buildNode(doc, { scType: ScType.ConstNode.value }, 'cycA'));
    const cycB = addElement(doc, buildNode(doc, { scType: ScType.ConstNode.value, visualAliasOfId: 'cycA' }, 'cycB'));
    cycA.visualAliasOfId = cycB.id;
    const tail = addElement(doc, buildNode(doc, { scType: ScType.ConstNode.value, visualAliasOfId: 'cycA' }, '0_tail'));
    cycA.scAddr = 8888;
    tail.scAddr = 8888;

    const issues = validateDocument(doc);
    for (const n of badNodes) {
      assert.ok(
        issues.some((i) => i.elementId === n.id && /invalid scAddr/i.test(i.message)),
        `expected invalid scAddr issue for ${n.scAddr}`,
      );
    }
    assert.ok(issues.some((i) => i.elementId === bus.id && /bus.*scAddr/i.test(i.message)));
    assert.ok(issues.some((i) => i.elementId === dupNode.id && /duplicate scAddr/i.test(i.message)));
    assert.ok(issues.some((i) => i.elementId === dupContour.id && /duplicate scAddr/i.test(i.message)));
    assert.equal(
      issues.some((i) => i.elementId === aliasSameAddr.id),
      false,
      'visual alias sharing its canonical node scAddr must not be flagged as duplicate',
    );
    assert.equal(
      issues.some((i) => i.elementId === tail.id && /duplicate scAddr/i.test(i.message)),
      false,
      'rho-shaped alias cycle tail must resolve to the same cycle representative as cycle members',
    );
  }

  // 5. Non-finite coordinates, negative/non-finite beginDot/endDot, and bus.points.length < 2.
  {
    const doc = createDocument();
    const nNan = createNode(doc, { scType: ScType.ConstNode.value });
    nNan.pos.x = Number.NaN;
    const nInf = createNode(doc, { scType: ScType.ConstNode.value });
    nInf.pos.y = Number.NEGATIVE_INFINITY;
    const pBad = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: nNan.id, endId: nInf.id });
    pBad.beginDot = -0.1;
    pBad.endDot = Number.POSITIVE_INFINITY;
    pBad.points.push({ x: 1, y: Number.NaN });
    const bBad = createBus(doc, {
      ownerId: nNan.id,
      points: [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
      ],
    });
    bBad.points = [{ x: Number.POSITIVE_INFINITY, y: 0 }];
    const cBad = createContour(doc, { points: SQUARE });
    cBad.points[1]!.y = Number.NaN;

    const issues = validateDocument(doc);
    assert.ok(issues.some((i) => i.elementId === nNan.id && /non-finite position/i.test(i.message)));
    assert.ok(issues.some((i) => i.elementId === nInf.id && /non-finite position/i.test(i.message)));
    assert.ok(issues.some((i) => i.elementId === pBad.id && /beginDot/i.test(i.message)));
    assert.ok(issues.some((i) => i.elementId === pBad.id && /endDot/i.test(i.message)));
    assert.ok(issues.some((i) => i.elementId === pBad.id && /non-finite point/i.test(i.message)));
    assert.ok(issues.some((i) => i.elementId === bBad.id && /fewer than two points/.test(i.message)));
    assert.ok(issues.some((i) => i.elementId === bBad.id && /non-finite point/i.test(i.message)));
    assert.ok(issues.some((i) => i.elementId === cBad.id && /non-finite point/i.test(i.message)));
  }

  // 6. Invalid scType / inferredScType bitmasks.
  {
    const doc = createDocument();
    const nBadType = createNode(doc, { scType: ScType.ConstNode.value });
    nBadType.scType = ScType.ConstPermPosArc.value;
    nBadType.inferredScType = 0xffff;
    const pBadType = createPair(doc, {
      scType: ScType.ConstPermPosArc.value,
      beginId: nBadType.id,
      endId: nBadType.id,
    });
    pBadType.scType = ScType.ConstNode.value;

    const issues = validateDocument(doc);
    assert.ok(issues.some((i) => i.elementId === nBadType.id && /invalid node scType/i.test(i.message)));
    assert.ok(issues.some((i) => i.elementId === nBadType.id && /invalid node inferredScType/i.test(i.message)));
    assert.ok(issues.some((i) => i.elementId === pBadType.id && /invalid pair scType/i.test(i.message)));
  }

  // 7. Invalid id (empty, NO_PARENT) and Map key mismatch.
  {
    const doc = createDocument();
    const emptyId = buildNode(doc, { scType: ScType.ConstNode.value }, '');
    const zeroId = buildNode(doc, { scType: ScType.ConstNode.value }, NO_PARENT);
    const mismatch = buildNode(doc, { scType: ScType.ConstNode.value }, 'actual_id');
    doc.elements.set('', emptyId);
    doc.elements.set(NO_PARENT, zeroId);
    doc.elements.set('wrong_key', mismatch);

    const issues = validateDocument(doc);
    assert.ok(issues.some((i) => i.elementId === '' && /empty/i.test(i.message)));
    assert.ok(issues.some((i) => i.elementId === NO_PARENT && /reserved/i.test(i.message)));
    assert.ok(issues.some((i) => i.elementId === 'wrong_key' && /does not match element id/i.test(i.message)));
  }
});

test('M7, M8, M11: build* factories reject invalid scType/inferredScType, non-finite coords/dots, __proto__, and isolate copies', () => {
  const doc = createDocument();

  // M11: invalid raw scType must fail even when content.kind !== 'empty', and inferredScType is validated.
  assert.throws(
    () =>
      buildNode(doc, {
        scType: 0,
        content: { kind: 'string', data: 'hi' },
      }),
    /Invalid node scType/,
  );
  assert.throws(
    () =>
      buildNode(doc, {
        scType: ScType.Const.value,
        content: { kind: 'string', data: 'hi' },
      }),
    /Invalid node scType/,
  );
  assert.throws(
    () =>
      buildNode(doc, {
        scType: ScType.ConstNode.value,
        inferredScType: ScType.ConstPermPosArc.value,
      }),
    /Invalid node inferredScType/,
  );
  assert.throws(
    () => buildPair(doc, { scType: ScType.ConstNode.value, beginId: '1', endId: '2' }),
    /Invalid pair scType/,
  );

  // M8: non-finite coordinates and invalid beginDot/endDot rejected by all build* factories.
  assert.throws(() => buildNode(doc, { pos: { x: Number.NaN, y: 0 } }), /finite/);
  assert.throws(() => buildNode(doc, { pos: { x: 0, y: Number.POSITIVE_INFINITY } }), /finite/);
  assert.throws(() => buildPair(doc, { beginId: '1', endId: '2', beginDot: Number.NaN }), /beginDot/i);
  assert.throws(() => buildPair(doc, { beginId: '1', endId: '2', endDot: -0.5 }), /endDot/i);
  assert.throws(
    () => buildPair(doc, { beginId: '1', endId: '2', points: [{ x: Number.NEGATIVE_INFINITY, y: 1 }] }),
    /finite/,
  );
  assert.throws(
    () =>
      buildBus(doc, {
        ownerId: '1',
        points: [
          { x: 0, y: 0 },
          { x: Number.NaN, y: 1 },
        ],
      }),
    /finite/,
  );
  assert.throws(
    () =>
      buildContour(doc, {
        points: [
          { x: 0, y: 0 },
          { x: 10, y: 0 },
          { x: 10, y: Number.POSITIVE_INFINITY },
        ],
      }),
    /finite/,
  );

  // M7: copyMainIdtfs ignores `__proto__` own keys and empty values.
  const protoPayload = Object.defineProperty({ lang_ru: 'Тест', lang_en: '' } as Record<string, string>, '__proto__', {
    value: 'polluted',
    enumerable: true,
  });
  const posInput = { x: 12, y: 34 };
  const builtNode = buildNode(doc, { pos: posInput, mainIdtfs: protoPayload });
  posInput.x = 999;
  assert.equal(builtNode.pos.x, 12);
  assert.deepEqual(builtNode.mainIdtfs, { lang_ru: 'Тест' });
  assert.equal(Object.hasOwn(builtNode.mainIdtfs, '__proto__'), false);

  // Input copy isolation for buildPair and buildContour.
  const pairPt = { x: 5, y: 6 };
  const extraInput: Record<string, string> = { k: 'v' };
  const builtPair = buildPair(doc, { beginId: '1', endId: '2', points: [pairPt], extra: extraInput });
  pairPt.x = 777;
  extraInput['k'] = 'mutated';
  assert.equal(builtPair.points[0]?.x, 5);
  assert.equal(builtPair.extra?.['k'], 'v');

  const contourPts = SQUARE.map((p) => ({ ...p }));
  const builtContour = buildContour(doc, { points: contourPts });
  contourPts[0]!.x = 888;
  assert.equal(builtContour.points[0]?.x, -10);
});

test('m2, m3 & model.ts helpers: effective/inferred types, legacy hints, display label resolver, and redundant dictionary nodes', () => {
  const doc = createDocument();
  const contour = createContour(doc, { points: SQUARE });

  // m3: alias with empty systemIdtf resolves canonical node's systemIdtf (and inherited mainIdtf) and respects hideSyntheticSets.
  const canonSysOnly = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'concept_star',
  });
  const aliasEmptySys = createNode(doc, {
    scType: ScType.ConstNode.value,
    visualAliasOfId: canonSysOnly.id,
    parentId: contour.id,
  });
  const synthCanon = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: '..set_1',
  });
  const synthAlias = createNode(doc, {
    scType: ScType.ConstNode.value,
    visualAliasOfId: synthCanon.id,
  });
  // Alias with empty systemIdtf pointing to canonical node whose mainIdtf is declared on a separate top-level node.
  const dictPlanet = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'concept_planet',
    mainIdtfs: { lang_ru: 'Планета' },
  });
  const contourPlanetCanon = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'concept_planet',
    parentId: contour.id,
  });
  const aliasPlanet = createNode(doc, {
    scType: ScType.ConstNode.value,
    visualAliasOfId: contourPlanetCanon.id,
    parentId: contour.id,
  });
  assert.ok(dictPlanet.id);

  // Top-level dictionary node referenced ONLY via visualAliasOfId (m2) vs truly unreferenced duplicate.
  const redundantRoot = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'concept_dup',
    mainIdtfs: { lang_ru: 'Дубль' },
  });
  const contourDup = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'concept_dup',
    parentId: contour.id,
  });
  const contourSameSysAsCanon = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'concept_star',
    parentId: contour.id,
  });

  const resolver = buildDisplayLabelResolver(doc, 'lang_ru');
  assert.equal(resolver(aliasEmptySys), 'concept_star');
  assert.equal(resolver(aliasPlanet), 'Планета');
  assert.equal(resolver(contourDup), 'Дубль');
  assert.equal(resolver(synthAlias), '..set_1');

  const hiddenResolver = buildDisplayLabelResolver(doc, 'lang_ru', { hideSyntheticSets: true });
  assert.equal(hiddenResolver(synthAlias), '');
  assert.equal(hiddenResolver(aliasEmptySys), 'concept_star');

  // m2: canonSysOnly is referenced by aliasEmptySys.visualAliasOfId, so it MUST NOT be flagged redundant,
  // even though `concept_star` also appears inside `contour`. `redundantRoot` IS truly unreferenced.
  const redundantIds = findRedundantDictionaryNodeIds(doc);
  assert.equal(redundantIds.has(canonSysOnly.id), false, 'canonical node with live visual alias is not redundant');
  assert.equal(redundantIds.has(redundantRoot.id), true, 'isolated dictionary node duplicated in contour is redundant');
  assert.equal(redundantIds.has(contourSameSysAsCanon.id), false);

  // Inferred type & legacy hint helpers.
  assert.equal(hasInferredScType(canonSysOnly), false);
  assert.equal(getInferredScType(canonSysOnly), undefined);
  assert.equal(getEffectiveScType(canonSysOnly), ScType.ConstNode.value);

  setInferredScType(canonSysOnly, ScType.ConstNodeClass.value);
  assert.equal(hasInferredScType(canonSysOnly), true);
  assert.equal(getInferredScType(canonSysOnly), ScType.ConstNodeClass.value);
  assert.equal(getEffectiveScType(canonSysOnly), ScType.ConstNodeClass.value);
  assert.equal(clearInferredScType(canonSysOnly), ScType.ConstNodeClass.value);
  assert.equal(hasInferredScType(canonSysOnly), false);

  canonSysOnly.extra = { 'gwf:legacyType': 'arc/const/fuz/temp', other: 'keep' };
  assert.equal(hasLegacyTypeHint(canonSysOnly), true);
  const removed = clearLegacyFormatHints(canonSysOnly);
  assert.deepEqual(removed, { 'gwf:legacyType': 'arc/const/fuz/temp' });
  assert.equal(hasLegacyTypeHint(canonSysOnly), false);
  assert.deepEqual({ ...canonSysOnly.extra }, { other: 'keep' });
  restoreLegacyFormatHints(canonSysOnly, removed);
  assert.equal(hasLegacyTypeHint(canonSysOnly), true);
  assert.equal(canonSysOnly.extra['gwf:legacyType'], 'arc/const/fuz/temp');

  // Identifier classification & fallback order.
  assert.deepEqual(classifyLegacyIdtf(''), { systemIdtf: '', mainIdtfs: {} });
  assert.deepEqual(classifyLegacyIdtf('concept_sun'), { systemIdtf: 'concept_sun', mainIdtfs: {} });
  assert.deepEqual(classifyLegacyIdtf('Солнце'), { systemIdtf: '', mainIdtfs: { lang_ru: 'Солнце' } });
  assert.deepEqual(classifyLegacyIdtf('Solar System'), { systemIdtf: '', mainIdtfs: { lang_en: 'Solar System' } });
  assert.equal(isSystemIdtfConst('concept_a'), true);
  assert.equal(isSystemIdtfConst('.._var'), false);
  assert.equal(
    getDisplayIdtf({ systemIdtf: 'sys', mainIdtfs: { lang_de: 'Sonne', lang_en: 'Sun' } }, 'lang_fr'),
    'Sun',
  );
  assert.equal(
    getDisplayIdtf({ systemIdtf: 'sys', mainIdtfs: { lang_fr: 'Soleil', lang_de: 'Sonne' } }, 'lang_ru'),
    'Sonne',
  );
});
