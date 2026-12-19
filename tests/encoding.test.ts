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
  assert.throws(
    () => WINDOWS_1251.encode('日本語'),
    (error: unknown) => error instanceof EncodingError && /cannot be written in windows-1251/.test(error.message),
  );
  for (const sample of ['🚀', '∀x ∈ S']) {
    assert.throws(
      () => WINDOWS_1251.encode(sample),
      (error: unknown) => error instanceof EncodingError && /cannot be written in windows-1251/.test(error.message),
      sample,
    );
  }
  assert.deepEqual(WINDOWS_1251.encode('a\u0000b\u001f'), Uint8Array.of(0x61, 0x00, 0x62, 0x1f));
  assert.equal(WINDOWS_1251.canEncode(0x2014), true);
  assert.equal(WINDOWS_1251.canEncode(0x2713), false);
  assert.equal(WINDOWS_1251.canEncode(0x1f680), false);
  assert.equal(WINDOWS_1251.canEncodeAll('— «тест»'), true);
  assert.equal(WINDOWS_1251.canEncodeAll('— ✓'), false);
});

test('UTF-8 round-trips anything, including what windows-1251 cannot hold', () => {
  const text = '日本語 ✓ — «тест» \u{1F600} ∀x';
  assert.equal(UTF_8.decode(UTF_8.encode(text)), text);
  assert.equal(UTF_8.canEncode(0x1f680), true);
  assert.equal(UTF_8.canEncode(0xd800), false, 'lone surrogates are not characters');
  assert.throws(
    () => UTF_8.encode('\ud800'),
    (error: unknown) => error instanceof EncodingError && /cannot be written in utf-8/.test(error.message),
    'a lone surrogate is refused, not replaced',
  );
});

test('canEncode rejects negative, fractional, NaN, infinite, surrogate, and out-of-range code points', () => {
  const invalidCodePoints = [
    -1,
    1.5,
    Number.NaN,
    Number.NEGATIVE_INFINITY,
    Number.POSITIVE_INFINITY,
    0xd800,
    0xdfff,
    0x110000,
  ];
  for (const cp of invalidCodePoints) {
    assert.equal(UTF_8.canEncode(cp), false, `UTF_8.canEncode(${String(cp)})`);
    assert.equal(WINDOWS_1251.canEncode(cp), false, `WINDOWS_1251.canEncode(${String(cp)})`);
  }
});

test('UTF_8.decode uses fatal mode and throws EncodingError instead of inserting U+FFFD', () => {
  const invalidSeqs = [
    Uint8Array.of(0xff),
    Uint8Array.of(0xd0), // truncated 2-byte sequence
    WINDOWS_1251.encode('Привет'), // raw CP1251 bytes are invalid UTF-8
  ];
  for (const bytes of invalidSeqs) {
    assert.throws(
      () => UTF_8.decode(bytes),
      (error: unknown) => error instanceof EncodingError && /Bytes cannot be decoded as utf-8/.test(error.message),
    );
  }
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
  assert.throws(
    () => decodeXmlBytes(UTF_8.encode('<?xml version="1.0" encoding="no-such-charset"?><a/>')),
    (error: unknown) => error instanceof RangeError && /not supported|invalid|encoding/i.test(error.message),
  );
});

test('XML declaration sniffing is anchored at byte 0, checks matching quotes, and rejects UTF-8 BOM + CP1251 conflicts', () => {
  // Fake <?xml?> inside a comment must NOT hijack UTF-8 decoding
  const commented = UTF_8.encode('<!-- <?xml version="1.0" encoding="windows-1251"?> --><a idtf="Привет"/>');
  const decodedComment = decodeXmlBytes(commented);
  assert.equal(decodedComment.encoding, 'utf-8');
  assert.match(decodedComment.text, /idtf="Привет"/);

  // Mismatched quotes in encoding attribute must NOT match
  const badQuotes = UTF_8.encode('<?xml version="1.0" encoding="windows-1251\'?><a idtf="Привет"/>');
  const decodedBadQuotes = decodeXmlBytes(badQuotes);
  assert.equal(decodedBadQuotes.encoding, 'utf-8');
  assert.match(decodedBadQuotes.text, /idtf="Привет"/);

  // An element attribute named encoding after <?xml?> must NOT override UTF-8
  const afterDecl = UTF_8.encode('<?xml version="1.0"?><a encoding="windows-1251" idtf="Привет"/>');
  const decodedAfter = decodeXmlBytes(afterDecl);
  assert.equal(decodedAfter.encoding, 'utf-8');
  assert.match(decodedAfter.text, /idtf="Привет"/);

  // UTF-8 BOM + encoding="windows-1251" with valid UTF-8 body decodes cleanly as UTF-8
  const bomUtf8 = UTF_8.encode('\ufeff<?xml version="1.0" encoding="windows-1251"?><a idtf="Привет"/>');
  const decodedBom = decodeXmlBytes(bomUtf8);
  assert.equal(decodedBom.encoding, 'utf-8');
  assert.match(decodedBom.text, /idtf="Привет"/);

  // UTF-8 BOM + CP1251 Cyrillic body is rejected with EncodingError instead of U+FFFD corruption
  const cp1251Body = WINDOWS_1251.encode('<?xml version="1.0" encoding="windows-1251"?><a idtf="Привет"/>');
  const bomConflict = Uint8Array.from([0xef, 0xbb, 0xbf, ...cp1251Body]);
  assert.throws(
    () => decodeXmlBytes(bomConflict),
    (error: unknown) => error instanceof EncodingError && /Bytes cannot be decoded as utf-8/.test(error.message),
  );
});
