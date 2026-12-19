import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AddElementCommand,
  ApplyLayoutCommand,
  MoveElementCommand,
  MoveElementsCommand,
  MoveVertexCommand,
  ReconnectPairCommand,
  ReversePairCommand,
  SetContentCommand,
  SetMainIdtfCommand,
  SetNodeTypeCommand,
  SetPairTypeCommand,
  SetParentCommand,
  SetPointsCommand,
  SetSystemIdtfCommand,
  buildBus,
  buildContour,
  buildNode,
  buildPair,
  captureLayoutState,
  createDeleteCommand,
} from '../src/core/commands.ts';
import {
  NO_PARENT,
  busOfNode,
  byKind,
  createBus,
  createContour,
  createDocument,
  createNode,
  createPair,
  validateDocument,
} from '../src/core/document.ts';
import { CommandHistory, CompositeCommand, cloneElement, type ScgCommand } from '../src/core/history.ts';
import { CANONICAL_NODE_TYPES_010, CANONICAL_PAIR_TYPES_010, ScType } from '../src/core/types.ts';
import type { ScgDocument, ScgElement } from '../src/core/model.ts';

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
  assert.throws(
    () => new CommandHistory(doc, { maxSize: 0 }),
    (err: unknown) => err instanceof RangeError && /positive safe integer/.test(err.message),
  );
  assert.throws(
    () => new CommandHistory(doc, { maxSize: -5 }),
    (err: unknown) => err instanceof RangeError && /positive safe integer/.test(err.message),
  );
  assert.throws(
    () => new CommandHistory(doc, { maxSize: 1.5 }),
    (err: unknown) => err instanceof RangeError && /positive safe integer/.test(err.message),
  );
  assert.throws(
    () => new CommandHistory(doc, { maxSize: Number.NaN }),
    (err: unknown) => err instanceof RangeError && /positive safe integer/.test(err.message),
  );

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

  // Also verify scAddr, inferredScType, and visualAliasOfId cloning.
  node.scAddr = 12345;
  node.inferredScType = ScType.ConstNodeClass.value;
  const alias = createNode(doc, { scType: ScType.ConstNode.value, visualAliasOfId: node.id });
  alias.scAddr = 12345;
  const nodeWithMetaCopy = cloneElement(node);
  const aliasCopy = cloneElement(alias);
  assert.equal(nodeWithMetaCopy.scAddr, 12345);
  assert.equal(nodeWithMetaCopy.inferredScType, ScType.ConstNodeClass.value);
  assert.equal(aliasCopy.visualAliasOfId, node.id);
  assert.equal(aliasCopy.scAddr, 12345);
});

test('CommandHistory default maxSize boundary (> 200) evicts oldest commands', () => {
  const doc = createDocument();
  const node = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'v0' });
  const history = new CommandHistory(doc);

  for (let i = 1; i <= 205; i++) {
    history.execute(setIdtfCommand(node.id, `v${i}`, `Step ${i}`));
  }
  assert.equal(history.undoCount, 200);
  assert.equal(node.systemIdtf, 'v205');

  let undone = 0;
  while (history.undo()) undone++;
  assert.equal(undone, 200);
  assert.equal(node.systemIdtf, 'v5', 'oldest 5 commands (v1..v5) must have been evicted');
});

test('C1 & m1: CompositeCommand.undo and CommandHistory.undo/redo stay atomic on throw, and rollback continues on secondary errors', () => {
  const doc = createDocument();
  const nodes = Array.from({ length: 7 }, (_, i) =>
    createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: `n${i}` }),
  );
  let failUndoAt3 = true;
  const steps: ScgCommand[] = nodes.map((n, idx) => ({
    label: `step-${idx}`,
    execute(d: ScgDocument): void {
      d.elements.get(n.id)!.systemIdtf = `after${idx}`;
    },
    undo(d: ScgDocument): void {
      if (idx === 3 && failUndoAt3) throw new Error('undo boom at 3');
      d.elements.get(n.id)!.systemIdtf = `n${idx}`;
    },
  }));

  const history = new CommandHistory(doc);
  history.execute(new CompositeCommand('Seven', steps));
  assert.deepEqual(
    nodes.map((n) => n.systemIdtf),
    ['after0', 'after1', 'after2', 'after3', 'after4', 'after5', 'after6'],
  );

  // C1: undo fails at index 3 -> indices 4..6 must be compensated (re-executed) and command must stay on undoStack!
  assert.throws(() => history.undo(), /undo boom at 3/);
  assert.deepEqual(
    nodes.map((n) => n.systemIdtf),
    ['after0', 'after1', 'after2', 'after3', 'after4', 'after5', 'after6'],
  );
  assert.equal(history.undoCount, 1, 'failed undo must not drop command from undoStack');
  assert.equal(history.redoCount, 0);

  // Once transient failure clears, undo succeeds cleanly.
  failUndoAt3 = false;
  assert.equal(history.undo(), true);
  assert.deepEqual(
    nodes.map((n) => n.systemIdtf),
    ['n0', 'n1', 'n2', 'n3', 'n4', 'n5', 'n6'],
  );
  assert.equal(history.undoCount, 0);
  assert.equal(history.redoCount, 1);

  // C1: CommandHistory.redo failure keeps command on redoStack and leaves doc intact.
  const redoDoc = createDocument();
  const rNode = createNode(redoDoc, { scType: ScType.ConstNode.value, systemIdtf: 'init' });
  const rHistory = new CommandHistory(redoDoc);
  let execCount = 0;
  rHistory.execute({
    label: 'FailOnRedo',
    execute(d: ScgDocument): void {
      execCount++;
      if (execCount === 2) throw new Error('redo failed');
      d.elements.get(rNode.id)!.systemIdtf = 'done';
    },
    undo(d: ScgDocument): void {
      d.elements.get(rNode.id)!.systemIdtf = 'init';
    },
  });
  assert.equal(rHistory.undo(), true);
  assert.throws(() => rHistory.redo(), /redo failed/);
  assert.equal(rNode.systemIdtf, 'init');
  assert.equal(rHistory.redoCount, 1, 'failed redo must keep command on redoStack');
  assert.equal(rHistory.undoCount, 0);

  // m1: if a rollback undo throws during CompositeCommand.execute, remaining earlier steps MUST still roll back
  // and the original error must be preserved in AggregateError.
  const rbLog: string[] = [];
  const brokenRollback = new CompositeCommand('BrokenRollback', [
    {
      label: 's0',
      execute() {
        rbLog.push('exec:0');
      },
      undo() {
        rbLog.push('undo:0');
      },
    },
    {
      label: 's1',
      execute() {
        rbLog.push('exec:1');
      },
      undo() {
        rbLog.push('undo:1-throw');
        throw new Error('rollback boom at 1');
      },
    },
    {
      label: 's2',
      execute() {
        throw new Error('primary boom at 2');
      },
      undo() {
        rbLog.push('undo:2');
      },
    },
  ]);
  assert.throws(
    () => brokenRollback.execute(doc),
    (err: unknown) =>
      err instanceof AggregateError &&
      err.errors.length === 2 &&
      err.errors[0] instanceof Error &&
      /primary boom at 2/.test(err.errors[0].message) &&
      err.errors[1] instanceof Error &&
      /rollback boom at 1/.test(err.errors[1].message),
  );
  assert.deepEqual(rbLog, ['exec:0', 'exec:1', 'undo:1-throw', 'undo:0']);

  // m1 symmetric undo path: if compensation execute() throws during CompositeCommand.undo rollback,
  // remaining later steps MUST still be re-executed and both errors surfaced in AggregateError.
  const undoCompLog: string[] = [];
  let compThrow = false;
  const brokenUndoComp = new CompositeCommand('BrokenUndoComp', [
    {
      label: 'u0',
      execute() {
        undoCompLog.push('exec:0');
      },
      undo() {
        undoCompLog.push('undo:0-throw');
        throw new Error('primary undo boom at 0');
      },
    },
    {
      label: 'u1',
      execute() {
        undoCompLog.push(compThrow ? 'reexec:1-throw' : 'exec:1');
        if (compThrow) throw new Error('compensation boom at 1');
      },
      undo() {
        undoCompLog.push('undo:1');
      },
    },
    {
      label: 'u2',
      execute() {
        undoCompLog.push(compThrow ? 'reexec:2' : 'exec:2');
      },
      undo() {
        undoCompLog.push('undo:2');
      },
    },
  ]);
  brokenUndoComp.execute(doc);
  compThrow = true;
  assert.throws(
    () => brokenUndoComp.undo(doc),
    (err: unknown) =>
      err instanceof AggregateError &&
      err.errors.length === 2 &&
      err.errors[0] instanceof Error &&
      /primary undo boom at 0/.test(err.errors[0].message) &&
      err.errors[1] instanceof Error &&
      /compensation boom at 1/.test(err.errors[1].message),
  );
  assert.deepEqual(undoCompLog, [
    'exec:0',
    'exec:1',
    'exec:2',
    'undo:2',
    'undo:1',
    'undo:0-throw',
    'reexec:1-throw',
    'reexec:2',
  ]);
});

test('M2: CommandHistory.execute rolls back command and preserves redoStack when mergeWith throws', () => {
  const doc = createDocument();
  const node = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'v0' });
  const history = new CommandHistory(doc);

  let throwOnMerge = false;
  const makeMergeTrap = (nextVal: string): ScgCommand => {
    let prev = '';
    return {
      label: `Set ${nextVal}`,
      execute(d: ScgDocument): void {
        const el = d.elements.get(node.id)!;
        prev = el.systemIdtf;
        el.systemIdtf = nextVal;
      },
      undo(d: ScgDocument): void {
        d.elements.get(node.id)!.systemIdtf = prev;
      },
      mergeWith(): ScgCommand | null {
        if (throwOnMerge) throw new Error('merge exploded');
        return null;
      },
    };
  };

  history.execute(makeMergeTrap('v1'));
  history.execute(makeMergeTrap('v2'));
  assert.equal(history.undo(), true);
  assert.equal(node.systemIdtf, 'v1');
  assert.equal(history.undoCount, 1);
  assert.equal(history.redoCount, 1);

  throwOnMerge = true;
  assert.throws(() => history.execute(makeMergeTrap('v3')), /merge exploded/);
  assert.equal(node.systemIdtf, 'v1', 'doc must be rolled back when mergeWith throws');
  assert.equal(history.undoCount, 1, 'undoStack must remain unchanged');
  assert.equal(history.redoCount, 1, 'redoStack must not be wiped when mergeWith throws');

  // If rollback command.undo() ALSO throws when mergeWith throws, surface both errors in AggregateError
  // without corrupting undoStack or redoStack.
  assert.throws(
    () =>
      history.execute({
        label: 'Unrollbackable',
        execute(d: ScgDocument): void {
          d.elements.get(node.id)!.systemIdtf = 'v4';
        },
        undo(): void {
          throw new Error('rollback undo boom');
        },
      }),
    (err: unknown) =>
      err instanceof AggregateError &&
      err.errors.length === 2 &&
      err.errors[0] instanceof Error &&
      /merge exploded/.test(err.errors[0].message) &&
      err.errors[1] instanceof Error &&
      /rollback undo boom/.test(err.errors[1].message),
  );
  assert.equal(history.undoCount, 1);
  assert.equal(history.redoCount, 1);
});

test('CommandHistory.invalidateOnConflict clears stacks on mutated, structural, or opaque overlap and keeps disjoint stacks', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'a' });
  const b = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'b' });
  const history = new CommandHistory(doc);

  // Empty stacks -> no-op.
  assert.deepEqual(history.invalidateOnConflict(new Set([a.id])), { cleared: false, conflictIds: [] });

  // Tracked non-structural command affecting `a`.
  const trackedNonStruct: ScgCommand = {
    label: 'Rename a',
    execute() {},
    undo() {},
    getAffectedElementIds: () => [a.id],
  };
  history.execute(trackedNonStruct);

  // Disjoint mutated/referenced ids -> keep stack.
  assert.deepEqual(history.invalidateOnConflict(new Set([b.id]), new Set([a.id])), {
    cleared: false,
    conflictIds: [],
  });
  assert.equal(history.undoCount, 1);

  // Overlapping mutated id -> clear stack and report conflict id.
  assert.deepEqual(history.invalidateOnConflict(new Set([a.id, b.id])), {
    cleared: true,
    conflictIds: [a.id],
  });
  assert.equal(history.undoCount, 0);

  // Structural command affecting `a`: overlapping referencedIds clears stack.
  const trackedStruct: ScgCommand = {
    label: 'Add a',
    execute() {},
    undo() {},
    getAffectedElementIds: () => [a.id],
    getStructuralElementIds: () => [a.id],
  };
  history.execute(trackedStruct);
  history.undo(); // Move to redoStack to also test redoStack scanning.
  assert.deepEqual(history.invalidateOnConflict(new Set(), new Set([a.id])), {
    cleared: true,
    conflictIds: [a.id],
  });
  assert.equal(history.redoCount, 0);

  // Opaque command (no getAffectedElementIds) inside CompositeCommand clears conservatively.
  history.execute(new CompositeCommand('OpaqueWrap', [trackedNonStruct, setIdtfCommand(b.id, 'b2')]));
  assert.deepEqual(history.invalidateOnConflict(new Set(['unrelated'])), {
    cleared: true,
    conflictIds: [],
  });
  assert.equal(history.undoCount, 0);
});

/** Deterministic Mulberry32 PRNG for reproducible property-based fuzzing. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function exactDocSnapshot(doc: ScgDocument): [string, ScgElement][] {
  return [...doc.elements.entries()].map(([id, el]) => [id, cloneElement(el)]);
}

function wouldCreateContourCycle(doc: ScgDocument, contourId: string, candidateParentId: string): boolean {
  let cur = candidateParentId;
  const seen = new Set<string>();
  while (cur !== NO_PARENT && !seen.has(cur)) {
    if (cur === contourId) return true;
    seen.add(cur);
    const parent = doc.elements.get(cur);
    if (parent?.kind !== 'contour') break;
    cur = parent.parentId;
  }
  return false;
}

function pairReaches(doc: ScgDocument, startId: string, targetId: string): boolean {
  const stack = [startId];
  const visited = new Set<string>();
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === targetId) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const el = doc.elements.get(cur);
    if (el?.kind === 'pair') stack.push(el.beginId, el.endId);
  }
  return false;
}

function runHistoryFuzzer(seed: number, withAliases: boolean, steps: number): void {
  const rand = mulberry32(seed);
  const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!;
  const doc = createDocument();
  const history = new CommandHistory(doc, { maxSize: 1000 });
  let nextScAddr = 100;
  let activeMergeKey: string | undefined;

  // Seed initial small graph.
  for (let i = 0; i < 4; i++) {
    const node = buildNode(doc, {
      scType: pick(CANONICAL_NODE_TYPES_010),
      systemIdtf: `seed_${i}`,
      pos: { x: 0.1 + i * 10, y: 0.2 + i * 5 },
    });
    node.scAddr = nextScAddr++;
    history.execute(new AddElementCommand(node));
  }
  history.execute(
    new AddElementCommand(
      buildContour(doc, {
        points: [
          { x: 0, y: 0 },
          { x: 100, y: 0 },
          { x: 100, y: 100 },
        ],
        systemIdtf: 'seed_contour',
      }),
    ),
  );

  const floatDeltas = [0.1, 0.2, 0.3, -0.1, -0.2, 1.5, -2.7];
  const undoBeforeSnapshots: [string, ScgElement][][] = [];
  // Seed commands didn't record snapshots; record per-step snapshots from here on.
  for (let i = 0; i < history.undoCount; i++) undoBeforeSnapshots.push([]);

  for (let step = 0; step < steps; step++) {
    const all = [...doc.elements.values()];
    const nodes = byKind(doc, 'node');
    const pairs = byKind(doc, 'pair');
    const contours = byKind(doc, 'contour');
    const mergeKey = rand() < 0.35 ? (activeMergeKey ?? `mk_${step % 7}`) : undefined;
    activeMergeKey = mergeKey;

    let cmd: ScgCommand | undefined;
    const op = Math.floor(rand() * 14);

    if (op === 0 || nodes.length < 3) {
      const parentId = contours.length > 0 && rand() < 0.5 ? pick(contours).id : NO_PARENT;
      const useAlias = withAliases && nodes.length > 0 && rand() < 0.45;
      const targetCanon = useAlias ? pick(nodes) : undefined;
      const node = buildNode(doc, {
        scType: pick(CANONICAL_NODE_TYPES_010),
        systemIdtf: useAlias && rand() < 0.6 ? '' : `n_${step}`,
        mainIdtfs: rand() < 0.4 ? { lang_ru: `Узел ${step}` } : {},
        parentId,
        pos: { x: 0.1 + Math.floor(rand() * 50), y: 0.2 + Math.floor(rand() * 50) },
        ...(targetCanon !== undefined ? { visualAliasOfId: targetCanon.id } : {}),
      });
      if (!useAlias && rand() < 0.5) node.scAddr = nextScAddr++;
      cmd = new AddElementCommand(node);
    } else if (op === 1 && all.length >= 2) {
      const a = pick(all);
      const b = pick(all);
      const parentId = contours.length > 0 && rand() < 0.4 ? pick(contours).id : NO_PARENT;
      const pair = buildPair(doc, {
        scType: pick(CANONICAL_PAIR_TYPES_010),
        beginId: a.id,
        endId: b.id,
        parentId,
        beginDot: rand() < 0.5 ? 0 : 0.25,
        endDot: rand() < 0.5 ? 0 : 0.75,
        points: rand() < 0.5 ? [{ x: 0.1 + step * 0.1, y: 0.2 }] : [],
      });
      if (rand() < 0.4) pair.scAddr = nextScAddr++;
      cmd = new AddElementCommand(pair);
    } else if (op === 2 && nodes.length > 0) {
      const freeNodes = nodes.filter((n) => busOfNode(doc, n.id) === undefined);
      if (freeNodes.length > 0) {
        const owner = pick(freeNodes);
        cmd = new AddElementCommand(
          buildBus(doc, {
            ownerId: owner.id,
            points: [
              { x: owner.pos.x, y: owner.pos.y },
              { x: owner.pos.x + 20.1, y: owner.pos.y + 30.2 },
            ],
          }),
        );
      }
    } else if (op === 3 && contours.length < 6) {
      const parentId = contours.length > 0 && rand() < 0.5 ? pick(contours).id : NO_PARENT;
      cmd = new AddElementCommand(
        buildContour(doc, {
          points: [
            { x: 0.1, y: 0.2 },
            { x: 50.3, y: 0.2 },
            { x: 50.3, y: 50.1 },
          ],
          parentId,
          systemIdtf: `c_${step}`,
        }),
      );
    } else if (op === 4 && all.length > 0) {
      cmd = new MoveElementCommand(pick(all).id, pick(floatDeltas), pick(floatDeltas), mergeKey);
    } else if (op === 5 && all.length >= 2) {
      const chosen = [pick(all).id, pick(all).id];
      cmd = new MoveElementsCommand(chosen, pick(floatDeltas), pick(floatDeltas), mergeKey);
    } else if (op === 6) {
      const withPts = all.filter((e) => e.kind !== 'node' && e.points.length > 0);
      if (withPts.length > 0) {
        const target = pick(withPts);
        if (target.kind !== 'node') {
          const idx = Math.floor(rand() * target.points.length);
          cmd = new MoveVertexCommand(target.id, idx, pick(floatDeltas), pick(floatDeltas), mergeKey);
        }
      }
    } else if (op === 7 && all.length > 0) {
      const target = pick(all);
      const candidates = [NO_PARENT, ...contours.map((c) => c.id)].filter(
        (pid) => target.kind !== 'contour' || !wouldCreateContourCycle(doc, target.id, pid),
      );
      cmd = new SetParentCommand(target.id, pick(candidates));
    } else if (op === 8 && nodes.length > 0) {
      const target = pick(nodes);
      const isEmpty = rand() < 0.5;
      cmd = new SetContentCommand(
        target.id,
        isEmpty
          ? { kind: 'empty', mimeType: '', fileName: '', visible: true, data: '' }
          : { kind: 'string', mimeType: 'content/term', fileName: '', visible: true, data: `val_${step}` },
        mergeKey,
      );
    } else if (op === 9 && nodes.length > 0) {
      cmd = new SetNodeTypeCommand(pick(nodes).id, pick(CANONICAL_NODE_TYPES_010));
    } else if (op === 10 && pairs.length > 0) {
      const pair = pick(pairs);
      if (rand() < 0.5) {
        cmd = new ReversePairCommand(pair.id);
      } else {
        const validTargets = all.filter((e) => e.id !== pair.id && !pairReaches(doc, e.id, pair.id));
        if (validTargets.length > 0) {
          cmd = new ReconnectPairCommand(pair.id, {
            endId: pick(validTargets).id,
            endDot: rand() < 0.5 ? 0 : 0.5,
          });
        }
      }
    } else if (op === 11 && all.length > 0) {
      const target = pick(all);
      cmd =
        rand() < 0.5
          ? new SetSystemIdtfCommand(target.id, rand() < 0.2 ? '' : `sys_${step}`, mergeKey)
          : new SetMainIdtfCommand(
              target.id,
              rand() < 0.5 ? 'lang_ru' : 'lang_en',
              rand() < 0.3 ? '' : `Имя ${step}`,
              mergeKey,
            );
    } else if (op === 12 && all.length > 4) {
      const countToDelete = Math.min(all.length - 2, 1 + Math.floor(rand() * 2));
      const ids: string[] = [];
      for (let i = 0; i < countToDelete; i++) ids.push(pick(all).id);
      cmd = createDeleteCommand(doc, ids, { deleteContourChildren: rand() < 0.5 });
    } else if (op === 13 && all.length > 0) {
      const layout = captureLayoutState(doc);
      for (const pos of layout.nodePositions.values()) {
        pos.x += 0.1;
        pos.y -= 0.2;
      }
      cmd = new ApplyLayoutCommand(layout);
    }

    if (cmd === undefined) {
      const target = pick(all);
      cmd =
        target.kind === 'pair'
          ? new SetPairTypeCommand(target.id, pick(CANONICAL_PAIR_TYPES_010))
          : target.kind === 'contour'
            ? new SetPointsCommand(
                target.id,
                [
                  { x: 1.1, y: 2.2 },
                  { x: 40.3, y: 2.2 },
                  { x: 40.3, y: 40.4 },
                ],
                mergeKey,
              )
            : new MoveElementCommand(target.id, 0.1, 0.2, mergeKey);
    }

    const prevUndoCount = history.undoCount;
    const before = exactDocSnapshot(doc);
    history.execute(cmd);
    const coalesced = history.undoCount === prevUndoCount;
    const after = exactDocSnapshot(doc);
    if (!coalesced) {
      undoBeforeSnapshots.push(before);
    }

    assert.deepEqual(
      validateDocument(doc),
      [],
      `seed=${seed} aliases=${withAliases} step=${step} (${cmd.label}) produced invalid doc`,
    );

    const expectedBefore = undoBeforeSnapshots[undoBeforeSnapshots.length - 1]!;
    if (expectedBefore.length > 0 || !coalesced) {
      assert.equal(history.undo(), true);
      assert.deepEqual(
        validateDocument(doc),
        [],
        `seed=${seed} aliases=${withAliases} step=${step} undo produced invalid doc`,
      );
      assert.deepEqual(
        exactDocSnapshot(doc),
        expectedBefore,
        `seed=${seed} aliases=${withAliases} step=${step} (${cmd.label}, coalesced=${coalesced}) undo snapshot/order mismatch`,
      );
      assert.equal(history.redo(), true);
      assert.deepEqual(
        validateDocument(doc),
        [],
        `seed=${seed} aliases=${withAliases} step=${step} redo produced invalid doc`,
      );
      assert.deepEqual(
        exactDocSnapshot(doc),
        after,
        `seed=${seed} aliases=${withAliases} step=${step} (${cmd.label}, coalesced=${coalesced}) redo snapshot/order mismatch`,
      );
    }
  }

  // Unwind entire history stack, verifying validity at every step, then redo all the way back.
  const finalSnapshot = exactDocSnapshot(doc);
  let undoneCount = 0;
  while (history.undo()) {
    undoneCount++;
    assert.deepEqual(validateDocument(doc), [], `seed=${seed} unwind step ${undoneCount} invalid`);
  }
  assert.equal(doc.elements.size, 0, 'unwinding all commands must return to empty document');

  let redoneCount = 0;
  while (history.redo()) {
    redoneCount++;
    assert.deepEqual(validateDocument(doc), [], `seed=${seed} rewind step ${redoneCount} invalid`);
  }
  assert.equal(redoneCount, undoneCount);
  assert.deepEqual(exactDocSnapshot(doc), finalSnapshot, `seed=${seed} full unwind+redo must match final snapshot`);
}

test('600-step deterministic property fuzzer (without aliases, seed 2026) preserves validity, bit-exact floats, and Map order', () => {
  runHistoryFuzzer(2026, false, 600);
});

test('600-step deterministic property fuzzer (with visualAliasOfId clones, seed 9001) preserves validity, bit-exact floats, and Map order', () => {
  runHistoryFuzzer(9001, true, 600);
});
