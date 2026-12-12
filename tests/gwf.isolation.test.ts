import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { byKind, createDocument, createNode, createPair } from '../src/core/document.ts';
import {
  clearInferredScType,
  clearLegacyFormatHints,
  getEffectiveScType,
  getInferredScType,
  hasInferredScType,
  hasLegacyTypeHint,
  restoreLegacyFormatHints,
  setInferredScType,
} from '../src/core/model.ts';
import { ScType } from '../src/core/types.ts';
import { GWF_IDTF_POS_KEY, GWF_LEGACY_TYPE_KEY, isLegacyTemporalFuzzyPair } from '../src/serialization/gwf/format.ts';
import { readGwf } from '../src/serialization/gwf/read.ts';
import { writeGwf, writeGwfWithWarnings } from '../src/serialization/gwf/write.ts';
import { UTF_8 } from '../src/serialization/text/encoding.ts';

function collectSourceFiles(dir: string): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(full));
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

test('GWF round-trips legacy material nodes, idtf_pos, and fuz/temp arcs via boundary metadata without leaking XML attrs or core fields', () => {
  const xml = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<GWF version="2.0"><staticSector>',
    '<node type="node/const/material" idtf="m1" shapeColor="0" id="1" parent="0" x="10" y="10" haveBus="false" idtf_pos="3"><content type="0" mime_type="" content_visibility="true" file_name=""/></node>',
    '<node type="node/var/material" idtf="_m2" shapeColor="0" id="2" parent="0" x="100" y="10" haveBus="false" idtf_pos="0"><content type="0" mime_type="" content_visibility="true" file_name=""/></node>',
    '<arc type="arc/const/fuz/temp" idtf="" shapeColor="0" id="3" parent="0" id_b="1" id_e="2" b_x="10" b_y="10" e_x="100" e_y="10" dotBBalance="0" dotEBalance="0"><points/></arc>',
    '<arc type="arc/var/fuz/temp" idtf="" shapeColor="0" id="4" parent="0" id_b="2" id_e="1" b_x="100" b_y="10" e_x="10" e_y="10" dotBBalance="0" dotEBalance="0"><points/></arc>',
    '</staticSector></GWF>',
  ].join('');

  const { document, warnings } = readGwf(UTF_8.encode(xml));
  assert.equal(warnings.filter((w) => /temporal fuzzy/i.test(w)).length, 2);

  const nodes = byKind(document, 'node');
  assert.equal(nodes[0]?.scType, ScType.ConstNodeMaterial.value);
  assert.equal(nodes[0]?.extra?.[GWF_IDTF_POS_KEY], '3');
  assert.equal(nodes[1]?.scType, ScType.VarNodeMaterial.value);
  assert.equal(nodes[1]?.extra, undefined);
  assert.equal('idtfPos' in nodes[0]!, false);

  const pairs = byKind(document, 'pair');
  assert.equal(pairs[0]?.scType, ScType.ConstFuzArc.value);
  assert.equal(isLegacyTemporalFuzzyPair(pairs[0]!), true);
  assert.equal(pairs[0]?.extra?.[GWF_LEGACY_TYPE_KEY], 'arc/const/fuz/temp');
  assert.equal('legacyTemporalFuzzy' in pairs[0]!, false);
  assert.equal(pairs[1]?.scType, ScType.VarFuzArc.value);
  assert.equal(isLegacyTemporalFuzzyPair(pairs[1]!), true);
  assert.equal(pairs[1]?.extra?.[GWF_LEGACY_TYPE_KEY], 'arc/var/fuz/temp');

  const exportedXml = UTF_8.decode(writeGwf(document));
  assert.match(exportedXml, /type="node\/const\/material"/);
  assert.match(exportedXml, /idtf_pos="3"/);
  assert.match(exportedXml, /type="node\/var\/material"/);
  assert.match(exportedXml, /type="arc\/const\/fuz\/temp"/);
  assert.match(exportedXml, /type="arc\/var\/fuz\/temp"/);
  assert.doesNotMatch(exportedXml, /\bgwf:/);

  const cleanDoc = createDocument();
  assert.equal(cleanDoc.gwf, undefined);
  const cleanNode = createNode(cleanDoc, { scType: ScType.ConstNode.value });
  const cleanPair = createPair(cleanDoc, {
    scType: ScType.ConstPermPosArc.value,
    beginId: cleanNode.id,
    endId: cleanNode.id,
  });
  assert.equal('idtfPos' in cleanNode, false);
  assert.equal('legacyTemporalFuzzy' in cleanPair, false);
});

test('writeGwfWithWarnings reports downgrade warnings for OSTIS 0.10 actual/inactual and partial arcs', () => {
  const doc = createDocument();
  const a = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'a', pos: { x: 0, y: 0 } });
  const b = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'b', pos: { x: 100, y: 0 } });
  createPair(doc, { scType: ScType.ConstActualTempPosArc.value, beginId: a.id, endId: b.id });
  createPair(doc, { scType: ScType.VarInactualTempNegArc.value, beginId: a.id, endId: b.id });
  createPair(doc, { scType: ScType.PosArc.value, beginId: a.id, endId: b.id });

  const { bytes, warnings } = writeGwfWithWarnings(doc);
  const xml = UTF_8.decode(bytes);
  assert.match(xml, /type="arc\/const\/pos\/temp"/);
  assert.match(xml, /type="arc\/var\/neg\/temp"/);
  assert.match(xml, /type="arc\/-\/-"/);

  assert.equal(warnings.length, 3);
  assert.match(warnings[0] ?? '', /actual/);
  assert.match(warnings[1] ?? '', /inactual/);
  assert.match(warnings[2] ?? '', /Partial 0\.10 arc/);
});

test('architectural boundary: nothing in src/ outside src/serialization/gwf/ imports gwf/types.ts', () => {
  const srcRoot = path.resolve(import.meta.dirname, '../src');
  const gwfDir = path.join(srcRoot, 'serialization', 'gwf') + path.sep;
  const importPattern = /\b(?:import|export)\b[^;]*['"][^'"]*gwf\/types(?:\.ts)?['"]/;

  const offenders: string[] = [];
  for (const file of collectSourceFiles(srcRoot)) {
    if (file.startsWith(gwfDir)) continue;
    const text = fs.readFileSync(file, 'utf8');
    if (importPattern.test(text)) {
      offenders.push(path.relative(srcRoot, file));
    }
  }
  assert.deepEqual(offenders, []);
});

test('architectural boundary: encoding.ts has zero core imports and src/core/ has zero GWF_LEGACY_TYPE_KEY references', () => {
  const srcRoot = path.resolve(import.meta.dirname, '../src');
  const encodingSrc = fs.readFileSync(path.join(srcRoot, 'serialization', 'text', 'encoding.ts'), 'utf8');
  assert.doesNotMatch(encodingSrc, /from\s+['"][^'"]*core\//);

  const coreFiles = collectSourceFiles(path.join(srcRoot, 'core'));
  for (const file of coreFiles) {
    const text = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /\bGWF_LEGACY_TYPE_KEY\b/, path.relative(srcRoot, file));
    assert.doesNotMatch(text, /'gwf:legacyType'/, path.relative(srcRoot, file));
    assert.doesNotMatch(text, /\bByteEncodingName\b/, path.relative(srcRoot, file));
  }
  const semanticCmdSrc = fs.readFileSync(path.join(srcRoot, 'core', 'commands', 'semanticCommands.ts'), 'utf8');
  assert.doesNotMatch(semanticCmdSrc, /\bgwf\b/i);
});

test('core domain helpers encapsulate inferredScType and opaque legacy format hints cleanly', () => {
  const doc = createDocument();
  const node = createNode(doc, { scType: ScType.ConstNode.value });
  assert.equal(hasInferredScType(node), false);
  assert.equal(getInferredScType(node), undefined);
  assert.equal(getEffectiveScType(node), ScType.ConstNode.value);

  setInferredScType(node, ScType.ConstNodeClass.value);
  assert.equal(hasInferredScType(node), true);
  assert.equal(getEffectiveScType(node), ScType.ConstNodeClass.value);

  const cleared = clearInferredScType(node);
  assert.equal(cleared, ScType.ConstNodeClass.value);
  assert.equal(hasInferredScType(node), false);
  assert.equal(getEffectiveScType(node), ScType.ConstNode.value);

  const pair = createPair(doc, {
    scType: ScType.ConstFuzArc.value,
    beginId: node.id,
    endId: node.id,
    extra: { [GWF_LEGACY_TYPE_KEY]: 'arc/const/fuz/temp', customAttr: 'keep' },
  });
  assert.equal(hasLegacyTypeHint(pair), true);
  const removed = clearLegacyFormatHints(pair);
  assert.deepEqual(removed, { [GWF_LEGACY_TYPE_KEY]: 'arc/const/fuz/temp' });
  assert.equal(hasLegacyTypeHint(pair), false);
  assert.deepEqual(pair.extra, { customAttr: 'keep' });

  restoreLegacyFormatHints(pair, removed);
  assert.equal(hasLegacyTypeHint(pair), true);
  assert.deepEqual(pair.extra, { customAttr: 'keep', [GWF_LEGACY_TYPE_KEY]: 'arc/const/fuz/temp' });
});
