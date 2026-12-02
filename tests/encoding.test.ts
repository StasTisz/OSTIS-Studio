import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  EncodingError,
  UTF_8,
  WINDOWS_1251,
  byteEncoding,
  decodeXmlBytes,
} from '../src/serialization/text/encoding.ts';

const ALL_BYTES = Uint8Array.from({ length: 256 }, (_, byte) => byte);

test('windows-1251 decoding agrees with the platform decoder byte for byte', () => {
  assert.equal(WINDOWS_1251.decode(ALL_BYTES), new TextDecoder('windows-1251').decode(ALL_BYTES));
});

test('windows-1251 encoding is the exact inverse of decoding', () => {
  for (let byte = 0; byte <= 0xff; byte++) {
    const char = WINDOWS_1251.decode(Uint8Array.of(byte));
    assert.deepEqual(Array.from(WINDOWS_1251.encode(char)), [byte], `byte 0x${byte.toString(16)}`);
  }
});

test('Cyrillic text has the byte values the charset assigns to it', () => {
  assert.deepEqual(Array.from(WINDOWS_1251.encode('Привет')), [0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]);
  assert.equal(WINDOWS_1251.decode(Uint8Array.of(0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2)), 'Привет');
  assert.equal(
    WINDOWS_1251.decode(Uint8Array.of(0xab, 0x96, 0x97, 0xbb)),
    '«–—»',
    'typographic dashes and quotes are in the charset',
  );
});

test('windows-1251 refuses characters it does not have instead of corrupting them', () => {
  assert.throws(() => WINDOWS_1251.encode('日本語'), EncodingError);
  assert.deepEqual(WINDOWS_1251.encode('a\u0000b\u001f'), Uint8Array.of(0x61, 0x00, 0x62, 0x1f));
  assert.equal(WINDOWS_1251.canEncode(0x2014), true);
  assert.equal(WINDOWS_1251.canEncode(0x2713), false);
  assert.equal(WINDOWS_1251.canEncodeAll('— «тест»'), true);
  assert.equal(WINDOWS_1251.canEncodeAll('— ✓'), false);
});

test('UTF-8 round-trips anything, including what windows-1251 cannot hold', () => {
  const text = '日本語 ✓ — «тест» \u{1F600}';
  assert.equal(UTF_8.decode(UTF_8.encode(text)), text);
  assert.equal(UTF_8.canEncode(0xd800), false, 'lone surrogates are not characters');
  assert.throws(() => UTF_8.encode('\ud800'), EncodingError, 'a lone surrogate is refused, not replaced');
});

test('byteEncoding resolves the two names the model uses', () => {
  assert.equal(byteEncoding('utf-8'), UTF_8);
  assert.equal(byteEncoding('windows-1251'), WINDOWS_1251);
});

test('the charset is taken from the XML declaration', () => {
  const body = '<GWF version="1.6"><staticSector><node idtf="проверка"/></staticSector></GWF>';
  const file = (label: string, encoding: typeof WINDOWS_1251 | typeof UTF_8): Uint8Array =>
    encoding.encode(`<?xml version="1.0" encoding="${label}"?>${body}`);
  for (const label of ['windows-1251', 'WINDOWS-1251', 'cp1251', 'CP1251', 'cp-1251', ' 1251 ']) {
    const decoded = decodeXmlBytes(file(label, WINDOWS_1251));
    assert.equal(decoded.encoding, 'windows-1251', label);
    assert.match(decoded.text, /idtf="проверка"/, label);
  }
  for (const label of ['UTF-8', 'utf8', 'utf-8']) {
    const decoded = decodeXmlBytes(file(label, UTF_8));
    assert.equal(decoded.encoding, 'utf-8', label);
    assert.match(decoded.text, /idtf="проверка"/, label);
  }
  assert.equal(decodeXmlBytes(UTF_8.encode(body)).encoding, 'utf-8', 'a file without a declaration is UTF-8');
});

/** UTF-16 code units of the text in the given byte order, with a byte-order mark in front. */
function utf16WithBom(text: string, littleEndian: boolean): Uint8Array {
  const view = new DataView(new ArrayBuffer(2 + text.length * 2));
  view.setUint16(0, 0xfeff, littleEndian);
  for (let i = 0; i < text.length; i++) view.setUint16(2 + i * 2, text.charCodeAt(i), littleEndian);
  return new Uint8Array(view.buffer);
}

test('a byte-order mark wins over everything else', () => {
  assert.equal(decodeXmlBytes(UTF_8.encode('\ufeff<GWF version="1.6"/>')).text, '<GWF version="1.6"/>');
  for (const littleEndian of [true, false]) {
    const decoded = decodeXmlBytes(utf16WithBom('проверка', littleEndian));
    assert.equal(decoded.text, 'проверка', littleEndian ? 'UTF-16LE' : 'UTF-16BE');
    assert.equal(decoded.encoding, 'utf-8', 'saved back as UTF-8, which is lossless');
  }
});

test('other charsets are decoded by the platform and reported as UTF-8 to save in', () => {
  const byteOf = new Map<string, number>();
  for (let byte = 0x80; byte <= 0xff; byte++) byteOf.set(new TextDecoder('koi8-r').decode(Uint8Array.of(byte)), byte);
  const declaration = Array.from(UTF_8.encode('<?xml version="1.0" encoding="koi8-r"?>')); // ASCII is the same in KOI8-R
  const bytes = Uint8Array.from([...declaration, ...Array.from('проверка', (char) => byteOf.get(char) ?? 0)]);
  const decoded = decodeXmlBytes(bytes);
  assert.equal(decoded.text, '<?xml version="1.0" encoding="koi8-r"?>проверка');
  assert.equal(decoded.encoding, 'utf-8');
});

test('a charset nobody supports is an error', () => {
  assert.throws(() => decodeXmlBytes(UTF_8.encode('<?xml version="1.0" encoding="no-such-charset"?><a/>')), RangeError);
});
