import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AddElementCommand,
  MoveElementCommand,
  SetMainIdtfCommand,
  buildNode,
  buildPair,
} from '../src/core/commands.ts';
import { validateDocument } from '../src/core/document.ts';
import { CommandHistory, cloneElement } from '../src/core/history.ts';
import { getDisplayIdtf, type ScgElement } from '../src/core/model.ts';
import { ScType } from '../src/core/types.ts';
import { readGwf } from '../src/serialization/gwf/read.ts';
import { writeGwf } from '../src/serialization/gwf/write.ts';
import { writeScs } from '../src/serialization/scs/write.ts';
import { loadSample } from './helpers/samples.ts';
import { assertValidScs } from './helpers/scsCheck.ts';

function snapshotElements(elements: Map<string, ScgElement>): [string, ScgElement][] {
  return [...elements.entries()]
    .sort(([idA], [idB]) => idA.localeCompare(idB))
    .map(([id, element]) => [id, cloneElement(element)]);
}

test('full headless pipeline: GWF → edits with undo/redo → SCs + GWF round-trip', () => {
  const { document } = readGwf(loadSample('sun_system.gwf'));
  const originalElements = snapshotElements(document.elements);
  const solarSystemBus = [...document.elements.values()].find((el) => el.kind === 'bus');
  assert.ok(solarSystemBus, 'sun_system.gwf has a bus on Solar System');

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

  history.execute(new MoveElementCommand(jupiter.id, 10, -5, 'drag-1'));
  history.execute(new MoveElementCommand(jupiter.id, 15, 20, 'drag-1'));
  history.execute(new SetMainIdtfCommand(jupiter.id, 'lang_ru', 'Юпитер (планета)'));

  assert.deepEqual(validateDocument(document), []);

  const scsAfterEdit = writeScs(document);
  assertValidScs(scsAfterEdit.text);
  assert.deepEqual(scsAfterEdit.warnings, []);
  assert.ok(scsAfterEdit.text.includes('nrel_main_idtf: [Юпитер (планета)] (* <- lang_ru;; *);;'));
  assert.equal((scsAfterEdit.text.match(/\.\.node_(?:[1-8]|10)\b/g) ?? []).length >= 9, true);

  const reloaded = readGwf(writeGwf(document)).document;
  const reloadedJupiter = reloaded.elements.get(jupiter.id);
  assert.ok(reloadedJupiter);
  assert.equal(getDisplayIdtf(reloadedJupiter), 'Юпитер (планета)');
  assert.equal(reloaded.elements.get(arc.id)?.kind, 'pair');
  assert.deepEqual(validateDocument(reloaded), []);

  // Undo everything back to the original sun_system.gwf state.
  while (history.canUndo()) {
    assert.equal(history.undo(), true);
  }
  assert.deepEqual(snapshotElements(document.elements), originalElements);
  const scsRestored = writeScs(document);
  assertValidScs(scsRestored.text);
  assert.equal(scsRestored.text.includes('Юпитер'), false);

  // Redo everything back to the edited state.
  while (history.canRedo()) {
    assert.equal(history.redo(), true);
  }
  assert.equal(document.elements.get(jupiter.id)?.mainIdtfs['lang_ru'], 'Юпитер (планета)');
  assert.deepEqual(document.elements.get(jupiter.id)?.kind === 'node' ? document.elements.get(jupiter.id) : null, {
    ...jupiter,
    mainIdtfs: { lang_ru: 'Юпитер (планета)' },
    pos: { x: 425, y: 265 },
  });
  assert.ok(writeScs(document).text.includes('Юпитер (планета)'));
});
