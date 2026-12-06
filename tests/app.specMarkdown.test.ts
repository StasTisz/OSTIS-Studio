import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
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

test('parseSpecMarkdown handles headings, lists, blockquotes, tables with backtick pipes, and code flags', () => {
  const sample = `
# Заголовок 1

## Раздел А

> Примечание с **жирным**, \`кодом\` и [ссылкой](https://github.com/ostis-ai/sc-machine).

- Пункт один
- Пункт два

1. Шаг 1
2. Шаг 2

| Тип | Прямой | Обратный | С экраном |
| --- | --- | --- | --- |
| Негативный | \`-|>\` | \`<|-\` | \`a \\| b\` |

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
  assert.deepEqual(table.rows[0]![1], [{ kind: 'code', value: '-|>' }]);
  assert.deepEqual(table.rows[0]![2], [{ kind: 'code', value: '<|-' }]);
  assert.deepEqual(table.rows[0]![3], [{ kind: 'code', value: 'a | b' }]);

  const lists = parsed.blocks.filter((b) => b.kind === 'list');
  assert.equal(lists.length, 2);
  assert.equal(lists[0]!.kind === 'list' && lists[0]!.ordered, false);
  assert.equal(lists[1]!.kind === 'list' && lists[1]!.ordered, true);

  const scsBlocks = extractScsCodeBlocks(parsed);
  assert.equal(scsBlocks.length, 2);
  assert.equal(scsBlocks[0]!.invalid, false);
  assert.equal(scsBlocks[1]!.invalid, true);
});

test('parseInlineMarkdown neutralizes non-http(s) URL schemes and builds clean slugs', () => {
  const nodes = parseInlineMarkdown('[click](javascript:alert(1)) and [ok](https://ostis.net/docs)');
  assert.equal(
    nodes.some((n) => n.kind === 'link' && n.href.startsWith('javascript:')),
    false,
  );
  assert.deepEqual(
    nodes.find((n) => n.kind === 'link'),
    { kind: 'link', label: 'ok', href: 'https://ostis.net/docs' },
  );
  assert.equal(slugifyHeading('4. Коннекторы SCs 0.10 (`scs.g4`)'), '4-коннекторы-scs-0-10-scs-g4');
});

test('docs/ostis-0.10-spec.md parses cleanly and every valid/invalid SCs snippet matches strict 0.10', () => {
  const specUrl = new URL('../docs/ostis-0.10-spec.md', import.meta.url);
  const specSource = readFileSync(fileURLToPath(specUrl), 'utf8');
  const parsed = parseSpecMarkdown(specSource);

  const h2Count = parsed.headings.filter((h) => h.level === 2).length;
  assert.ok(h2Count >= 6, `Expected at least 6 h2 headings, got ${h2Count}`);

  const scsBlocks = extractScsCodeBlocks(parsed);
  const validBlocks = scsBlocks.filter((b) => !b.invalid);
  const invalidBlocks = scsBlocks.filter((b) => b.invalid);
  assert.ok(validBlocks.length >= 3, `Expected at least 3 valid SCs examples, got ${validBlocks.length}`);
  assert.ok(invalidBlocks.length >= 2, `Expected at least 2 invalid SCs counter-examples, got ${invalidBlocks.length}`);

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
