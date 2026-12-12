import {
  getDisplayIdtf,
  type ScgDocument,
  type ScgElement,
  type Point,
  type ScgBus,
  type ScgContour,
  type ScgNode,
  type ScgPair,
  type ScgText,
} from '../../core/model.ts';
import { isGwfArcScType, scTypeToGwfNodeType, scTypeToGwfPairType } from './types.ts';
import { byteEncoding, type ByteEncoding, type ByteEncodingName } from '../text/encoding.ts';
import { XmlWriter } from '../xml/xml.ts';
import {
  CONTENT_EXTRA_PREFIX,
  CONTENT_GWF_BY_KIND,
  GWF_EXTRA_PREFIX,
  GWF_IDTF_POS_KEY,
  isLegacyTemporalFuzzyPair,
  type GwfVersion,
} from './format.ts';
import { GwfError } from './read.ts';

/** Dialect version and byte encoding overrides accepted by `writeGwf` / `writeGwfWithWarnings`. */
export interface GwfWriteOptions {
  /** Dialect label to write; defaults to the one the document was read with. */
  version?: GwfVersion;
  /** Output charset; defaults to the one the document was read with. */
  encoding?: ByteEncodingName;
}

/** Encoded GWF bytes plus any OSTIS 0.10-to-GWF downgrade warnings from `writeGwfWithWarnings`. */
export interface GwfWriteResult {
  readonly bytes: Uint8Array;
  readonly warnings: string[];
}

type Attrs = [string, string][];

/**
 * Writes the document as GWF bytes that KBE opens: objects go in document order (KBE
 * reads them by tag name, so the order does not matter to it), attributes in the order
 * KBE's own writer uses.
 */
export function writeGwf(document: ScgDocument, options: GwfWriteOptions = {}): Uint8Array {
  return writeGwfWithWarnings(document, options).bytes;
}

/**
 * Writes the document as GWF bytes and returns any lossy-downgrade warnings for
 * OSTIS 0.10 types that legacy GWF 1.6/2.0 cannot represent directly.
 */
export function writeGwfWithWarnings(document: ScgDocument, options: GwfWriteOptions = {}): GwfWriteResult {
  const encoding = byteEncoding(options.encoding ?? document.gwf?.encoding ?? 'utf-8');
  const warnings: string[] = [];
  const version = options.version ?? document.gwf?.version ?? '2.0';
  const bytes = encoding.encode(gwfToXml(document, version, encoding, warnings));
  return { bytes, warnings };
}

/** The document as GWF text, before charset encoding. */
export function gwfToXml(
  document: ScgDocument,
  version: GwfVersion,
  encoding: ByteEncoding,
  warnings?: string[],
): string {
  const writer = new XmlWriter(encoding.canEncode);
  writer
    .declaration(encoding.xmlLabel)
    .start('GWF', [['version', version]])
    .start('staticSector', []);

  const busOwners = new Set<string>();
  for (const element of document.elements.values()) if (element.kind === 'bus') busOwners.add(element.ownerId);

  for (const element of document.elements.values()) {
    switch (element.kind) {
      case 'node':
        writeNode(writer, element, version, busOwners, encoding, warnings);
        break;
      case 'pair':
        writePair(writer, document, element, warnings);
        break;
      case 'bus':
        writeBus(writer, element);
        break;
      case 'contour':
        writeContour(writer, element);
        break;
    }
  }

  writer.end('staticSector').end('GWF');
  return writer.toString();
}

/* ------------------------------------------------------------ helpers */

/** Formats a number for an attribute; non-finite values would make the file unreadable. */
function num(value: number, element: ScgElement): string {
  if (!Number.isFinite(value)) throw new GwfError(`Element "${element.id}": ${value} cannot be written to GWF`);
  return String(value);
}

function textAttrs(text: ScgText): Attrs {
  const attrs: Attrs = [];
  const push = (name: string, value: number | string | undefined): void => {
    if (value !== undefined) attrs.push([name, String(value)]);
  };
  push('left', text.left);
  push('top', text.top);
  push('right', text.right);
  push('bottom', text.bottom);
  push('textColor', text.color);
  push('text_angle', text.angle);
  push('text_font', text.font);
  push('font_size', text.fontSize);
  return attrs;
}

function extraAttrs(extra: Record<string, string> | undefined, prefix = ''): Attrs {
  if (extra === undefined) return [];
  const attrs: Attrs = [];
  for (const [name, value] of Object.entries(extra)) {
    if (prefix === '') {
      if (!name.startsWith(CONTENT_EXTRA_PREFIX) && !name.startsWith(GWF_EXTRA_PREFIX)) attrs.push([name, value]);
    } else if (name.startsWith(prefix)) {
      attrs.push([name.slice(prefix.length), value]);
    }
  }
  return attrs;
}

/** Attributes every object has, in the order GwfStreamWriter::writeObjectAttributes writes them. */
function objectAttrs(element: ScgElement, type: string): Attrs {
  return [
    ['type', type],
    ['idtf', getDisplayIdtf(element)],
    ['shapeColor', num(element.shapeColor, element)],
    ['id', element.id],
    ['parent', element.parentId],
    ...textAttrs(element.text),
  ];
}

function writePoints(writer: XmlWriter, element: ScgElement, points: Point[]): void {
  if (points.length === 0) {
    writer.empty('points', []);
    return;
  }
  writer.start('points', []);
  for (const point of points)
    writer.empty('point', [
      ['x', num(point.x, element)],
      ['y', num(point.y, element)],
    ]);
  writer.end('points');
}

/**
 * Position KBE reports for an object in a pair's `b_x/b_y` and `e_x/e_y`: the scene
 * position of a node, the centre of a contour's bounding box, and the origin for a bus
 * (whose points are stored in scene coordinates). KBE never reads these values back.
 */
function anchorOf(document: ScgDocument, id: string): Point {
  const element = document.elements.get(id);
  if (element?.kind === 'node') return element.pos;
  if (element?.kind === 'contour') {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const point of element.points) {
      minX = Math.min(minX, point.x);
      minY = Math.min(minY, point.y);
      maxX = Math.max(maxX, point.x);
      maxY = Math.max(maxY, point.y);
    }
    return { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
  }
  return { x: 0, y: 0 };
}

/* ------------------------------------------------------------ elements */

function writeNode(
  writer: XmlWriter,
  node: ScgNode,
  version: GwfVersion,
  busOwners: ReadonlySet<string>,
  encoding: ByteEncoding,
  warnings?: string[],
): void {
  const mapped = scTypeToGwfNodeType(node.scType);
  if (mapped.warning !== undefined && warnings !== undefined) {
    warnings.push(`Node "${node.id}": ${mapped.warning}`);
  }
  const attrs: Attrs = [
    ...objectAttrs(node, mapped.gwfType),
    ['x', num(node.pos.x, node)],
    ['y', num(node.pos.y, node)],
    ['haveBus', busOwners.has(node.id) ? 'true' : 'false'],
    ['idtf_pos', node.extra?.[GWF_IDTF_POS_KEY] ?? '0'],
  ];
  if (version === '1.6') attrs.push(['show_content', node.content.visible ? 'true' : 'false']);
  attrs.push(...extraAttrs(node.extra));

  const content = node.content;
  const contentAttrs: Attrs = [
    ['type', CONTENT_GWF_BY_KIND[content.kind]],
    ['mime_type', content.mimeType],
    ['content_visibility', content.visible ? 'true' : 'false'],
    ['file_name', content.fileName],
    ...extraAttrs(node.extra, CONTENT_EXTRA_PREFIX),
  ];

  writer.start('node', attrs);
  if (content.data === '') {
    writer.empty('content', contentAttrs);
  } else if (content.kind === 'data') {
    // Base64 as plain text, without line breaks: the reader removes them, so the payload
    // is normalised the same way here whatever the caller passes in.
    writer.textLeaf('content', contentAttrs, content.data.replace(/\s+/g, ''));
  } else if (content.data.includes(']]>')) {
    // Escaped text instead of CDATA: KBE reads only the *first* child of <content>,
    // so splitting the payload into several nodes would truncate it there.
    writer.textLeaf('content', contentAttrs, content.data);
  } else {
    // CDATA cannot hold character references, so this is the one place where the charset
    // may be too small for the content.
    if (!encoding.canEncodeAll(content.data)) {
      throw new GwfError(`Node "${node.id}": its content cannot be written in ${encoding.name}; use UTF-8`);
    }
    writer.rawLeaf('content', contentAttrs, `<![CDATA[${content.data}]]>`);
  }
  writer.end('node');
}

function writePair(writer: XmlWriter, document: ScgDocument, pair: ScgPair, warnings?: string[]): void {
  const begin = anchorOf(document, pair.beginId);
  const end = anchorOf(document, pair.endId);
  const tag = isGwfArcScType(pair.scType) ? 'arc' : 'pair';
  const mapped = scTypeToGwfPairType(pair.scType, isLegacyTemporalFuzzyPair(pair));
  if (mapped.warning !== undefined && warnings !== undefined) {
    warnings.push(`Pair "${pair.id}": ${mapped.warning}`);
  }
  writer.start(tag, [
    ...objectAttrs(pair, mapped.gwfType),
    ['id_b', pair.beginId],
    ['id_e', pair.endId],
    ['b_x', num(begin.x, pair)],
    ['b_y', num(begin.y, pair)],
    ['e_x', num(end.x, pair)],
    ['e_y', num(end.y, pair)],
    ['dotBBalance', num(pair.beginDot, pair)],
    ['dotEBalance', num(pair.endDot, pair)],
    ...extraAttrs(pair.extra),
  ]);
  writePoints(writer, pair, pair.points);
  writer.end(tag);
}

function writeBus(writer: XmlWriter, bus: ScgBus): void {
  const first = bus.points[0] ?? { x: 0, y: 0 };
  const last = bus.points.at(-1) ?? { x: 0, y: 0 };
  writer.start('bus', [
    ...objectAttrs(bus, ''),
    ['owner', bus.ownerId],
    ['b_x', num(first.x, bus)],
    ['b_y', num(first.y, bus)],
    ['e_x', num(last.x, bus)],
    ['e_y', num(last.y, bus)],
    ...extraAttrs(bus.extra),
  ]);
  // GWF keeps the two end points as attributes and only the middle ones as <point> elements.
  writePoints(writer, bus, bus.points.length >= 2 ? bus.points.slice(1, -1) : []);
  writer.end('bus');
}

function writeContour(writer: XmlWriter, contour: ScgContour): void {
  writer.start('contour', [...objectAttrs(contour, ''), ...extraAttrs(contour.extra)]);
  writePoints(writer, contour, contour.points);
  writer.end('contour');
}
