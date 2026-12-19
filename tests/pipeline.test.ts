import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AddElementCommand,
  MoveElementCommand,
  SetMainIdtfCommand,
  buildNode,
  buildPair,
  createDeleteCommand,
} from '../src/core/commands.ts';
import { byKind, validateDocument } from '../src/core/document.ts';
import { CommandHistory, cloneElement } from '../src/core/history.ts';
import type { ScgDocument, ScgElement } from '../src/core/model.ts';
import { projectDocumentSemantics } from '../src/core/ostisBoundary.ts';
import { ScType } from '../src/core/types.ts';
import { GwfError, readGwf } from '../src/serialization/gwf/read.ts';
import { writeGwf } from '../src/serialization/gwf/write.ts';
import { ScsParseError } from '../src/serialization/scs/error.ts';
import { readScs } from '../src/serialization/scs/read.ts';
import { writeScs } from '../src/serialization/scs/write.ts';
import { loadSample } from './helpers/samples.ts';
import { assertValidScs } from './helpers/scsCheck.ts';

/** Exact ordered snapshot of `doc.elements` (NO key sorting so Map insertion order is strictly verified). */
function exactSnapshotElements(elements: Map<string, ScgElement>): [string, ScgElement][] {
  return [...elements.entries()].map(([id, element]) => [id, cloneElement(element)]);
}

interface SemanticSignature {
  counts: { node: number; pair: number; contour: number };
  nodes: string[];
  contours: string[];
  pairs: string[];
}

/**
 * Produces an ID-independent canonical semantic signature of an `ScgDocument` via
 * `projectDocumentSemantics` so full graph equivalence can be asserted across format renumbering.
 */
function semanticSignature(doc: ScgDocument): SemanticSignature {
  const proj = projectDocumentSemantics(doc);
  const labelFor = (id: string): string => {
    const el = proj.elements.get(id);
    if (el === undefined) return `missing:${id}`;
    const main = Object.entries(el.mainIdtfs)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join(',');
    const content =
      el.content !== undefined && el.content.kind !== 'empty' ? `${el.content.kind}:${el.content.data}` : '';
    // SCs assigns local anonymous ids (`..node_N`, `..contour_N`) to anonymous GWF elements; keep all global systemIdtfs verbatim.
    const globalSysIdtf = el.systemIdtf.startsWith('..') ? '' : el.systemIdtf;
    return `${el.kind}|0x${el.scType.toString(16)}|${globalSysIdtf}|${main}|${content}`;
  };

  const nodes: string[] = [];
  const contours: string[] = [];
  const pairs: string[] = [];

  for (const el of proj.elements.values()) {
    if (el.kind === 'node') {
      nodes.push(`${labelFor(el.id)}|contours=${(el.memberContourIds ?? []).length}`);
    } else if (el.kind === 'contour') {
      contours.push(labelFor(el.id));
    } else {
      pairs.push(`${labelFor(el.id)}|${labelFor(el.beginId!)}->${labelFor(el.endId!)}`);
    }
  }

  nodes.sort();
  contours.sort();
  pairs.sort();

  return {
    counts: { node: nodes.length, pair: pairs.length, contour: contours.length },
    nodes,
    contours,
    pairs,
  };
}

function kindCounts(doc: ScgDocument): { node: number; pair: number; bus: number; contour: number } {
  return {
    node: byKind(doc, 'node').length,
    pair: byKind(doc, 'pair').length,
    bus: byKind(doc, 'bus').length,
    contour: byKind(doc, 'contour').length,
  };
}

test('full headless pipeline: GWF → edits + undo/redo (exact Map order) → writeScs(layout) → readScs → writeGwf → readGwf + idempotence', () => {
  const { document } = readGwf(loadSample('sun_system.gwf'));
  assert.deepEqual(validateDocument(document), []);
  const originalElements = exactSnapshotElements(document.elements);
  const solarSystemBus = byKind(document, 'bus')[0];
  assert.ok(solarSystemBus, 'sun_system.gwf must have a bus on Solar System');

  const history = new CommandHistory(document);

  const jupiter = buildNode(document, {
    scType: ScType.ConstNodeSuperclass.value,
    mainIdtfs: { lang_ru: 'Юпитер' },
    pos: { x: 400, y: 250 },
  });
  history.execute(new AddElementCommand(jupiter, 'Add Jupiter'));

  const arc = buildPair(document, {
    scType: ScType.ConstPermPosArc.value,
    beginId: solarSystemBus.id,
    endId: jupiter.id,
  });
  history.execute(new AddElementCommand(arc, 'Link Jupiter to Solar System'));

  history.execute(new MoveElementCommand(jupiter.id, 10.1, -5.2, 'drag-1'));
  history.execute(new MoveElementCommand(jupiter.id, 14.9, 20.2, 'drag-1'));
  history.execute(new SetMainIdtfCommand(jupiter.id, 'lang_ru', 'Юпитер (планета)'));

  // Delete and immediately undo Jupiter via cascade delete to also verify Map-order preservation in pipeline.
  const beforeTempDelete = exactSnapshotElements(document.elements);
  history.execute(createDeleteCommand(document, [jupiter.id]));
  assert.equal(document.elements.has(jupiter.id), false);
  assert.equal(document.elements.has(arc.id), false);
  assert.deepEqual(validateDocument(document), []);
  assert.equal(history.undo(), true);
  assert.deepEqual(exactSnapshotElements(document.elements), beforeTempDelete);

  const editedElements = exactSnapshotElements(document.elements);
  const editedKinds = kindCounts(document);
  const editedSemantics = semanticSignature(document);
  assert.deepEqual(validateDocument(document), []);

  // Stage 1: GWF-edited doc -> SCs (with layout block).
  const scs1 = writeScs(document, { includeLayout: true });
  assertValidScs(scs1.text);
  assert.deepEqual(scs1.warnings, []);

  // Stage 2: SCs (with layout) -> readScs.
  const fromScs = readScs(scs1.text);
  assert.deepEqual(fromScs.warnings, []);
  assert.deepEqual(validateDocument(fromScs.document), []);
  assert.deepEqual(
    kindCounts(fromScs.document),
    editedKinds,
    'element counts by kind must survive writeScs -> readScs',
  );
  assert.deepEqual(
    semanticSignature(fromScs.document),
    editedSemantics,
    'full semantic graph must survive writeScs -> readScs',
  );

  // Stage 3: readScs doc -> writeGwf -> readGwf.
  const gwfAfterScs = readGwf(writeGwf(fromScs.document));
  assert.deepEqual(validateDocument(gwfAfterScs.document), []);
  assert.deepEqual(
    kindCounts(gwfAfterScs.document),
    editedKinds,
    'element counts by kind must survive readScs -> writeGwf -> readGwf',
  );
  assert.deepEqual(
    semanticSignature(gwfAfterScs.document),
    editedSemantics,
    'full semantic graph must survive readScs -> writeGwf -> readGwf',
  );

  // Stage 4: Strict idempotence f(f(x)) === f(x) across SCs and GWF stages.
  const scs2 = writeScs(fromScs.document, { includeLayout: true });
  const scs3 = writeScs(gwfAfterScs.document, { includeLayout: true });
  assertValidScs(scs2.text);
  assertValidScs(scs3.text);
  assert.deepEqual(scs2.warnings, []);
  assert.deepEqual(scs3.warnings, []);
  assert.equal(scs2.text, scs1.text, 'writeScs -> readScs -> writeScs must be strictly idempotent');
  assert.equal(
    scs3.text,
    scs1.text,
    'writeScs -> readScs -> writeGwf -> readGwf -> writeScs must be strictly idempotent',
  );

  // Direct GWF round-trip of edited document preserves full graph and exact element order.
  const directGwf = readGwf(writeGwf(document)).document;
  assert.deepEqual(validateDocument(directGwf), []);
  assert.deepEqual([...directGwf.elements.keys()], [...document.elements.keys()]);
  assert.deepEqual(semanticSignature(directGwf), editedSemantics);

  // Full undo back to exact original sun_system.gwf (including Map insertion order).
  while (history.canUndo()) {
    assert.equal(history.undo(), true);
    assert.deepEqual(validateDocument(document), []);
  }
  assert.deepEqual(exactSnapshotElements(document.elements), originalElements);

  // Full redo back to exact edited state (re-runs all edits except the undone temp delete, since redo still has it).
  // Undo stops at original; redo steps through Add Jupiter, Add arc, Move, SetMainIdtf, Delete Jupiter -> undo once to reach editedElements.
  while (history.canRedo()) {
    assert.equal(history.redo(), true);
    assert.deepEqual(validateDocument(document), []);
  }
  assert.equal(history.undo(), true);
  assert.deepEqual(exactSnapshotElements(document.elements), editedElements);
  assert.equal(writeScs(document, { includeLayout: true }).text, scs1.text);
});

test('multi-sample GWF → writeScs(layout) → readScs → writeGwf → readGwf preserves full graph, aliases, and idempotence', () => {
  for (const sampleName of ['sun_system.gwf', 'sun_planets.gwf', 'mercury.gwf'] as const) {
    const initial = readGwf(loadSample(sampleName)).document;
    assert.deepEqual(validateDocument(initial), [], `${sampleName}: initial doc invalid`);
    const initialKinds = kindCounts(initial);
    const initialSem = semanticSignature(initial);

    const scs1 = writeScs(initial, { includeLayout: true });
    assertValidScs(scs1.text);
    assert.deepEqual(scs1.warnings, [], `${sampleName}: scs1 warnings`);

    const parsed = readScs(scs1.text);
    assert.deepEqual(parsed.warnings, [], `${sampleName}: readScs warnings`);
    assert.deepEqual(validateDocument(parsed.document), [], `${sampleName}: parsed doc invalid`);
    assert.deepEqual(kindCounts(parsed.document), initialKinds, `${sampleName}: kind counts after readScs`);
    const parsedSem = semanticSignature(parsed.document);
    // All pairs must match 100%; for samples without repeated legacy KBE labels, canonical node count matches too.
    assert.deepEqual(parsedSem.pairs, initialSem.pairs, `${sampleName}: all pairs must survive writeScs -> readScs`);
    if (sampleName !== 'mercury.gwf') {
      assert.deepEqual(parsedSem, initialSem, `${sampleName}: full semantic signature after readScs`);
    } else {
      const aliasCount = byKind(parsed.document, 'node').filter((n) => n.visualAliasOfId !== undefined).length;
      assert.equal(
        parsedSem.counts.node + aliasCount,
        initialSem.counts.node,
        'mercury.gwf duplicate labels become visual aliases',
      );
    }

    const gwf1 = writeGwf(parsed.document);
    const afterGwf = readGwf(gwf1).document;
    assert.deepEqual(validateDocument(afterGwf), [], `${sampleName}: afterGwf doc invalid`);
    assert.deepEqual(kindCounts(afterGwf), initialKinds, `${sampleName}: kind counts after writeGwf/readGwf`);
    assert.deepEqual(semanticSignature(afterGwf), initialSem, `${sampleName}: semantics after writeGwf/readGwf`);

    // GWF round-trip is strictly byte-identical idempotent (`writeGwf(readGwf(gwf1)) === gwf1`).
    const gwf2 = writeGwf(afterGwf);
    assert.deepEqual(gwf2, gwf1, `${sampleName}: writeGwf -> readGwf -> writeGwf must be byte-identical`);

    const scs2 = writeScs(parsed.document, { includeLayout: true });
    const scs3 = writeScs(afterGwf, { includeLayout: true });
    assertValidScs(scs2.text);
    assertValidScs(scs3.text);
    assert.deepEqual(scs2.warnings, [], `${sampleName}: scs2 warnings`);
    assert.deepEqual(scs3.warnings, [], `${sampleName}: scs3 warnings`);
    // SCs round-trip is immediately idempotent (`scs2 === scs1`), and `scs3` re-imports to the exact same graph.
    assert.equal(scs2.text, scs1.text, `${sampleName}: writeScs -> readScs -> writeScs must be idempotent`);

    const reparsed = readScs(scs3.text);
    assert.deepEqual(reparsed.warnings, [], `${sampleName}: reparsed warnings`);
    assert.deepEqual(validateDocument(reparsed.document), [], `${sampleName}: reparsed doc invalid`);
    assert.deepEqual(kindCounts(reparsed.document), initialKinds, `${sampleName}: kind counts after scs3`);
    assert.deepEqual(semanticSignature(reparsed.document), parsedSem, `${sampleName}: semantics after scs3`);
    assert.equal(
      writeScs(reparsed.document, { includeLayout: true }).text,
      scs3.text,
      `${sampleName}: post-GWF SCs round-trip must be strictly idempotent`,
    );
  }
});

test('pipeline rejects corrupted GWF/SCs inputs and failed edits with explicit errors without mutating state', () => {
  assert.throws(
    () => readGwf(new TextEncoder().encode('<not_gwf/>')),
    (err: unknown) => err instanceof GwfError && /GWF/i.test(err.message),
  );
  assert.throws(
    () => readScs('a -> ;;'),
    (err: unknown) => err instanceof ScsParseError && err.line === 1 && err.message.length > 0,
  );

  const { document } = readGwf(loadSample('sun_system.gwf'));
  const before = exactSnapshotElements(document.elements);
  const history = new CommandHistory(document);
  assert.throws(() => history.execute(createDeleteCommand(document, ['nonexistent_id'])), /does not exist/);
  assert.equal(history.undoCount, 0);
  assert.deepEqual(exactSnapshotElements(document.elements), before);
});
