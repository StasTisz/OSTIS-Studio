import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ScType } from '../src/core/types.ts';
import { readGwf } from '../src/serialization/gwf/read.ts';
import { writeScs } from '../src/serialization/scs/write.ts';
import { assertValidScs } from './helpers/scsCheck.ts';
import { loadSample, sampleNames } from './helpers/samples.ts';

test('every real KBE sample exports to SCs that passes the grammar checker', () => {
  for (const name of sampleNames()) {
    const { document } = readGwf(loadSample(name));
    const { text } = writeScs(document);
    assertValidScs(text);
  }
});

test('sun_system.gwf: a clean export with 8 arcs and all 9 Russian names', () => {
  const { document } = readGwf(loadSample('sun_system.gwf'));
  const result = writeScs(document);
  assert.deepEqual(result.warnings, []);
  assertValidScs(result.text);
  assert.match(
    result.text,
    /\.\.node_9[\s\S]*->\n {4}\.\.node_1;\n[\s\S]*\.\.node_8;;/,
    'grouped target list for 8 bodies',
  );
  for (const name of [
    'Солнечная система',
    'Солнце',
    'Меркурий',
    'Венера',
    'Земля',
    'Луна',
    'Марс',
    'Фобос',
    'Деймос',
  ]) {
    assert.ok(result.text.includes(`nrel_main_idtf: [${name}] (* <- lang_ru;; *)`), name);
  }
});

test('mercury.gwf and venus.gwf: sc-links and folded attribute arcs without @pair_N clutter', () => {
  for (const name of ['mercury.gwf', 'venus.gwf']) {
    const { document } = readGwf(loadSample(name));
    const result = writeScs(document);
    assert.deepEqual(result.warnings, [], name);
    assertValidScs(result.text);
    assert.equal((result.text.match(/\[[^\]]+\]/g) ?? []).length >= 8, true, `${name}: sc-links preserved`);
    assert.doesNotMatch(result.text, /@pair_\d+/, `${name}: simple attribute arcs fold into level-4 syntax`);
    assert.match(result.text, /\{[\s\S]*\}/, `${name}: anonymous tuple sets inline cleanly`);
    assert.match(result.text, /nrel_main_idtf:/, `${name}: main idtf arcs fold directly into predicates`);
  }
});

/** Predicate/pair lines excluding node/link assignments, type decls, and main_idtf blocks. */
function pairSentences(text: string): string[] {
  return text
    .split('\n')
    .filter((line) => line.endsWith(';;') || line.endsWith(';'))
    .filter((line) => !line.includes(' = ') && !line.includes(' <- ') && !line.includes('=> nrel_main_idtf:'));
}

test('test2.gwf: all 19 pair types are exported, and only the expected warnings appear', () => {
  const { document } = readGwf(loadSample('test2.gwf'));
  const result = writeScs(document);
  assertValidScs(result.text);

  // All 17 distinct connectors appear in pair sentences; the two temporal fuzzy arcs are
  // downgraded onto '/>' and '_/>' and reported separately.
  const connectors = [
    '->',
    '_->',
    '-|>',
    '_-|>',
    '/>',
    '_/>',
    '..>',
    '_..>',
    '..|>',
    '_..|>',
    '<=>',
    '_<=>',
    '=>',
    '_=>',
    '?.?>',
    '?=>',
    '?<=>',
  ];
  const sentences = pairSentences(result.text);
  for (const connector of connectors) {
    assert.ok(
      sentences.some((line) => line.includes(` ${connector} `)),
      `connector "${connector}" is missing`,
    );
  }

  const notDefineNodes = [...document.elements.values()].filter(
    (element) => element.kind === 'node' && element.scType === ScType.Node.value,
  ).length;
  assert.equal(result.warnings.filter((warning) => /temporal fuzzy arc/.test(warning)).length, 2);
  assert.equal(result.warnings.filter((warning) => /unspecified constancy/.test(warning)).length, notDefineNodes);
  assert.equal(result.warnings.length, 2 + notDefineNodes, 'no other warnings');
});

test('test1.gwf: the fragment with dangling contour references exports with exact expected warnings and stays valid', () => {
  const { document } = readGwf(loadSample('test1.gwf'));
  const result = writeScs(document);
  assertValidScs(result.text);

  const missingContour = result.warnings.filter((warning) =>
    /missing parent contour "71050772", moved to top level/.test(warning),
  );
  const binaryContent = result.warnings.filter((warning) =>
    /Binary content embedded as base64 text in sc-link/.test(warning),
  );
  const linkTypeConflict = result.warnings.filter((warning) =>
    /sc-link cannot also have node type "sc_node_superclass"/.test(warning),
  );

  assert.ok(missingContour.length > 0);
  assert.equal(binaryContent.length, 1);
  assert.equal(linkTypeConflict.length, 3);
  assert.equal(
    result.warnings.length,
    missingContour.length + binaryContent.length + linkTypeConflict.length,
    `unexpected warnings: ${result.warnings.filter((w) => !missingContour.includes(w) && !binaryContent.includes(w) && !linkTypeConflict.includes(w)).join(' | ')}`,
  );
});

test('assertValidScs rejects malformed or invalid SCs 0.10 inputs', () => {
  const invalidCases: [string, string][] = [
    ['cyrillic outside [...]', 'Солнце <- sc_node;;\n'],
    ['absent -/> connector', 'a -/> b;;\n'],
    ['absent ~/> connector', 'a ~/> b;;\n'],
    ['deprecated <> connector', 'a <> b;;\n'],
    ['alias used before declaration', '@pair_1 => b;;\n'],
    ['alias declared mid-sentence', 'a -> @pair_1 = (a -> b);;\n'],
    ['unescaped [* inside content', 'a = [*hello];;\n'],
    ['unescaped [ inside content', 'a = [he[llo];;\n'],
    ['invalid escape sequence in content', 'a = [he\\nllo];;\n'],
    ['unclosed contour', 'c = [*\n  a <- sc_node;;\n'],
    ['extra contour close', 'a <- sc_node;;\n*];;\n'],
    ['missing trailing ;;', 'a <- sc_node'],
    ['content attached to identifier', 'foo[bar] <- sc_node;;\n'],
    ['space between _ and [*', 'a = _ [*bar];;\n'],
    ['empty sentence', ';;\n'],
    ['bare identifier without connector', 'a;;\n'],
    ['missing target after connector', 'a -> ;;\n'],
    ['missing rhs after assign', 'a = ;;\n'],
    ['missing target after attribute', 'a -> rrel_1: ;;\n'],
    ['internal sentence block on sentence subject (M9)', 'a (* <- b;; *) -> c;;\n'],
    ['empty url literal (C8)', 'a = "";;\n'],
    ['schemeless url literal (C8)', 'a = "plain";;\n'],
    ['trailing backslash url literal (C4)', 'a = "file://C:\\dir\\";; b = "https://x";;\n'],
    ['underscore-only system identifier (C7)', 'sc_node -> __;;\n'],
    ['conflicting sc_node_* declarations (C9)', 'dup <- sc_node_class;; dup <- sc_node_tuple;;\n'],
    ['reserved keynode in attr position (C12)', 'a -> sc_node_class: b;;\n'],
    ['second connector without ;', 'a -> b -> c;;\n'],
    ['connector after internal block without ;', 'a -> b (* <- c;; *) -> d;;\n'],
    ['connector after assignment', 'a = [foo] -> b;;\n'],
    ['assignment after connector', 'a -> b = [foo];;\n'],
    ['attributed arc from type keynode (C12)', 'sc_node_tuple -> rrel_1: elem;;\n'],
    ['type declaration inside connector expression (M12)', '@p = (sc_node_class -> x);;\nr -> @p;;\n'],
    ['consecutive connectors', 'a -> -> b;;\n'],
    ['empty internal sentence block', 'a => nrel_main_idtf: [x] (* *);;\n'],
    ['unclosed internal sentence block', 'a => nrel_main_idtf: [x] (* <- lang_ru;;\n'],
    ['trailing semicolon before double semicolon', 'a -> b; ;;\n'],
    ['semicolon inside parentheses', '@p = (a -> b; c);;\n'],
    ['empty set', 'a -> { };;\n'],
    ['unclosed set', 'a -> { b; c;;\n'],
    ['double semicolon inside set', 'a -> { b;; c };;\n'],
  ];
  for (const [label, sample] of invalidCases) {
    assert.throws(
      () => assertValidScs(sample),
      (err: unknown) =>
        err instanceof assert.AssertionError &&
        /(\(line \d+, column \d+\)|end of the file|last meaningful token must be ";;")/i.test(err.message),
      `${label} should fail assertValidScs with an AssertionError describing the syntax violation`,
    );
  }
  // Valid scs.g4:51 construct with whitespace between `_` and `[...]` (C10)
  assert.doesNotThrow(() => assertValidScs('a = _ [bar];;\n'));
});
