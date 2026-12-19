import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SPEC_GLYPH_MAP } from '../src/app/specGlyphs.ts';
import {
  extractGlyphIds,
  extractScsCodeBlocks,
  parseInlineMarkdown,
  parseSpecMarkdown,
  slugifyHeading,
  splitTableRowCells,
} from '../src/app/specMarkdown.ts';
import { validateDocument } from '../src/core/document.ts';
import { ScsParseError } from '../src/serialization/scs/error.ts';
import { readScs } from '../src/serialization/scs/read.ts';
import { writeScs } from '../src/serialization/scs/write.ts';
import { assertValidScs } from './helpers/scsCheck.ts';

test('parseSpecMarkdown handles headings, lists, blockquotes, tables with backtick pipes, glyphs, and code flags', () => {
  const sample = `
# Заголовок 1

## Раздел А

> Примечание с **жирным**, \`кодом\` и [ссылкой](https://github.com/ostis-ai/sc-machine).

- Пункт один
- Пункт два

1. Шаг 1
2. Шаг 2

| Вид | Прямой | Обратный | С экраном |
| --- | --- | --- | --- |
| ![Негативный](glyphs/pair_const_perm_neg.svg) | \`-|>\` | \`<|-\` | \`a \\| b\` |

## Раздел А

\`\`\`scs
sc_node -> a; b;;
a -> b;;
\`\`\`

\`\`\`scs invalid
a (* *);;
\`\`\`
`;

  const parsed = parseSpecMarkdown(sample);
  assert.deepEqual(
    parsed.headings.map((h) => ({ level: h.level, slug: h.slug })),
    [
      { level: 1, slug: 'заголовок-1' },
      { level: 2, slug: 'раздел-а' },
      { level: 2, slug: 'раздел-а-2' },
    ],
  );

  const table = parsed.blocks.find((b) => b.kind === 'table');
  assert.ok(table !== undefined && table.kind === 'table');
  assert.equal(table.headers.length, 4);
  assert.equal(table.rows.length, 1);
  assert.deepEqual(table.rows[0]![0], [{ kind: 'glyph', glyphId: 'pair_const_perm_neg', alt: 'Негативный' }]);
  assert.deepEqual(table.rows[0]![1], [{ kind: 'code', value: '-|>' }]);
  assert.deepEqual(table.rows[0]![2], [{ kind: 'code', value: '<|-' }]);
  assert.deepEqual(table.rows[0]![3], [{ kind: 'code', value: 'a | b' }]);

  const lists = parsed.blocks.filter((b) => b.kind === 'list');
  assert.equal(lists.length, 2);
  assert.equal(lists[0]!.kind === 'list' && lists[0]!.ordered, false);
  assert.equal(lists[1]!.kind === 'list' && lists[1]!.ordered, true);

  assert.deepEqual(extractGlyphIds(parsed), ['pair_const_perm_neg']);

  const scsBlocks = extractScsCodeBlocks(parsed);
  assert.equal(scsBlocks.length, 2);
  assert.equal(scsBlocks[0]!.invalid, false);
  assert.equal(scsBlocks[1]!.invalid, true);
});

test('parseInlineMarkdown neutralizes unsafe URLs, handles balanced parens, italic emphasis, unclosed markers, and prototype keys', () => {
  const nodes = parseInlineMarkdown(
    '[click](javascript:alert(1)) [d](data:text/html,<h1>x</h1>) [v](vbscript:msgbox(1)) ![bad](../secret.svg) ![ok](glyphs/node_class.svg) [docs](https://ostis.net/docs) [wiki](https://en.wikipedia.org/wiki/Graph_(math))',
  );
  assert.equal(
    nodes.some((n) => n.kind === 'link' && !/^https?:\/\//i.test(n.href)),
    false,
  );
  assert.equal(
    nodes.some((n) => n.kind === 'glyph' && n.glyphId === 'node_class'),
    true,
  );
  assert.equal(nodes.filter((n) => n.kind === 'glyph').length, 1, 'Traversal image must fall back to plain text');
  assert.deepEqual(
    nodes.filter((n) => n.kind === 'link'),
    [
      { kind: 'link', label: 'docs', href: 'https://ostis.net/docs' },
      { kind: 'link', label: 'wiki', href: 'https://en.wikipedia.org/wiki/Graph_(math)' },
    ],
  );
  assert.equal(slugifyHeading('4. Алфавит коннекторов (`scs.g4`)'), '4-алфавит-коннекторов-scs-g4');

  // Italic _..._ works on word boundaries without mangling snake_case identifiers
  assert.deepEqual(parseInlineMarkdown('означает _переменную_ дугу и sc_node_class'), [
    { kind: 'text', value: 'означает ' },
    { kind: 'em', value: 'переменную' },
    { kind: 'text', value: ' дугу и sc_node_class' },
  ]);

  // Prototype-key glyph paths must not match Object.prototype in SPEC_GLYPH_MAP (H5-M6)
  for (const protoKey of ['toString', 'constructor']) {
    const parsedProto = parseInlineMarkdown(`![x](glyphs/${protoKey}.svg)`);
    assert.deepEqual(parsedProto, [{ kind: 'glyph', glyphId: protoKey, alt: 'x' }]);
    assert.equal(Object.hasOwn(SPEC_GLYPH_MAP, protoKey), false);
  }

  // Unclosed backticks, **, and fences degrade cleanly
  assert.deepEqual(parseInlineMarkdown('unclosed `code and **bold and _em'), [
    { kind: 'text', value: 'unclosed `code and **bold and _em' },
  ]);
  const unclosedFence = parseSpecMarkdown('#### Subheading\n\n````scs\na -> b;;\n````\n\n```scs\nc -> d;;');
  assert.equal(unclosedFence.headings[0]?.level, 4);
  const codeBlocks = extractScsCodeBlocks(unclosedFence);
  assert.equal(codeBlocks.length, 2);
  assert.equal(codeBlocks[0]?.lang, 'scs');
  assert.equal(codeBlocks[0]?.code, 'a -> b;;');
  assert.equal(codeBlocks[1]?.code, 'c -> d;;');

  // Direct splitTableRowCells checks (backticks, escaped \|, leading/trailing pipes)
  assert.deepEqual(splitTableRowCells('| `->` | `-|>` | `a \\| b` | plain |'), ['`->`', '`-|>`', '`a | b`', 'plain']);
  assert.deepEqual(splitTableRowCells('| `-\\|>` | `<\\|-` |'), ['`-|>`', '`<|-`']);
});

test('docs/ostis-0.10-spec.md has intact tables, 1:1 glyph parity, and idempotent valid / rejected invalid SCs snippets', () => {
  const specUrl = new URL('../docs/ostis-0.10-spec.md', import.meta.url);
  const specSource = readFileSync(fileURLToPath(specUrl), 'utf8');
  const parsed = parseSpecMarkdown(specSource);

  const h2Count = parsed.headings.filter((h) => h.level === 2).length;
  assert.ok(h2Count >= 8, `Expected at least 8 h2 headings, got ${h2Count}`);

  // Every table row must match header column count and contain no Prettier-split connectors (H5-C4)
  const tables = parsed.blocks.filter((b) => b.kind === 'table');
  assert.ok(tables.length >= 2, 'Spec must contain node and connector tables');
  let sawNegArcRow = false;
  for (const table of tables) {
    for (const row of table.rows) {
      assert.equal(row.length, table.headers.length, 'Every table row must match header column count');
      for (const cell of row) {
        for (const node of cell) {
          if (node.kind === 'code') {
            assert.doesNotMatch(node.value, /\s{2,}/, `Broken whitespace inside inline code cell: "${node.value}"`);
          }
        }
      }
      const c1 = row[1]?.[0];
      const c2 = row[2]?.[0];
      if (c1?.kind === 'code' && c1.value === '-|>' && c2?.kind === 'code' && c2.value === '<|-') {
        sawNegArcRow = true;
      }
    }
  }
  assert.equal(sawNegArcRow, true, 'Connector table must contain intact `-|>` and `<|-` row');

  // Line 214 `_переменную_` must parse as emphasis, not raw underscores (H5-m3)
  const hasRawUnderscoreWord = parsed.blocks.some(
    (b) =>
      (b.kind === 'paragraph' || b.kind === 'blockquote') &&
      b.inlines.some((n) => n.kind === 'text' && n.value.includes('_переменную_')),
  );
  assert.equal(hasRawUnderscoreWord, false);

  // 1:1 parity: docs/glyphs/*.svg <-> SPEC_GLYPH_MAP <-> spec document
  const glyphIds = extractGlyphIds(parsed);
  const uniqueSpecGlyphs = [...new Set(glyphIds)].sort();
  const mapGlyphs = Object.keys(SPEC_GLYPH_MAP).sort();
  const diskGlyphs = readdirSync(fileURLToPath(new URL('../docs/glyphs/', import.meta.url)))
    .filter((f) => f.endsWith('.svg'))
    .map((f) => f.slice(0, -4))
    .sort();
  assert.deepEqual(uniqueSpecGlyphs, mapGlyphs, 'Spec glyph references must match SPEC_GLYPH_MAP 1:1');
  assert.deepEqual(diskGlyphs, mapGlyphs, 'docs/glyphs/*.svg files must match SPEC_GLYPH_MAP 1:1');
  for (const glyphId of glyphIds) {
    assert.ok(Object.hasOwn(SPEC_GLYPH_MAP, glyphId), `Unknown glyphId in spec doc: "${glyphId}"`);
    const svgPath = fileURLToPath(new URL(`../docs/glyphs/${glyphId}.svg`, import.meta.url));
    assert.equal(existsSync(svgPath), true, `Missing fallback SVG at docs/glyphs/${glyphId}.svg`);
  }

  const scsBlocks = extractScsCodeBlocks(parsed);
  const validBlocks = scsBlocks.filter((b) => !b.invalid);
  const invalidBlocks = scsBlocks.filter((b) => b.invalid);
  assert.equal(validBlocks.length, 5, `Expected 5 valid SCs examples, got ${validBlocks.length}`);
  assert.equal(invalidBlocks.length, 4, `Expected 4 invalid SCs counter-examples, got ${invalidBlocks.length}`);

  for (const block of validBlocks) {
    const readRes = readScs(block.code);
    assert.deepEqual(readRes.warnings, [], `Unexpected readScs warnings in spec block #${block.index}:\n${block.code}`);
    assert.deepEqual(validateDocument(readRes.document), [], `Validation errors in spec block #${block.index}`);

    const exported1 = writeScs(readRes.document);
    assert.deepEqual(
      exported1.warnings,
      [],
      `Unexpected writeScs warnings in spec block #${block.index}:\n${exported1.text}`,
    );
    assertValidScs(exported1.text);

    // Strict SCs idempotency on every valid spec block
    const reread = readScs(exported1.text);
    assert.deepEqual(reread.warnings, [], `Reread warnings in spec block #${block.index}`);
    assert.equal(writeScs(reread.document).text, exported1.text, `Spec block #${block.index} must be SCs-idempotent`);
  }

  for (const block of invalidBlocks) {
    assert.throws(
      () => readScs(block.code),
      (err: unknown) =>
        err instanceof ScsParseError && err.line >= 1 && err.column >= 1 && err.message.trim().length > 0,
      `Expected positioned ScsParseError for invalid spec block #${block.index}:\n${block.code}`,
    );
    assert.throws(
      () => assertValidScs(block.code),
      (err: unknown) => err instanceof assert.AssertionError && err.message.trim().length > 0,
      `Expected assertValidScs failure for invalid spec block #${block.index}:\n${block.code}`,
    );
  }
});
