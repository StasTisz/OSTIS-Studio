import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UTF_8, WINDOWS_1251 } from '../src/serialization/text/encoding.ts';
import {
  MAX_XML_DEPTH,
  XmlError,
  XmlWriter,
  escapeXml,
  isValidXmlName,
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
  // Lone surrogates are dropped while valid surrogate pairs (e.g. emoji) are preserved
  assert.equal(stripInvalidXmlChars('a\uD800🚀\uDC00b\uFFFE\uFFFF'), 'a🚀b');
  const escapedUtf8 = escapeXml('a\uD800🚀\uDC00b', true, UTF_8.canEncode);
  assert.equal(escapedUtf8, 'a🚀b');
  assert.equal(xmlAttr(parseXml(`<a x="${escapedUtf8}"/>`).root, 'x'), 'a🚀b');
  const escapedCp1251 = escapeXml('a\uD800🚀\uDC00b', true, WINDOWS_1251.canEncode);
  assert.equal(escapedCp1251, 'a&#128640;b');
  assert.equal(xmlAttr(parseXml(`<a x="${escapedCp1251}"/>`).root, 'x'), 'a🚀b');
});

test('rejects forbidden XML 1.0 raw characters and numeric references while allowing valid surrogate pairs', () => {
  const validPair = parseXml('<a emoji="🚀">🚀<![CDATA[🚀]]></a>');
  assert.equal(xmlAttr(validPair.root, 'emoji'), '🚀');
  assert.equal(validPair.root.text, '🚀🚀');

  const forbiddenRaw = ['\x00', '\x01', '\x08', '\x0B', '\x0C', '\x0E', '\x1F', '\uFFFE', '\uFFFF', '\uD800', '\uDC00'];
  for (const ch of forbiddenRaw) {
    for (const xml of [
      `<a>${ch}</a>`,
      `<a x="${ch}"/>`,
      `<a><![CDATA[${ch}]]></a>`,
      `<!-- ${ch} --><a/>`,
      `<?pi x="${ch}"?><a/>`,
    ]) {
      assert.throws(
        () => parseXml(xml),
        (error: unknown) => error instanceof XmlError && /invalid XML 1\.0 character/.test(error.message),
      );
    }
  }

  for (const ref of ['&#1;', '&#8;', '&#x0B;', '&#x0C;', '&#x0E;', '&#x1F;', '&#xFFFE;', '&#xFFFF;']) {
    assert.throws(
      () => parseXml(`<a>${ref}</a>`),
      (error: unknown) => error instanceof XmlError && /out of range/.test(error.message),
      ref,
    );
  }
  assert.throws(
    () => parseXml('<a>&#X41;</a>'),
    (error: unknown) => error instanceof XmlError && /malformed character reference/.test(error.message),
  );
});

test('enforces XML nesting depth limit with XmlError instead of stack overflow', () => {
  const atLimit = '<a>'.repeat(MAX_XML_DEPTH) + '</a>'.repeat(MAX_XML_DEPTH);
  assert.equal(parseXml(atLimit).root.name, 'a');

  for (const depth of [MAX_XML_DEPTH + 1, 10_000]) {
    const tooDeep = '<a>'.repeat(depth) + '</a>'.repeat(depth);
    assert.throws(
      () => parseXml(tooDeep),
      (error: unknown) =>
        error instanceof XmlError &&
        new RegExp(`maximum XML nesting depth \\(${MAX_XML_DEPTH}\\) exceeded`).test(error.message),
      `depth=${depth}`,
    );
  }
});

test('enforces XML 1.0 strict syntax rules, exact entity error columns, __proto__ attributes, and XmlWriter guards', () => {
  const strictCases: [string, RegExp][] = [
    ['<a><!-- a -- b --></a>', /comment cannot contain "--"/],
    ['<a><!-----></a>', /comment cannot end with "--->"/],
    ['<a x="1"y="2"/>', /expected whitespace before attribute "y" in <a>/],
    ['<?xml version="1.0"encoding="UTF-8"?><a/>', /expected whitespace before attribute "encoding" in "<\?xml"/],
    ['<a>foo]]>bar</a>', /character data cannot contain "\]\]>"/],
    [' <?xml version="1.0"?><a/>', /XML declaration is only allowed at the very start/],
    ['<?xml version="1.0"?><?xml version="1.0"?><a/>', /XML declaration is only allowed at the very start/],
    ['<a><?xml version="1.0"?></a>', /XML declaration is only allowed at the very start/],
    ['<?XML version="1.0"?><a/>', /XML declaration is only allowed at the very start/],
  ];
  for (const [source, expected] of strictCases) {
    assert.throws(
      () => parseXml(source),
      (error: unknown) => error instanceof XmlError && expected.test(error.message),
      source,
    );
  }

  // Exact column inside text and attribute entity decoding
  assert.throws(
    () => parseXml('<a>12345&bad;</a>'),
    (error: unknown) =>
      error instanceof XmlError &&
      error.line === 1 &&
      error.column === 9 &&
      /unknown entity "&bad;"/.test(error.message),
  );
  assert.throws(
    () => parseXml('<a x="123&bad;"/>'),
    (error: unknown) =>
      error instanceof XmlError &&
      error.line === 1 &&
      error.column === 10 &&
      /unknown entity "&bad;"/.test(error.message),
  );

  // __proto__ attribute is safely preserved in ordered array
  const protoDoc = parseXml('<a __proto__="safe" constructor="ok"/>');
  assert.equal(xmlAttr(protoDoc.root, '__proto__'), 'safe');
  assert.equal(xmlAttr(protoDoc.root, 'constructor'), 'ok');

  // XmlWriter.end() at depth 0 throws XmlError instead of RangeError
  assert.throws(
    () => new XmlWriter(UTF_8.canEncode).end('orphan'),
    (error: unknown) => error instanceof XmlError && /cannot close <orphan>: no open element/.test(error.message),
  );

  // isValidXmlName checks
  assert.equal(isValidXmlName('idtf_pos'), true);
  assert.equal(isValidXmlName('xml:lang'), true);
  assert.equal(isValidXmlName('bad attr'), false);
  assert.equal(isValidXmlName('123bad'), false);
  assert.equal(isValidXmlName(''), false);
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
