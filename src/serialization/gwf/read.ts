import { NO_PARENT, addElement, createDocument } from '../../core/document.ts';
import {
  classifyLegacyIdtf,
  type Point,
  type ScgBus,
  type ScgContour,
  type ScgDocument,
  type ScgNode,
  type ScgPair,
  type ScgText,
} from '../../core/model.ts';
import { gwfNodeTypeToScType, gwfPairTypeToScType } from './types.ts';
import { EncodingError, decodeXmlBytes, type DecodedText } from '../text/encoding.ts';
import { parseXml, xmlAttr, XmlError, type XmlElement } from '../xml/xml.ts';
import {
  BUS_ATTRS,
  CONTOUR_ATTRS,
  CONTENT_ATTRS,
  CONTENT_EXTRA_PREFIX,
  CONTENT_KIND_BY_GWF,
  GWF_EXTRA_PREFIX,
  GWF_IDTF_POS_KEY,
  GWF_LEGACY_TYPE_KEY,
  GWF_VERSIONS,
  NODE_ATTRS,
  PAIR_ATTRS,
  type GwfVersion,
} from './format.ts';

/** Fatal structural error thrown by `readGwf` / `writeGwf` on malformed or unsupported GWF inputs. */
export class GwfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GwfError';
  }
}

/** Decoded `ScgDocument` and non-fatal import warnings returned by `readGwf`. */
export interface GwfReadResult {
  document: ScgDocument;
  /** Non-fatal oddities noticed while reading. */
  warnings: string[];
}

/**
 * Reads a GWF file (versions 1.6 and 2.0, UTF-8 or windows-1251).
 *
 * Throws GwfError for structurally broken files. Broken *references* (a pair whose end
 * object is missing, a bus without an owner node…) are not an error here — KBE loads the
 * rest of such a file too — so run `validateDocument` on the result to find them.
 */
export function readGwf(bytes: Uint8Array): GwfReadResult {
  let decoded: DecodedText;
  try {
    decoded = decodeXmlBytes(bytes);
  } catch (error) {
    if (error instanceof EncodingError || error instanceof RangeError) {
      throw new GwfError(`Unsupported or invalid text encoding: ${error.message}`);
    }
    throw error;
  }
  let root: XmlElement;
  try {
    root = parseXml(decoded.text).root;
  } catch (error) {
    if (error instanceof XmlError) throw new GwfError(`Not well-formed XML: ${error.message}`);
    throw error;
  }
  if (root.name !== 'GWF') throw new GwfError(`Not a GWF document: the root element is <${root.name}>`);

  const version = xmlAttr(root, 'version');
  if (version === undefined || !(GWF_VERSIONS as readonly string[]).includes(version)) {
    throw new GwfError(`Unsupported GWF version "${version ?? ''}" (only 1.6 and 2.0 exist)`);
  }

  const document = createDocument({ gwf: { version: version as GwfVersion, encoding: decoded.encoding } });
  const sector = root.children.find((child) => child.name === 'staticSector');
  if (sector === undefined) throw new GwfError('The document has no <staticSector> element');

  const warnings: string[] = [];
  // KBE collects objects by tag name, so the order of objects in the file carries no meaning.
  for (const element of sector.children) {
    let object: ScgNode | ScgPair | ScgBus | ScgContour;
    switch (element.name) {
      case 'node':
        object = readNode(element, warnings);
        break;
      case 'arc':
      case 'pair':
        object = readPair(element, warnings);
        break;
      case 'bus':
        object = readBus(element, warnings);
        break;
      case 'contour':
        object = readContour(element, warnings);
        break;
      default:
        warnings.push(`Element <${element.name}> is not part of GWF and was ignored`);
        continue;
    }
    if (document.elements.has(object.id)) throw new GwfError(`Duplicate id "${object.id}" (${where(element)})`);
    addElement(document, object);
  }
  return { document, warnings };
}

/* ------------------------------------------------------------ helpers */

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const INTEGER = /^[+-]?\d+$/;

/** Human-readable reference to an element for error messages, e.g. `<arc id="123">`. */
function where(element: XmlElement, context?: string): string {
  const id = xmlAttr(element, 'id');
  const name = id === undefined ? `<${element.name}>` : `<${element.name} id="${id}">`;
  return context === undefined ? name : `${name} in ${context}`;
}

function requireAttr(element: XmlElement, name: string, context?: string): string {
  const value = xmlAttr(element, name);
  if (value === undefined) throw new GwfError(`${where(element, context)} has no "${name}" attribute`);
  return value;
}

function numberAttr(element: XmlElement, name: string, context?: string): number | undefined {
  const raw = xmlAttr(element, name)?.trim();
  if (raw === undefined) return undefined;
  if (!NUMBER.test(raw)) throw new GwfError(`${where(element, context)}: "${name}" is not a number ("${raw}")`);
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new GwfError(`${where(element, context)}: "${name}" is out of finite number range ("${raw}")`);
  }
  return value;
}

function requireNumber(element: XmlElement, name: string, context?: string): number {
  const value = numberAttr(element, name, context);
  if (value === undefined) throw new GwfError(`${where(element, context)} has no "${name}" attribute`);
  return value;
}

function intAttr(element: XmlElement, name: string, context?: string): number {
  const raw = requireAttr(element, name, context).trim();
  if (!INTEGER.test(raw)) throw new GwfError(`${where(element, context)}: "${name}" is not an integer ("${raw}")`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new GwfError(`${where(element, context)}: "${name}" is out of safe integer range ("${raw}")`);
  }
  return value;
}

function setExtraProperty(target: Record<string, string>, key: string, value: string): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function mergeExtras(
  first: Record<string, string> | undefined,
  second: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (first === undefined) return second;
  if (second === undefined) return first;
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(first)) setExtraProperty(merged, key, value);
  for (const [key, value] of Object.entries(second)) setExtraProperty(merged, key, value);
  return merged;
}

/** GWF attributes the model does not interpret, preserved verbatim as `extra`. */
function readExtra(
  element: XmlElement,
  known: ReadonlySet<string>,
  warnings: string[],
  prefix = '',
  context?: string,
): Record<string, string> | undefined {
  let extra: Record<string, string> | undefined;
  for (const attr of element.attrs) {
    if (known.has(attr.name)) continue;
    const isReserved =
      attr.name.startsWith(GWF_EXTRA_PREFIX) ||
      (prefix === '' && (attr.name.startsWith(CONTENT_EXTRA_PREFIX) || attr.name.startsWith('content:')));
    if (isReserved) {
      warnings.push(`${where(element, context)}: reserved attribute "${attr.name}" was ignored`);
      continue;
    }
    extra ??= {};
    setExtraProperty(extra, prefix + attr.name, attr.value);
  }
  return extra;
}

function readText(element: XmlElement): ScgText {
  const text: ScgText = {};
  // A field missing in the file stays missing: it means "renderer's default" when written back.
  const set = (key: keyof ScgText, value: number | string | undefined): void => {
    if (value !== undefined) Object.assign(text, { [key]: value });
  };
  set('left', numberAttr(element, 'left'));
  set('top', numberAttr(element, 'top'));
  set('right', numberAttr(element, 'right'));
  set('bottom', numberAttr(element, 'bottom'));
  set('color', numberAttr(element, 'textColor'));
  set('angle', numberAttr(element, 'text_angle'));
  set('font', xmlAttr(element, 'text_font'));
  set('fontSize', numberAttr(element, 'font_size'));
  return text;
}

function readObjectBase(
  element: XmlElement,
): Pick<ScgNode, 'id' | 'systemIdtf' | 'mainIdtfs' | 'parentId' | 'shapeColor' | 'text'> {
  const classified = classifyLegacyIdtf(requireAttr(element, 'idtf'));
  const id = requireAttr(element, 'id');
  if (id === '' || id === NO_PARENT) {
    throw new GwfError(`${where(element)}: invalid "id" attribute ("${id}")`);
  }
  return {
    id,
    systemIdtf: classified.systemIdtf,
    mainIdtfs: classified.mainIdtfs,
    parentId: requireAttr(element, 'parent'),
    shapeColor: numberAttr(element, 'shapeColor') ?? 0,
    text: readText(element),
  };
}

function readPoints(element: XmlElement): Point[] {
  const container = element.children.find((child) => child.name === 'points');
  if (container === undefined) return [];
  const context = where(element);
  return container.children
    .filter((child) => child.name === 'point')
    .map((point) => ({ x: requireNumber(point, 'x', context), y: requireNumber(point, 'y', context) }));
}

/* ------------------------------------------------------------ elements */

function readNode(element: XmlElement, warnings: string[]): ScgNode {
  const context = where(element);
  const base = readObjectBase(element);
  const typeRaw = requireAttr(element, 'type');

  const content = element.children.find((child) => child.name === 'content');
  if (content === undefined) throw new GwfError(`${context} has no <content> element`);

  const kindRaw = requireAttr(content, 'type', context).trim();
  const kind = Object.hasOwn(CONTENT_KIND_BY_GWF, kindRaw) ? CONTENT_KIND_BY_GWF[kindRaw] : undefined;
  if (kind === undefined)
    throw new GwfError(`${context}: <content> type "${kindRaw}" is not supported (KBE understands 0–4)`);

  const mapped = gwfNodeTypeToScType(typeRaw, kind !== 'empty');
  if (mapped === undefined) throw new GwfError(`${context}: unknown node type "${typeRaw}"`);
  if (mapped.warning !== undefined) warnings.push(mapped.warning);

  // `content_visibility` (current KBE) supersedes `show_content` on the node (GWF 1.6).
  const visibility = xmlAttr(content, 'content_visibility') ?? xmlAttr(element, 'show_content');
  if (visibility !== undefined && visibility !== 'true' && visibility !== 'false') {
    throw new GwfError(`${context}: content visibility must be "true" or "false" ("${visibility}")`);
  }

  const objectExtra = readExtra(element, NODE_ATTRS, warnings);
  const contentExtra = readExtra(content, CONTENT_ATTRS, warnings, CONTENT_EXTRA_PREFIX, context);
  let extra = mergeExtras(objectExtra, contentExtra);

  if (xmlAttr(element, 'idtf_pos') !== undefined) {
    const idtfPos = intAttr(element, 'idtf_pos');
    if (idtfPos !== 0) {
      extra ??= {};
      setExtraProperty(extra, GWF_IDTF_POS_KEY, String(idtfPos));
    }
  }

  return {
    kind: 'node',
    ...base,
    scType: mapped.scType,
    pos: { x: requireNumber(element, 'x'), y: requireNumber(element, 'y') },
    content: {
      kind,
      mimeType: requireAttr(content, 'mime_type', context),
      fileName: xmlAttr(content, 'file_name') ?? '',
      visible: visibility !== 'false',
      // KBE stores binary content as base64 split into lines and everything else as verbatim text.
      data: kind === 'data' ? content.text.replace(/\s+/g, '') : kind === 'empty' ? '' : content.text,
    },
    ...(extra === undefined ? {} : { extra }),
  };
}

function readPair(element: XmlElement, warnings: string[]): ScgPair {
  const context = where(element);
  const base = readObjectBase(element);
  const typeRaw = requireAttr(element, 'type');
  const mapped = gwfPairTypeToScType(typeRaw);
  if (mapped === undefined) throw new GwfError(`${context}: unknown pair type "${typeRaw}"`);
  if (mapped.warning !== undefined) warnings.push(mapped.warning);

  // Validated so that corrupt files are caught, but not kept: KBE ignores these on load
  // and writes fresh values on save (see `anchorOf` in write.ts).
  for (const name of ['b_x', 'b_y', 'e_x', 'e_y']) numberAttr(element, name);

  let extra = readExtra(element, PAIR_ATTRS, warnings);
  if (mapped.legacyTemporalFuzzy) {
    extra ??= {};
    setExtraProperty(extra, GWF_LEGACY_TYPE_KEY, typeRaw);
  }
  return {
    kind: 'pair',
    ...base,
    scType: mapped.scType,
    beginId: requireAttr(element, 'id_b'),
    endId: requireAttr(element, 'id_e'),
    beginDot: requireNumber(element, 'dotBBalance'),
    endDot: requireNumber(element, 'dotEBalance'),
    points: readPoints(element),
    ...(extra === undefined ? {} : { extra }),
  };
}

function readBus(element: XmlElement, warnings: string[]): ScgBus {
  const base = readObjectBase(element);
  const first = { x: requireNumber(element, 'b_x'), y: requireNumber(element, 'b_y') };
  const last = { x: requireNumber(element, 'e_x'), y: requireNumber(element, 'e_y') };
  const extra = readExtra(element, BUS_ATTRS, warnings);
  return {
    kind: 'bus',
    ...base,
    ownerId: requireAttr(element, 'owner'),
    // GWF stores the two end points as attributes and only the middle ones as <point> elements.
    points: [first, ...readPoints(element), last],
    ...(extra === undefined ? {} : { extra }),
  };
}

function readContour(element: XmlElement, warnings: string[]): ScgContour {
  const extra = readExtra(element, CONTOUR_ATTRS, warnings);
  return {
    kind: 'contour',
    ...readObjectBase(element),
    points: readPoints(element),
    ...(extra === undefined ? {} : { extra }),
  };
}
