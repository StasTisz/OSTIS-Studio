/*
 * A small XML reader and writer for machine-generated documents such as GWF.
 *
 * The reader covers the subset of XML 1.0 such files use — elements, attributes, text,
 * CDATA, the predefined and numeric entities, comments and processing instructions — and
 * rejects everything else (DOCTYPE, entity declarations) with a positioned error. It keeps
 * attributes as an ordered list and text verbatim, which is what lossless round-trips need.
 */

/** Ordered name/value attribute entry on an `XmlElement` or XML declaration. */
export interface XmlAttribute {
  name: string;
  value: string;
}

/** DOM-free XML element node preserving attribute order and direct text/CDATA content. */
export interface XmlElement {
  name: string;
  attrs: XmlAttribute[];
  children: XmlElement[];
  /** Text and CDATA content of the direct children, concatenated, entities decoded. */
  text: string;
  /** Character offset of the start tag in the source, for diagnostics. */
  offset: number;
}

/** Parsed XML document consisting of an optional `<?xml ...?>` declaration and `root` element. */
export interface XmlDocument {
  /** Attributes of the `<?xml … ?>` declaration, when present. */
  declaration: XmlAttribute[];
  root: XmlElement;
}

/** Positioned syntax error thrown by `parseXml` with 1-based `line` and `column`. */
export class XmlError extends Error {
  readonly line: number;
  readonly column: number;

  constructor(message: string, line: number, column: number) {
    super(`${message} (line ${line}, column ${column})`);
    this.name = 'XmlError';
    this.line = line;
    this.column = column;
  }
}

/** Looks up the first attribute named `name` on `element`, or `undefined` if absent. */
export function xmlAttr(element: XmlElement, name: string): string | undefined {
  return element.attrs.find((attr) => attr.name === name)?.value;
}

const NAME = /[A-Za-z_:][-A-Za-z0-9._:]*/y;
const XML_NAME_EXACT = /^[A-Za-z_:][-A-Za-z0-9._:]*$/;
/** Maximum element nesting depth accepted by `parseXml` before throwing `XmlError`. */
export const MAX_XML_DEPTH = 512;

/** True when `name` is a valid XML 1.0 attribute/element name in our supported ASCII subset. */
export function isValidXmlName(name: string): boolean {
  return XML_NAME_EXACT.test(name);
}

/** True when `cp` is allowed by XML 1.0 Fifth Edition `Char` production. */
function isValidXmlCodePoint(cp: number): boolean {
  return (
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0d ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

const PREDEFINED_ENTITIES: Record<string, string> = {
  lt: '<',
  gt: '>',
  amp: '&',
  apos: "'",
  quot: '"',
};

type Fail = (message: string, at: number) => never;

function decodeEntities(raw: string, fail: Fail): string {
  let out = '';
  let start = 0;
  for (;;) {
    const amp = raw.indexOf('&', start);
    if (amp < 0) return out + raw.slice(start);
    out += raw.slice(start, amp);
    const semi = raw.indexOf(';', amp + 1);
    if (semi < 0) fail('unterminated entity reference', amp);
    const name = raw.slice(amp + 1, semi);
    if (name.startsWith('#')) {
      const hex = name[1] === 'x';
      const digits = name.slice(hex ? 2 : 1);
      if (!(hex ? /^[0-9a-f]+$/i : /^[0-9]+$/).test(digits)) fail(`malformed character reference "&${name};"`, amp);
      const codePoint = Number.parseInt(digits, hex ? 16 : 10);
      if (!isValidXmlCodePoint(codePoint)) {
        fail(`character reference "&${name};" is out of range`, amp);
      }
      out += String.fromCodePoint(codePoint);
    } else {
      const replacement = Object.hasOwn(PREDEFINED_ENTITIES, name) ? PREDEFINED_ENTITIES[name] : undefined;
      if (replacement === undefined) fail(`unknown entity "&${name};"`, amp);
      out += replacement;
    }
    start = semi + 1;
  }
}

class Reader {
  private pos = 0;
  private readonly source: string;

  constructor(source: string) {
    this.source = source;
  }

  parse(): XmlDocument {
    if (this.source.charCodeAt(0) === 0xfeff) this.pos = 1;
    const docStart = this.pos;
    this.validateRawXmlChars(docStart);
    let declaration: XmlAttribute[] = [];
    let root: XmlElement | undefined;
    for (;;) {
      this.skipSpace();
      if (this.done()) break;
      if (this.at('<!--')) this.skipComment();
      else if (this.at('<?')) {
        const piStart = this.pos;
        const instruction = this.readProcessingInstruction(piStart === docStart && root === undefined);
        if (root === undefined && instruction.name === 'xml') declaration = instruction.attrs;
      } else if (this.at('<!')) this.fail('declarations such as DOCTYPE are not supported');
      else if (root !== undefined) this.fail('unexpected content after the root element');
      else root = this.readElement(1);
    }
    if (root === undefined) throw new XmlError('the document has no root element', 1, 1);
    return { declaration, root };
  }

  private validateRawXmlChars(start: number): void {
    for (let i = start; i < this.source.length; i++) {
      const code = this.source.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const low = this.source.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          i++;
          continue;
        }
        this.fail(
          `invalid XML 1.0 character (lone surrogate U+${code.toString(16).toUpperCase().padStart(4, '0')})`,
          i,
        );
      }
      if (code >= 0xdc00 && code <= 0xdfff) {
        this.fail(
          `invalid XML 1.0 character (lone surrogate U+${code.toString(16).toUpperCase().padStart(4, '0')})`,
          i,
        );
      }
      if (!isValidXmlCodePoint(code)) {
        this.fail(`invalid XML 1.0 character U+${code.toString(16).toUpperCase().padStart(4, '0')}`, i);
      }
    }
  }

  /* ------------------------------------------------------------ scanners */

  private done(): boolean {
    return this.pos >= this.source.length;
  }

  private at(prefix: string): boolean {
    return this.source.startsWith(prefix, this.pos);
  }

  private fail(message: string, at: number = this.pos): never {
    const lineStart = this.source.lastIndexOf('\n', at - 1) + 1;
    const line = (this.source.slice(0, at).match(/\n/g)?.length ?? 0) + 1;
    throw new XmlError(message, line, at - lineStart + 1);
  }

  private skipSpace(): void {
    for (;;) {
      const char = this.source[this.pos];
      if (char === undefined || !' \t\n\r'.includes(char)) return;
      this.pos++;
    }
  }

  private readName(): string {
    NAME.lastIndex = this.pos;
    const match = NAME.exec(this.source);
    if (match === null) this.fail('expected a name');
    this.pos = NAME.lastIndex;
    return match[0];
  }

  private skipComment(): void {
    const contentStart = this.pos + 4;
    const end = this.source.indexOf('-->', contentStart);
    if (end < 0) this.fail('unterminated comment');
    const body = this.source.slice(contentStart, end);
    const badDoubleDash = body.indexOf('--');
    if (badDoubleDash >= 0) this.fail('comment cannot contain "--"', contentStart + badDoubleDash);
    if (body.endsWith('-')) this.fail('comment cannot end with "--->"', end - 1);
    this.pos = end + 3;
  }

  private readProcessingInstruction(allowXmlDecl: boolean): { name: string; attrs: XmlAttribute[] } {
    const piStart = this.pos;
    this.pos += 2;
    const name = this.readName();
    if (name.toLowerCase() === 'xml' && (!allowXmlDecl || name !== 'xml')) {
      this.fail('XML declaration is only allowed at the very start of the document', piStart);
    }
    const attrs: XmlAttribute[] = [];
    for (;;) {
      const beforeSpace = this.pos;
      this.skipSpace();
      if (this.done()) this.fail(`processing instruction "<?${name}" is not closed`);
      if (this.at('?>')) {
        this.pos += 2;
        return { name, attrs };
      }
      const attrStart = this.pos;
      const attrName = this.readName();
      if (attrStart === beforeSpace) {
        this.fail(`expected whitespace before attribute "${attrName}" in "<?${name}"`, attrStart);
      }
      this.skipSpace();
      if (!this.at('=')) this.fail(`expected "=" after attribute "${attrName}" in "<?${name}"`);
      this.pos++;
      this.skipSpace();
      attrs.push({ name: attrName, value: this.readAttrValue(`<?${name}`, attrName) });
    }
  }

  /** Value of an attribute up to the closing quote; `this.pos` is on the opening quote. */
  private readAttrValue(owner: string, attrName: string): string {
    const quote = this.source[this.pos];
    if (quote !== '"' && quote !== "'") this.fail(`expected a quoted value for attribute "${attrName}" in <${owner}>`);
    const valueStart = this.pos + 1;
    const end = this.source.indexOf(quote, valueStart);
    if (end < 0) this.fail(`unterminated value of attribute "${attrName}" in <${owner}>`);
    const raw = this.source.slice(valueStart, end);
    this.pos = end + 1;
    if (raw.includes('<'))
      this.fail(`attribute "${attrName}" in <${owner}> contains "<"`, valueStart + raw.indexOf('<'));
    // XML attribute-value normalisation: literal whitespace becomes a single space.
    return decodeEntities(raw.replace(/[\t\n\r]/g, ' '), (message, at) => this.fail(message, valueStart + at));
  }

  /* ------------------------------------------------------------ elements */

  private readElement(depth: number): XmlElement {
    const offset = this.pos;
    if (depth > MAX_XML_DEPTH) this.fail(`maximum XML nesting depth (${MAX_XML_DEPTH}) exceeded`, offset);
    this.pos++; // '<'
    const name = this.readName();
    const attrs: XmlAttribute[] = [];
    let hasChildren = true;
    for (;;) {
      const beforeSpace = this.pos;
      this.skipSpace();
      if (this.done()) this.fail(`unexpected end of document inside <${name}>`);
      if (this.at('>')) {
        this.pos++;
        break;
      }
      if (this.at('/>')) {
        this.pos += 2;
        hasChildren = false;
        break;
      }
      const attrStart = this.pos;
      const attrName = this.readName();
      if (attrStart === beforeSpace) {
        this.fail(`expected whitespace before attribute "${attrName}" in <${name}>`, attrStart);
      }
      this.skipSpace();
      if (!this.at('=')) this.fail(`expected "=" after attribute "${attrName}" in <${name}>`);
      this.pos++;
      this.skipSpace();
      const value = this.readAttrValue(name, attrName);
      if (attrs.some((attr) => attr.name === attrName))
        this.fail(`attribute "${attrName}" is repeated in <${name}>`, offset);
      attrs.push({ name: attrName, value });
    }
    if (!hasChildren) return { name, attrs, children: [], text: '', offset };

    const children: XmlElement[] = [];
    let text = '';
    for (;;) {
      if (this.done()) this.fail(`element <${name}> is not closed`, offset);
      if (this.at('</')) {
        this.pos += 2;
        const closing = this.readName();
        this.skipSpace();
        if (!this.at('>')) this.fail(`malformed closing tag </${closing}>`);
        this.pos++;
        if (closing !== name) this.fail(`closing tag </${closing}> does not match <${name}>`, offset);
        break;
      }
      if (this.at('<!--')) {
        this.skipComment();
      } else if (this.at('<![CDATA[')) {
        this.pos += 9;
        const end = this.source.indexOf(']]>', this.pos);
        if (end < 0) this.fail('unterminated CDATA section');
        text += this.source.slice(this.pos, end);
        this.pos = end + 3;
      } else if (this.at('<?')) {
        this.readProcessingInstruction(false);
      } else if (this.at('<!')) {
        this.fail('declarations are not supported inside elements');
      } else if (this.at('<')) {
        children.push(this.readElement(depth + 1));
      } else {
        const textStart = this.pos;
        const end = this.source.indexOf('<', textStart);
        const stop = end < 0 ? this.source.length : end;
        const raw = this.source.slice(textStart, stop);
        const cdataEnd = raw.indexOf(']]>');
        if (cdataEnd >= 0) this.fail('character data cannot contain "]]>"', textStart + cdataEnd);
        text += decodeEntities(raw, (message, at) => this.fail(message, textStart + at));
        this.pos = stop;
      }
    }
    return { name, attrs, children, text, offset };
  }
}

/** Parses an XML document. Line endings are normalised to "\n" as XML requires. */
export function parseXml(source: string): XmlDocument {
  return new Reader(source.replace(/\r\n?/g, '\n')).parse();
}

/* -------------------------------------------------------------- writer */

/** Removes characters XML 1.0 forbids (control characters, non-characters, and lone surrogates). */
export function stripInvalidXmlChars(text: string): string {
  let out = '';
  let segmentStart = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        i++;
        continue;
      }
      if (i > segmentStart) out += text.slice(segmentStart, i);
      segmentStart = i + 1;
      continue;
    }
    if ((code >= 0xdc00 && code <= 0xdfff) || !isValidXmlCodePoint(code)) {
      if (i > segmentStart) out += text.slice(segmentStart, i);
      segmentStart = i + 1;
    }
  }
  if (segmentStart === 0) return text;
  return segmentStart < text.length ? out + text.slice(segmentStart) : out;
}

/**
 * Escapes text for element content or attribute values. Characters the target charset
 * cannot hold become numeric references (the way Qt's XML writer handles them);
 * characters XML forbids are dropped.
 */
export function escapeXml(value: string, attribute: boolean, canEncode: (codePoint: number) => boolean): string {
  let out = '';
  for (const char of stripInvalidXmlChars(value)) {
    switch (char) {
      case '&':
        out += '&amp;';
        continue;
      case '<':
        out += '&lt;';
        continue;
      case '>':
        out += '&gt;';
        continue;
      case '"':
        out += attribute ? '&quot;' : '"';
        continue;
      case '\t':
        out += attribute ? '&#9;' : '\t';
        continue;
      case '\n':
        out += attribute ? '&#10;' : '\n';
        continue;
      case '\r':
        out += attribute ? '&#13;' : '\r';
        continue;
    }
    const codePoint = char.codePointAt(0) ?? 0;
    out += canEncode(codePoint) ? char : `&#${codePoint};`;
  }
  return out;
}

/**
 * Writes one indented XML tree. Every element is written with its children on separate
 * lines, except `textLeaf`, which keeps a single text child on the element's own line.
 */
export class XmlWriter {
  private readonly parts: string[] = [];
  private depth = 0;
  private readonly canEncode: (codePoint: number) => boolean;

  constructor(canEncode: (codePoint: number) => boolean) {
    this.canEncode = canEncode;
  }

  declaration(encoding: string): this {
    this.parts.push(`<?xml version="1.0" encoding="${encoding}"?>\n`);
    return this;
  }

  private attrs(attrs: readonly (readonly [string, string])[]): string {
    let out = '';
    for (const [name, value] of attrs) out += ` ${name}="${escapeXml(value, true, this.canEncode)}"`;
    return out;
  }

  start(name: string, attrs: readonly (readonly [string, string])[]): this {
    this.parts.push(`${'    '.repeat(this.depth++)}<${name}${this.attrs(attrs)}>\n`);
    return this;
  }

  end(name: string): this {
    if (this.depth === 0) throw new XmlError(`cannot close <${name}>: no open element`, 1, 1);
    this.parts.push(`${'    '.repeat(--this.depth)}</${name}>\n`);
    return this;
  }

  /** An element without children. */
  empty(name: string, attrs: readonly (readonly [string, string])[]): this {
    this.parts.push(`${'    '.repeat(this.depth)}<${name}${this.attrs(attrs)}/>\n`);
    return this;
  }

  /** An element whose only child is a text node, with the entities escaped. */
  textLeaf(name: string, attrs: readonly (readonly [string, string])[], text: string): this {
    const body = escapeXml(text, false, this.canEncode);
    this.parts.push(`${'    '.repeat(this.depth)}<${name}${this.attrs(attrs)}>${body}</${name}>\n`);
    return this;
  }

  /** An element whose only child is the given markup, written verbatim (for CDATA). */
  rawLeaf(name: string, attrs: readonly (readonly [string, string])[], raw: string): this {
    this.parts.push(
      `${'    '.repeat(this.depth)}<${name}${this.attrs(attrs)}>${stripInvalidXmlChars(raw)}</${name}>\n`,
    );
    return this;
  }

  toString(): string {
    return this.parts.join('');
  }
}
