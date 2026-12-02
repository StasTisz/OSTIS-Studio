import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UTF_8, WINDOWS_1251 } from '../src/serialization/text/encoding.ts';
import {
  XmlError,
  XmlWriter,
  escapeXml,
  parseXml,
  stripInvalidXmlChars,
  xmlAttr,
} from '../src/serialization/xml/xml.ts';

test('reads elements with their attributes in document order and their text', () => {
  const { root } = parseXml('<a x="1" y="2"><b>t</b><![CDATA[<c>&]]> tail</a>');
  assert.equal(root.name, 'a');
  assert.deepEqual(root.attrs, [
    { name: 'x', value: '1' },
    { name: 'y', value: '2' },
  ]);
  assert.equal(xmlAttr(root, 'y'), '2');
  assert.equal(xmlAttr(root, 'z'), undefined);
  assert.equal(root.children.length, 1);
  assert.equal(root.children[0]?.name, 'b');
  assert.equal(root.children[0]?.text, 't');
  assert.equal(root.text, '<c>& tail');
});

test('reads empty elements, single-quoted attributes and the declaration', () => {
  const source = '<?xml version="1.0"  encoding="windows-1251"?>\n<!-- note -->\n<a b=\'1\'><c/></a>';
  const { declaration, root } = parseXml(source);
  assert.deepEqual(declaration, [
    { name: 'version', value: '1.0' },
    { name: 'encoding', value: 'windows-1251' },
  ]);
  assert.deepEqual(root.attrs, [{ name: 'b', value: '1' }]);
  assert.deepEqual(root.children, [{ name: 'c', attrs: [], children: [], text: '', offset: source.indexOf('<c/>') }]);
});

test('decodes entities in text and attribute values', () => {
  const { root } = parseXml('<a b="&lt;&gt;&amp;&quot;&apos;&#65;&#x42;">&lt;&amp;&gt;</a>');
  assert.equal(xmlAttr(root, 'b'), '<>&"\'AB');
  assert.equal(root.text, '<&>');
});

test('normalises attribute values and line endings as XML requires', () => {
  const { root } = parseXml('<a\n b="x\n\ty"\n c="l1&#10;l2\r\nl3">a\r\nb\rc</a>');
  assert.equal(xmlAttr(root, 'b'), 'x  y', 'every literal whitespace character becomes one space');
  assert.equal(xmlAttr(root, 'c'), 'l1\nl2 l3', 'a referenced newline is kept, a literal one becomes a space');
  assert.equal(root.text, 'a\nb\nc');
});

test('ignores comments and processing instructions', () => {
  const { root } = parseXml('<a><!-- <b/> --><?pi x="1"?><b/><!--c--></a>');
  assert.equal(root.text, '');
  assert.equal(root.children.length, 1);
});

test('reports broken input with a position', () => {
  const cases: [string, RegExp][] = [
    ['', /no root element \(line 1, column 1\)/],
    ['<a></b>', /closing tag <\/b> does not match <a>/],
    ['<a><b></c></a>', /closing tag <\/c> does not match <b> \(line 1, column 4\)/],
    ['<a>', /element <a> is not closed/],
    ['<a x=1/>', /expected a quoted value for attribute "x"/],
    ['<a x="1 <"/>', /attribute "x" in <a> contains "<"/],
    ['<a x="1" x="2"/>', /attribute "x" is repeated in <a>/],
    ['<a x="1', /unterminated value of attribute "x"/],
    ['<!DOCTYPE a><a/>', /DOCTYPE/],
    ['<a>&nbsp;</a>', /unknown entity "&nbsp;"/],
    ['<a>&amp</a>', /unterminated entity reference/],
    ['<a>&#xZZ;</a>', /malformed character reference/],
    ['<a>&#xD800;</a>', /character reference "&#xD800;" is out of range/],
    ['<a>&#0;</a>', /out of range/],
    ['<a><![CDATA[x</a>', /unterminated CDATA section/],
    ['<a><!-- never closed', /unterminated comment/],
    ['<a/><b/>', /unexpected content after the root element/],
  ];
  for (const [source, expected] of cases) {
    assert.throws(
      () => parseXml(source),
      (error: unknown) => error instanceof XmlError && expected.test(error.message),
      source,
    );
  }
});

test('reports the line and column of the mistake', () => {
  try {
    parseXml('<a>\n  <b></c></a>');
    assert.fail('expected an error');
  } catch (error) {
    assert.ok(error instanceof XmlError);
    assert.equal(error.line, 2);
    assert.equal(error.column, 3);
  }
});

test('escapeXml follows the rules of element text and attribute values', () => {
  assert.equal(escapeXml('a<b>&"c"\t\n', true, UTF_8.canEncode), 'a&lt;b&gt;&amp;&quot;c&quot;&#9;&#10;');
  assert.equal(escapeXml('a<b>&"c"\t\n', false, UTF_8.canEncode), 'a&lt;b&gt;&amp;"c"\t\n');
  assert.equal(escapeXml('— «тест»', true, WINDOWS_1251.canEncode), '— «тест»');
  assert.equal(escapeXml('日 ✓', true, WINDOWS_1251.canEncode), '&#26085; &#10003;');
  assert.equal(escapeXml('日 ✓', true, UTF_8.canEncode), '日 ✓');
});

test('escapeXml drops characters XML cannot represent', () => {
  assert.equal(
    stripInvalidXmlChars('a\u0000b\u0008c\u001fd\te\nf'),
    'abcd\te\nf',
    'tab and newline are legal, other controls are not',
  );
  assert.equal(escapeXml('a\u0000b', false, UTF_8.canEncode), 'ab');
});

test('XmlWriter writes an indented tree with text leaves on one line', () => {
  const xml = new XmlWriter(UTF_8.canEncode)
    .declaration('UTF-8')
    .start('root', [['a', '1']])
    .empty('leaf', [['x', '"q"']])
    .start('branch', [])
    .textLeaf('text', [], '1 < 2')
    .rawLeaf('raw', [], '<![CDATA[1 < 2]]>')
    .end('branch')
    .end('root')
    .toString();
  assert.equal(
    xml,
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<root a="1">',
      '    <leaf x="&quot;q&quot;"/>',
      '    <branch>',
      '        <text>1 &lt; 2</text>',
      '        <raw><![CDATA[1 < 2]]></raw>',
      '    </branch>',
      '</root>',
      '',
    ].join('\n'),
  );
});
