/*
 * Characterization tests for the two largest pure modules — the SCs reader and the SCg
 * auto-layout. They pin the exact output on every real KBE sample so the modules can be
 * restructured without silently changing behaviour.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getDisplayIdtf, type Point, type ScgDocument } from '../src/core/model.ts';
import { layoutScgDocument } from '../src/rendering/layout/index.ts';
import { readGwf } from '../src/serialization/gwf/read.ts';
import { readScs } from '../src/serialization/scs/read.ts';
import { writeScs } from '../src/serialization/scs/write.ts';
import { checkGolden } from './helpers/golden.ts';
import { loadSample, sampleNames } from './helpers/samples.ts';
import { assertValidScs } from './helpers/scsCheck.ts';

const fmt = (n: number): string => String(n);
const fmtPoint = (p: Point): string => `(${fmt(p.x)},${fmt(p.y)})`;
const fmtPoints = (points: readonly Point[]): string => `[${points.map(fmtPoint).join(' ')}]`;

/** Textual, order-preserving dump of every geometric property of a document. */
export function layoutDump(doc: ScgDocument): string {
  const lines: string[] = [];
  for (const el of doc.elements.values()) {
    const head = `${el.id} ${el.kind} idtf=${JSON.stringify(getDisplayIdtf(el))} parent=${el.parentId}`;
    switch (el.kind) {
      case 'node':
        lines.push(`${head} pos=${fmtPoint(el.pos)}`);
        break;
      case 'pair':
        lines.push(
          `${head} begin=${el.beginId} end=${el.endId} dots=(${fmt(el.beginDot)},${fmt(el.endDot)}) points=${fmtPoints(el.points)}`,
        );
        break;
      case 'bus':
        lines.push(`${head} owner=${el.ownerId} points=${fmtPoints(el.points)}`);
        break;
      case 'contour':
        lines.push(`${head} points=${fmtPoints(el.points)}`);
        break;
    }
  }
  return `${lines.join('\n')}\n`;
}

test('golden: every real sample exports to SCs, re-imports and exports again to the same text', () => {
  for (const name of sampleNames()) {
    const gwfDoc = readGwf(loadSample(name)).document;
    const scs1 = writeScs(gwfDoc);
    assertValidScs(scs1.text);
    const imported = readScs(scs1.text);
    assert.deepEqual(imported.warnings, [], `${name}: import warnings`);
    const scs2 = writeScs(imported.document);
    assertValidScs(scs2.text);
    checkGolden(`scs-roundtrip-${name}.scs`, scs2.text);
  }
});

test('golden: auto-layout coordinates of every real sample', () => {
  for (const name of sampleNames()) {
    const doc = readGwf(loadSample(name)).document;
    layoutScgDocument(doc);
    checkGolden(`layout-${name}.txt`, layoutDump(doc));
  }
});

test('golden: auto-layout coordinates of a nested SCs import (contours, attributes, links)', () => {
  const src = `
    sc_node_structure -> c_main;;
    c_main = [*
      sc_node_class -> a; b; c;;
      a => nrel_rel: b;;
      a -> b;;
      b _=> nrel_self:: b;;
      a => nrel_main_idtf: [Node A] (* <- lang_ru;; *);;
      { x; y; z } -> set_holder;;
      < v1; v2; v3 > -> vec_holder;;
      @p = (a -> ...);;
      container -> rrel_item: @p;;
      inner = [*
        concept_deep_1 -> concept_deep_2 (* -> rrel_x:: concept_deep_3;; *);;
        concept_deep_2 => nrel_main_idtf: [Deep] (* <- lang_ru;; *);;
      *];;
    *];;
    d -> e;;
    d -> f;;
    e -> f;;
    sc_node -> lonely_node;;
  `;
  const { document, warnings } = readScs(src);
  assert.deepEqual(warnings, []);
  layoutScgDocument(document);
  checkGolden('layout-nested-scs.txt', layoutDump(document));
});
