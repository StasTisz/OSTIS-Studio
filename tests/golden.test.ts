/*
 * Characterization tests for the two largest pure modules — the SCs reader and the SCg
 * auto-layout. They pin the exact output on every real KBE sample so the modules can be
 * restructured without silently changing behaviour.
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NO_PARENT } from '../src/core/document.ts';
import { getDisplayIdtf, type Point, type ScgDocument } from '../src/core/model.ts';
import { buildSceneGeometry, pointInPolygon } from '../src/rendering/geometry.ts';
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
    assert.equal(scs2.text, scs1.text, `${name}: strict idempotency scs1.text === scs2.text`);
    checkGolden(`scs-roundtrip-${name}.scs`, scs2.text);
  }
});

test('idempotency: all 18 real repository samples converge cleanly (w2 === w3) with valid SCs', () => {
  const dirs = ['../standards/gwf-samples', '../src/app/samples', '../standards/metasystem-samples'];
  let checked = 0;
  for (const relDir of dirs) {
    const absDir = fileURLToPath(new URL(relDir, import.meta.url));
    for (const name of readdirSync(absDir).sort()) {
      if (name === 'kr_variant_100_syntax_error.scs') continue;
      const absPath = `${absDir}/${name}`;
      let doc: ScgDocument;
      if (name.endsWith('.gwf')) {
        doc = readGwf(new Uint8Array(readFileSync(absPath))).document;
      } else if (name.endsWith('.scs')) {
        doc = readScs(readFileSync(absPath, 'utf8')).document;
      } else {
        continue;
      }
      const w1 = writeScs(doc);
      assertValidScs(w1.text);
      const w2 = writeScs(readScs(w1.text).document);
      assertValidScs(w2.text);
      const w3 = writeScs(readScs(w2.text).document);
      assertValidScs(w3.text);
      assert.equal(w2.text, w3.text, `${relDir}/${name}: expected w2 === w3`);
      checked++;
    }
  }
  assert.equal(checked, 18, 'expected all 18 valid repository samples');
});

function assertLayoutGeometricInvariants(doc: ScgDocument, label: string): void {
  const geom = buildSceneGeometry(doc);
  if (doc.elements.size > 0) {
    assert.ok(geom.bounds !== null, `${label}: non-empty layout must have scene bounds`);
    assert.ok(
      Number.isFinite(geom.bounds.minX) &&
        Number.isFinite(geom.bounds.maxX) &&
        Number.isFinite(geom.bounds.minY) &&
        Number.isFinite(geom.bounds.maxY),
      `${label}: scene bounds must be finite`,
    );
  }

  for (const el of doc.elements.values()) {
    if (el.kind === 'node') {
      assert.ok(Number.isFinite(el.pos.x) && Number.isFinite(el.pos.y), `${label}: node ${el.id} must be finite`);
      if (el.parentId !== NO_PARENT) {
        const contour = doc.elements.get(el.parentId);
        if (contour?.kind === 'contour') {
          assert.equal(
            pointInPolygon(contour.points, el.pos),
            true,
            `${label}: node ${el.id} must lie inside its parent contour ${contour.id}`,
          );
        }
      }
    } else if (el.kind === 'contour') {
      assert.ok(el.points.length >= 3, `${label}: contour ${el.id} must have >= 3 points`);
      for (const pt of el.points) {
        assert.ok(Number.isFinite(pt.x) && Number.isFinite(pt.y), `${label}: contour ${el.id} point must be finite`);
      }
    } else if (el.kind === 'bus') {
      assert.ok(el.points.length >= 2, `${label}: bus ${el.id} must have >= 2 points`);
      for (const pt of el.points) {
        assert.ok(Number.isFinite(pt.x) && Number.isFinite(pt.y), `${label}: bus ${el.id} point must be finite`);
      }
      const owner = doc.elements.get(el.ownerId);
      if (owner?.kind === 'node') {
        assert.ok(
          Math.hypot(el.points[0]!.x - owner.pos.x, el.points[0]!.y - owner.pos.y) < 1e-3,
          `${label}: bus ${el.id} must start on owner node ${owner.id}`,
        );
      }
    } else {
      assert.ok(Number.isFinite(el.beginDot) && Number.isFinite(el.endDot), `${label}: pair ${el.id} dots finite`);
      for (const pt of el.points) {
        assert.ok(Number.isFinite(pt.x) && Number.isFinite(pt.y), `${label}: pair ${el.id} bend point must be finite`);
      }
    }
  }
}

test('golden: auto-layout coordinates and geometric invariants of every real sample', () => {
  for (const name of sampleNames()) {
    const doc = readGwf(loadSample(name)).document;
    layoutScgDocument(doc);
    assertLayoutGeometricInvariants(doc, `layout-${name}`);
    checkGolden(`layout-${name}.txt`, layoutDump(doc));
  }
});

test('golden: auto-layout coordinates and geometric invariants of a nested SCs import (contours, attributes, links)', () => {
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
  assertLayoutGeometricInvariants(document, 'layout-nested-scs');
  checkGolden('layout-nested-scs.txt', layoutDump(document));
});
