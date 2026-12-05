import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBus, createContour, createDocument, createNode, createPair } from '../src/core/document.ts';
import { CommandHistory, CompositeCommand, cloneElement, type ScgCommand } from '../src/core/history.ts';
import { ScType } from '../src/core/types.ts';
import type { ScgDocument } from '../src/core/model.ts';

function setIdtfCommand(id: string, next: string, label = 'Rename'): ScgCommand {
  let prev = '';
  return {
    label,
    execute(doc: ScgDocument): void {
      const element = doc.elements.get(id);
      if (element === undefined) throw new Error(`Missing "${id}"`);
      prev = element.systemIdtf;
      element.systemIdtf = next;
    },
    undo(doc: ScgDocument): void {
      const element = doc.elements.get(id);
      if (element === undefined) throw new Error(`Missing "${id}"`);
      element.systemIdtf = prev;
    },
  };
}

function mergeableAddCommand(id: string, delta: number, mergeKey: string): ScgCommand {
  return {
    label: 'Shift x',
    execute(doc: ScgDocument): void {
      const element = doc.elements.get(id);
      if (element?.kind !== 'node') throw new Error(`Missing node "${id}"`);
      element.pos.x += delta;
    },
    undo(doc: ScgDocument): void {
      const element = doc.elements.get(id);
      if (element?.kind !== 'node') throw new Error(`Missing node "${id}"`);
      element.pos.x -= delta;
    },
    mergeWith(next: ScgCommand): ScgCommand | null {
      const candidate = next as ScgCommand & { readonly mergeKey?: string; readonly delta?: number };
      if (candidate.mergeKey === mergeKey && candidate.delta !== undefined) {
        return makeTaggedShift(id, delta + candidate.delta, mergeKey);
      }
      return null;
    },
  };
}

function makeTaggedShift(
  id: string,
  delta: number,
  mergeKey: string,
): ScgCommand & { readonly mergeKey: string; readonly delta: number } {
  const base = mergeableAddCommand(id, delta, mergeKey);
  return { ...base, mergeKey, delta };
}

test('CommandHistory: execute, undo, redo, labels, counts, and clear', () => {
  const doc = createDocument();
  const node = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'start' });
  const history = new CommandHistory(doc);

  assert.equal(history.canUndo(), false);
  assert.equal(history.canRedo(), false);
  assert.equal(history.undoCount, 0);
  assert.equal(history.redoCount, 0);
  assert.equal(history.undoLabel(), undefined);
  assert.equal(history.redoLabel(), undefined);
  assert.equal(history.undo(), false);
  assert.equal(history.redo(), false);

  history.execute(setIdtfCommand(node.id, 'first', 'Step 1'));
  history.execute(setIdtfCommand(node.id, 'second', 'Step 2'));

  assert.equal(node.systemIdtf, 'second');
  assert.equal(history.canUndo(), true);
  assert.equal(history.canRedo(), false);
  assert.equal(history.undoCount, 2);
  assert.equal(history.undoLabel(), 'Step 2');

  assert.equal(history.undo(), true);
  assert.equal(node.systemIdtf, 'first');
  assert.equal(history.undoCount, 1);
  assert.equal(history.redoCount, 1);
  assert.equal(history.undoLabel(), 'Step 1');
  assert.equal(history.redoLabel(), 'Step 2');

  assert.equal(history.redo(), true);
  assert.equal(node.systemIdtf, 'second');
  assert.equal(history.undoCount, 2);
  assert.equal(history.redoCount, 0);

  history.undo();
  history.clear();
  assert.equal(history.canUndo(), false);
  assert.equal(history.canRedo(), false);
  assert.equal(history.undoCount, 0);
  assert.equal(history.redoCount, 0);
});

test('CommandHistory: executing a new command after undo clears the redo stack', () => {
  const doc = createDocument();
  const node = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'v0' });
  const history = new CommandHistory(doc);

  history.execute(setIdtfCommand(node.id, 'v1', 'One'));
  history.execute(setIdtfCommand(node.id, 'v2', 'Two'));
  history.undo();
  assert.equal(history.redoCount, 1);

  history.execute(setIdtfCommand(node.id, 'v3', 'Branch'));
  assert.equal(node.systemIdtf, 'v3');
  assert.equal(history.canRedo(), false);
  assert.equal(history.redoCount, 0);
  assert.equal(history.undoCount, 2);
  assert.equal(history.undoLabel(), 'Branch');
});

test('CommandHistory: maxSize evicts oldest entries and rejects invalid limits', () => {
  const doc = createDocument();
  assert.throws(() => new CommandHistory(doc, { maxSize: 0 }), RangeError);
  assert.throws(() => new CommandHistory(doc, { maxSize: -5 }), RangeError);
  assert.throws(() => new CommandHistory(doc, { maxSize: 1.5 }), RangeError);

  const node = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: '0' });
  const history = new CommandHistory(doc, { maxSize: 2 });

  history.execute(setIdtfCommand(node.id, '1', 'C1'));
  history.execute(setIdtfCommand(node.id, '2', 'C2'));
  history.execute(setIdtfCommand(node.id, '3', 'C3'));

  assert.equal(history.undoCount, 2);
  assert.equal(history.undo(), true);
  assert.equal(node.systemIdtf, '2');
  assert.equal(history.undo(), true);
  assert.equal(node.systemIdtf, '1');
  assert.equal(history.undo(), false, 'C1 was evicted when C3 was pushed');
});

test('CompositeCommand: runs forward on execute, reverse on undo, and rolls back on mid-chain throw', () => {
  const doc = createDocument();
  const log: string[] = [];
  const step = (name: string, fail = false): ScgCommand => ({
    label: name,
    execute(): void {
      if (fail) throw new Error(`boom at ${name}`);
      log.push(`exec:${name}`);
    },
    undo(): void {
      log.push(`undo:${name}`);
    },
  });

  const ok = new CompositeCommand('All', [step('a'), step('b'), step('c')]);
  ok.execute(doc);
  ok.undo(doc);
  assert.deepEqual(log, ['exec:a', 'exec:b', 'exec:c', 'undo:c', 'undo:b', 'undo:a']);

  log.length = 0;
  const broken = new CompositeCommand('Broken', [step('a'), step('b'), step('c', true), step('d')]);
  assert.throws(() => broken.execute(doc), /boom at c/);
  assert.deepEqual(log, ['exec:a', 'exec:b', 'undo:b', 'undo:a']);
});

test('CommandHistory: mergeWith coalesces consecutive commands and errors leave stacks unchanged', () => {
  const doc = createDocument();
  const node = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 10, y: 20 } });
  const history = new CommandHistory(doc);

  history.execute(makeTaggedShift(node.id, 5, 'drag'));
  history.execute(makeTaggedShift(node.id, 7, 'drag'));
  assert.equal(node.pos.x, 22);
  assert.equal(history.undoCount, 1);

  assert.throws(
    () =>
      history.execute({
        label: 'Failing',
        execute(): void {
          throw new Error('fail');
        },
        undo(): void {},
      }),
    /fail/,
  );
  assert.equal(history.undoCount, 1);
  assert.equal(history.redoCount, 0);

  history.undo();
  assert.equal(node.pos.x, 10);
});

test('cloneElement produces independent deep copies for all element kinds', () => {
  const doc = createDocument();
  const node = createNode(doc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'n',
    mainIdtfs: { lang_ru: 'Узел' },
    pos: { x: 1, y: 2 },
    content: { kind: 'string', mimeType: 'text/plain', fileName: 'a.txt', visible: true, data: 'hi' },
  });
  node.extra = { custom: 'orig' };
  const target = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 't' });
  const pair = createPair(doc, {
    scType: ScType.ConstPermPosArc.value,
    beginId: node.id,
    endId: target.id,
    points: [{ x: 3, y: 4 }],
  });
  const bus = createBus(doc, {
    ownerId: node.id,
    points: [
      { x: 1, y: 2 },
      { x: 5, y: 6 },
    ],
  });
  const contour = createContour(doc, {
    points: [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
    ],
  });

  const nodeCopy = cloneElement(node);
  nodeCopy.pos.x = 999;
  nodeCopy.mainIdtfs['lang_ru'] = 'Изменено';
  nodeCopy.content.data = 'mutated';
  nodeCopy.text.font = 'Mono';
  if (nodeCopy.extra !== undefined) nodeCopy.extra.custom = 'changed';
  assert.equal(node.pos.x, 1);
  assert.equal(node.mainIdtfs['lang_ru'], 'Узел');
  assert.equal(node.content.data, 'hi');
  assert.equal(node.text.font, 'Arial');
  assert.equal(node.extra.custom, 'orig');

  const pairCopy = cloneElement(pair);
  pairCopy.points[0]!.x = 888;
  assert.equal(pair.points[0]?.x, 3);
  assert.equal(pairCopy.extra, undefined);

  const busCopy = cloneElement(bus);
  busCopy.points[1]!.y = 777;
  assert.equal(bus.points[1]?.y, 6);

  const contourCopy = cloneElement(contour);
  contourCopy.points[2]!.x = 666;
  assert.equal(contour.points[2]?.x, 10);
});
