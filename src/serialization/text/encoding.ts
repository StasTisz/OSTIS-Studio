/** Byte encodings OSTIS Studio can decode and encode without platform-specific help. */
export type ByteEncodingName = 'utf-8' | 'windows-1251';

/** A charset OSTIS Studio can decode and encode without platform-specific help. */
export interface ByteEncoding {
  readonly name: ByteEncodingName;
  /** Name as it appears in the XML declaration. */
  readonly xmlLabel: string;
  canEncode(codePoint: number): boolean;
  /** True when every character of the text has a byte in the charset. */
  canEncodeAll(text: string): boolean;
  /** Throws EncodingError when the text has a character the charset cannot represent. */
  encode(text: string): Uint8Array;
  decode(bytes: Uint8Array): string;
}

/** Thrown when encoding or decoding text fails for the chosen `ByteEncoding`. */
export class EncodingError extends Error {
  constructor(encoding: ByteEncodingName, text: string, customMessage?: string) {
    super(
      customMessage ?? `Text "${text.length > 40 ? `${text.slice(0, 39)}…` : text}" cannot be written in ${encoding}`,
    );
    this.name = 'EncodingError';
  }
}

function canEncodeAll(text: string, canEncode: (codePoint: number) => boolean): boolean {
  for (const char of text) if (!canEncode(char.codePointAt(0) ?? 0)) return false;
  return true;
}

interface TextDecoderOptionsLike {
  fatal?: boolean;
}

interface TextDecoderLike {
  decode(input?: Uint8Array): string;
}

function textDecoder(label?: string, options?: TextDecoderOptionsLike): TextDecoderLike {
  const ctor = (
    globalThis as { TextDecoder?: new (label?: string, options?: TextDecoderOptionsLike) => TextDecoderLike }
  ).TextDecoder;
  if (ctor === undefined) throw new Error('TextDecoder is not available in this environment');
  return options === undefined ? new ctor(label) : new ctor(label, options);
}

/* ------------------------------------------------------------- UTF-8 */

const utf8Decoder = (): TextDecoderLike => textDecoder('utf-8', { fatal: true });
let cachedUtf8Encoder: { encode(text: string): Uint8Array } | undefined;
function utf8Encoder(): { encode(text: string): Uint8Array } {
  const ctor = (globalThis as { TextEncoder?: new () => { encode(text: string): Uint8Array } }).TextEncoder;
  if (ctor === undefined) throw new Error('TextEncoder is not available in this environment');
  cachedUtf8Encoder ??= new ctor();
  return cachedUtf8Encoder;
}

const isUtf8Char = (codePoint: number): boolean =>
  Number.isInteger(codePoint) &&
  codePoint >= 0 &&
  codePoint <= 0x10ffff &&
  !(codePoint >= 0xd800 && codePoint <= 0xdfff);

/** Strict UTF-8 `ByteEncoding` implementation rejecting lone surrogates and invalid UTF-8 byte sequences. */
export const UTF_8: ByteEncoding = {
  name: 'utf-8',
  xmlLabel: 'UTF-8',
  canEncode: isUtf8Char,
  canEncodeAll: (text) => canEncodeAll(text, isUtf8Char),
  encode(text) {
    // A lone surrogate is not a character; TextEncoder would silently replace it.
    if (!canEncodeAll(text, isUtf8Char)) throw new EncodingError(this.name, text);
    return utf8Encoder().encode(text);
  },
  decode(bytes) {
    try {
      return utf8Decoder().decode(bytes);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new EncodingError(this.name, '', `Bytes cannot be decoded as ${this.name}: ${detail}`);
    }
  },
};

/* ----------------------------------------------------- windows-1251 */

/** Characters of bytes 0x80–0xFF, in byte order (byte 0x98 is undefined in the charset). */
const CP1251_HIGH =
  '\u0402\u0403\u201a\u0453\u201e\u2026\u2020\u2021\u20ac\u2030\u0409\u2039\u040a\u040c\u040b\u040f' +
  '\u0452\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u0098\u2122\u0459\u203a\u045a\u045c\u045b\u045f' +
  '\u00a0\u040e\u045e\u0408\u00a4\u0490\u00a6\u00a7\u0401\u00a9\u0404\u00ab\u00ac\u00ad\u00ae\u0407' +
  '\u00b0\u00b1\u0406\u0456\u0491\u00b5\u00b6\u00b7\u0451\u2116\u0454\u00bb\u0458\u0405\u0455\u0457' +
  '\u0410\u0411\u0412\u0413\u0414\u0415\u0416\u0417\u0418\u0419\u041a\u041b\u041c\u041d\u041e\u041f' +
  '\u0420\u0421\u0422\u0423\u0424\u0425\u0426\u0427\u0428\u0429\u042a\u042b\u042c\u042d\u042e\u042f' +
  '\u0430\u0431\u0432\u0433\u0434\u0435\u0436\u0437\u0438\u0439\u043a\u043b\u043c\u043d\u043e\u043f' +
  '\u0440\u0441\u0442\u0443\u0444\u0445\u0446\u0447\u0448\u0449\u044a\u044b\u044c\u044d\u044e\u044f';

const CP1251_BYTE_BY_CHAR = new Map<number, number>();
for (let i = 0; i < 128; i++) CP1251_BYTE_BY_CHAR.set(CP1251_HIGH.charCodeAt(i), 0x80 + i);

const canEncodeCp1251 = (codePoint: number): boolean =>
  Number.isInteger(codePoint) && codePoint >= 0 && (codePoint < 0x80 || CP1251_BYTE_BY_CHAR.has(codePoint));

/** Self-contained pure-JS Windows-1251 (CP1251) `ByteEncoding` for legacy KBE GWF files. */
export const WINDOWS_1251: ByteEncoding = {
  name: 'windows-1251',
  xmlLabel: 'windows-1251',
  canEncode: canEncodeCp1251,
  canEncodeAll: (text) => canEncodeAll(text, canEncodeCp1251),
  encode(text) {
    if (!canEncodeAll(text, canEncodeCp1251)) throw new EncodingError(this.name, text);
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      bytes[i] = code < 0x80 ? code : (CP1251_BYTE_BY_CHAR.get(code) ?? 0x3f);
    }
    return bytes;
  },
  decode(bytes) {
    let out = '';
    for (const byte of bytes)
      out += byte < 0x80 ? String.fromCharCode(byte) : String.fromCharCode(CP1251_HIGH.charCodeAt(byte - 0x80));
    return out;
  },
};

/** Returns the `ByteEncoding` instance matching `name` (`UTF_8` or `WINDOWS_1251`). */
export function byteEncoding(name: ByteEncodingName): ByteEncoding {
  return name === 'windows-1251' ? WINDOWS_1251 : UTF_8;
}

/** Byte labels (lower-cased) that mean windows-1251 in an XML declaration. */
const CP1251_LABELS = new Set(['windows-1251', 'cp1251', 'cp-1251', '1251']);

/** Result of `decodeXmlBytes`: decoded UTF-16 JS string and normalized save-charset name. */
export interface DecodedText {
  text: string;
  /**
   * Charset the text was decoded with, as one OSTIS Studio can write back. A file in some other
   * charset (UTF-16, KOI8-R…) is decoded with the platform decoder and reported as UTF-8,
   * because that is the lossless encoding to save it in.
   */
  encoding: ByteEncodingName;
}

/**
 * Decodes XML bytes to text. The charset is taken from the byte-order mark, then from the
 * XML declaration, and defaults to UTF-8 — the same order QDomDocument uses.
 */
function decodePlatformText(label: string, bytes: Uint8Array): string {
  const decoder = textDecoder(label, { fatal: true });
  try {
    return decoder.decode(bytes);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new EncodingError('utf-8', '', `Bytes cannot be decoded as ${label}: ${detail}`);
  }
}

export function decodeXmlBytes(bytes: Uint8Array): DecodedText {
  const startsWith = (...prefix: number[]): boolean => prefix.every((byte, i) => bytes[i] === byte);

  if (startsWith(0xef, 0xbb, 0xbf)) return { text: UTF_8.decode(bytes), encoding: 'utf-8' };
  if (startsWith(0xff, 0xfe)) return { text: decodePlatformText('utf-16le', bytes), encoding: 'utf-8' };
  if (startsWith(0xfe, 0xff)) return { text: decodePlatformText('utf-16be', bytes), encoding: 'utf-8' };

  // Sniff the ASCII XML declaration at byte offset 0 without tripping strict UTF-8 decoding on CP1251 bodies.
  let head = '';
  const headLimit = Math.min(bytes.length, 256);
  for (let i = 0; i < headLimit; i++) head += String.fromCharCode(bytes[i]!);
  const declaration = /^<\?xml(?:\s+[^?>]*?)?\s+encoding\s*=\s*(["'])([^"']+)\1/i.exec(head);
  const label = declaration?.[2]?.trim().toLowerCase() ?? 'utf-8';

  if (label === 'utf-8' || label === 'utf8') return { text: UTF_8.decode(bytes), encoding: 'utf-8' };
  if (CP1251_LABELS.has(label)) return { text: WINDOWS_1251.decode(bytes), encoding: 'windows-1251' };
  return { text: decodePlatformText(label, bytes), encoding: 'utf-8' };
}
