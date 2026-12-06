import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SPEC_GLYPH_MAP } from '../src/app/specGlyphs.ts';
import {
  extractGlyphIds,
  extractScsCodeBlocks,
  parseInlineMarkdown,
  parseSpecMarkdown,
  slugifyHeading,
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

test('parseInlineMarkdown neutralizes non-http(s) URLs and path-traversal images, and builds clean slugs', () => {
  const nodes = parseInlineMarkdown(
    '[click](javascript:alert(1)) ![bad](../secret.svg) ![ok](glyphs/node_class.svg) [docs](https://ostis.net/docs)',
  );
  assert.equal(
    nodes.some((n) => n.kind === 'link' && n.href.startsWith('javascript:')),
    false,
  );
  assert.equal(
    nodes.some((n) => n.kind === 'glyph' && n.glyphId === 'node_class'),
    true,
  );
  assert.equal(nodes.filter((n) => n.kind === 'glyph').length, 1, 'Traversal image must fall back to plain text');
  assert.deepEqual(
    nodes.find((n) => n.kind === 'link'),
    { kind: 'link', label: 'docs', href: 'https://ostis.net/docs' },
  );
  assert.equal(slugifyHeading('4. Алфавит коннекторов (`scs.g4`)'), '4-алфавит-коннекторов-scs-g4');
});

test('docs/ostis-0.10-spec.md embeds valid glyphs and every valid/invalid SCs snippet matches strict 0.10', () => {
  const specUrl = new URL('../docs/ostis-0.10-spec.md', import.meta.url);
  const specSource = readFileSync(fileURLToPath(specUrl), 'utf8');
  const parsed = parseSpecMarkdown(specSource);

  const h2Count = parsed.headings.filter((h) => h.level === 2).length;
  assert.ok(h2Count >= 8, `Expected at least 8 h2 headings, got ${h2Count}`);

  const glyphIds = extractGlyphIds(parsed);
  assert.ok(glyphIds.length >= 15, `Expected at least 15 embedded SCg glyphs, got ${glyphIds.length}`);
  for (const glyphId of glyphIds) {
    assert.ok(Object.hasOwn(SPEC_GLYPH_MAP, glyphId), `Unknown glyphId in spec doc: "${glyphId}"`);
    const svgPath = fileURLToPath(new URL(`../docs/glyphs/${glyphId}.svg`, import.meta.url));
    assert.equal(existsSync(svgPath), true, `Missing fallback SVG at docs/glyphs/${glyphId}.svg`);
  }

  const scsBlocks = extractScsCodeBlocks(parsed);
  const validBlocks = scsBlocks.filter((b) => !b.invalid);
  const invalidBlocks = scsBlocks.filter((b) => b.invalid);
  assert.ok(validBlocks.length >= 5, `Expected at least 5 valid SCs examples, got ${validBlocks.length}`);
  assert.ok(invalidBlocks.length >= 3, `Expected at least 3 invalid SCs counter-examples, got ${invalidBlocks.length}`);

  for (const block of validBlocks) {
    const readRes = readScs(block.code);
    assert.deepEqual(readRes.warnings, [], `Unexpected readScs warnings in spec block #${block.index}:\n${block.code}`);
    assert.deepEqual(validateDocument(readRes.document), [], `Validation errors in spec block #${block.index}`);

    const exported = writeScs(readRes.document);
    assert.deepEqual(
      exported.warnings,
      [],
      `Unexpected writeScs warnings in spec block #${block.index}:\n${exported.text}`,
    );
    assertValidScs(exported.text);
  }

  for (const block of invalidBlocks) {
    assert.throws(
      () => readScs(block.code),
      (err: unknown) => err instanceof ScsParseError,
      `Expected ScsParseError for invalid spec block #${block.index}:\n${block.code}`,
    );
  }
});
