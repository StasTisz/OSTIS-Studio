/*
 * Canonical 16-bit OSTIS 0.10 ScType bitmasks and bit-consistency validator.
 * Pure ES2023 without DOM or external dependencies; compiled under `tsconfig.core.json`.
 */

/* ----------------------------------------------------- bit constants */

/** Unknown / unspecified sc-type (`0x0`). */
export const SC_TYPE_UNKNOWN = 0x0;
/** Base sc-node bit (`0x1`). */
export const SC_TYPE_NODE = 0x1;
/** Base sc-connector bit (`0x4000`). */
export const SC_TYPE_CONNECTOR = 0x4000;
/** Undirected common edge (`SC_TYPE_CONNECTOR | 0x4`). */
export const SC_TYPE_COMMON_EDGE = SC_TYPE_CONNECTOR | 0x4;
/** Directed sc-arc bit (`SC_TYPE_CONNECTOR | 0x8000`). */
export const SC_TYPE_ARC = SC_TYPE_CONNECTOR | 0x8000;
/** Directed common (binary) arc (`SC_TYPE_ARC | 0x8`). */
export const SC_TYPE_COMMON_ARC = SC_TYPE_ARC | 0x8;
/** Directed membership (accessory) arc (`SC_TYPE_ARC | 0x10`). */
export const SC_TYPE_MEMBERSHIP_ARC = SC_TYPE_ARC | 0x10;

/** Constant element modifier bit (`0x20`). */
export const SC_TYPE_CONST = 0x20;
/** Variable element modifier bit (`0x40`). */
export const SC_TYPE_VAR = 0x40;

/** Positive membership arc (`SC_TYPE_MEMBERSHIP_ARC | 0x80`). */
export const SC_TYPE_POS_ARC = SC_TYPE_MEMBERSHIP_ARC | 0x80;
/** Negative membership arc (`SC_TYPE_MEMBERSHIP_ARC | 0x100`). */
export const SC_TYPE_NEG_ARC = SC_TYPE_MEMBERSHIP_ARC | 0x100;
/** Fuzzy membership arc (`SC_TYPE_MEMBERSHIP_ARC | 0x200`). */
export const SC_TYPE_FUZ_ARC = SC_TYPE_MEMBERSHIP_ARC | 0x200;
/** Temporary membership arc (`SC_TYPE_MEMBERSHIP_ARC | 0x400`). */
export const SC_TYPE_TEMP_ARC = SC_TYPE_MEMBERSHIP_ARC | 0x400;
/** Permanent membership arc (`SC_TYPE_MEMBERSHIP_ARC | 0x800`). */
export const SC_TYPE_PERM_ARC = SC_TYPE_MEMBERSHIP_ARC | 0x800;
/** Actual membership arc (`SC_TYPE_MEMBERSHIP_ARC | 0x1000`). */
export const SC_TYPE_ACTUAL_ARC = SC_TYPE_MEMBERSHIP_ARC | 0x1000;
/** Inactual membership arc (`SC_TYPE_MEMBERSHIP_ARC | 0x2000`). */
export const SC_TYPE_INACTUAL_ARC = SC_TYPE_MEMBERSHIP_ARC | 0x2000;

/** Actual temporary membership arc (`SC_TYPE_ACTUAL_ARC | SC_TYPE_TEMP_ARC`). */
export const SC_TYPE_ACTUAL_TEMP_ARC = SC_TYPE_ACTUAL_ARC | SC_TYPE_TEMP_ARC;
/** Inactual temporary membership arc (`SC_TYPE_INACTUAL_ARC | SC_TYPE_TEMP_ARC`). */
export const SC_TYPE_INACTUAL_TEMP_ARC = SC_TYPE_INACTUAL_ARC | SC_TYPE_TEMP_ARC;

/** Content-bearing sc-link node (`SC_TYPE_NODE | 0x2`). */
export const SC_TYPE_NODE_LINK = SC_TYPE_NODE | 0x2;
/** Tuple sc-node (`sc_node_tuple`, `SC_TYPE_NODE | 0x80`). */
export const SC_TYPE_NODE_TUPLE = SC_TYPE_NODE | 0x80;
/** Structure sc-node (`sc_node_structure`, `SC_TYPE_NODE | 0x100`). */
export const SC_TYPE_NODE_STRUCTURE = SC_TYPE_NODE | 0x100;
/** Role relation sc-node (`sc_node_role_relation`, `SC_TYPE_NODE | 0x200`). */
export const SC_TYPE_NODE_ROLE = SC_TYPE_NODE | 0x200;
/** Non-role relation sc-node (`sc_node_non_role_relation`, `SC_TYPE_NODE | 0x400`). */
export const SC_TYPE_NODE_NON_ROLE = SC_TYPE_NODE | 0x400;
/** Class sc-node (`sc_node_class`, `SC_TYPE_NODE | 0x800`). */
export const SC_TYPE_NODE_CLASS = SC_TYPE_NODE | 0x800;
/** Superclass / abstract sc-node (`sc_node_superclass`, `SC_TYPE_NODE | 0x1000`). */
export const SC_TYPE_NODE_SUPERCLASS = SC_TYPE_NODE | 0x1000;
/** Material entity sc-node (`sc_node_material`, `SC_TYPE_NODE | 0x2000`). */
export const SC_TYPE_NODE_MATERIAL = SC_TYPE_NODE | 0x2000;
/** Link-class sc-node (`sc_link_class`, `SC_TYPE_NODE_LINK | SC_TYPE_NODE_CLASS`). */
export const SC_TYPE_NODE_LINK_CLASS = SC_TYPE_NODE_LINK | SC_TYPE_NODE_CLASS;

/* ------------------------------------------------------------- masks */

/** Mask selecting base element kind bits (node vs connector). */
export const SC_TYPE_ELEMENT_MASK = SC_TYPE_NODE | SC_TYPE_CONNECTOR;
/** Mask selecting connector structural kind bits (common edge, common arc, membership arc). */
export const SC_TYPE_CONNECTOR_MASK = SC_TYPE_COMMON_EDGE | SC_TYPE_COMMON_ARC | SC_TYPE_MEMBERSHIP_ARC;
/** Mask selecting directed arc subtype bits. */
export const SC_TYPE_ARC_MASK = SC_TYPE_COMMON_ARC | SC_TYPE_MEMBERSHIP_ARC;

/** Mask selecting constancy bits (`const` / `var`). */
export const SC_TYPE_CONSTANCY_MASK = SC_TYPE_CONST | SC_TYPE_VAR;
/** Mask selecting actuality bits (`actual` / `inactual`). */
export const SC_TYPE_ACTUALITY_MASK = SC_TYPE_ACTUAL_ARC | SC_TYPE_INACTUAL_ARC;
/** Mask selecting permanency bits (`perm` / `temp`). */
export const SC_TYPE_PERMANENCY_MASK = SC_TYPE_PERM_ARC | SC_TYPE_TEMP_ARC;
/** Mask selecting positivity bits (`pos` / `neg`). */
export const SC_TYPE_POSITIVITY_MASK = SC_TYPE_POS_ARC | SC_TYPE_NEG_ARC;

/** Mask covering all membership-arc subtype axes. */
export const SC_TYPE_MEMBERSHIP_ARC_MASK =
  SC_TYPE_ACTUALITY_MASK | SC_TYPE_PERMANENCY_MASK | SC_TYPE_POSITIVITY_MASK | SC_TYPE_FUZ_ARC;
/** Mask for common-arc compatibility checks. */
export const SC_TYPE_COMMON_ARC_MASK = SC_TYPE_COMMON_ARC;
/** Mask for common-edge compatibility checks. */
export const SC_TYPE_COMMON_EDGE_MASK = SC_TYPE_COMMON_EDGE;

/** Mask covering all sc-node subtype and link bits. */
export const SC_TYPE_NODE_MASK =
  SC_TYPE_NODE_LINK |
  SC_TYPE_NODE_TUPLE |
  SC_TYPE_NODE_STRUCTURE |
  SC_TYPE_NODE_ROLE |
  SC_TYPE_NODE_NON_ROLE |
  SC_TYPE_NODE_CLASS |
  SC_TYPE_NODE_SUPERCLASS |
  SC_TYPE_NODE_MATERIAL;
/** Mask covering valid sc-link subtype bits (`node`, `link`, `class`). */
export const SC_TYPE_NODE_LINK_MASK = SC_TYPE_NODE | SC_TYPE_NODE_LINK | SC_TYPE_NODE_CLASS;

const NODE_SUBTYPE_BITS =
  (SC_TYPE_NODE_TUPLE |
    SC_TYPE_NODE_STRUCTURE |
    SC_TYPE_NODE_ROLE |
    SC_TYPE_NODE_NON_ROLE |
    SC_TYPE_NODE_CLASS |
    SC_TYPE_NODE_SUPERCLASS |
    SC_TYPE_NODE_MATERIAL) &
  ~SC_TYPE_NODE;

const ARC_AXIS_BITS =
  (SC_TYPE_POS_ARC |
    SC_TYPE_NEG_ARC |
    SC_TYPE_FUZ_ARC |
    SC_TYPE_TEMP_ARC |
    SC_TYPE_PERM_ARC |
    SC_TYPE_ACTUAL_ARC |
    SC_TYPE_INACTUAL_ARC) &
  ~SC_TYPE_MEMBERSHIP_ARC;

/* ----------------------------------------------------- bit validation */

function popcount(n: number): number {
  let count = 0;
  let v = n;
  while (v !== 0) {
    v &= v - 1;
    count++;
  }
  return count;
}

/** True when `type` already specifies a bit within `mask` that conflicts with `newType`. */
export function isNotCompatibleByMask(type: number, newType: number, mask: number): boolean {
  const subtype = type & mask;
  const newSubtype = newType & mask;
  return subtype !== SC_TYPE_UNKNOWN && subtype !== newSubtype;
}

/** True when `bits` represents a consistent non-zero OSTIS 0.10 ScType bitmask. */
export function isValidScTypeBits(bits: number): boolean {
  if (!Number.isInteger(bits) || bits <= 0 || (bits & ~0xffff) !== 0) return false;
  if ((bits & SC_TYPE_CONST) !== 0 && (bits & SC_TYPE_VAR) !== 0) return false;

  const isNode = (bits & SC_TYPE_NODE) !== 0;
  const isConnector = (bits & SC_TYPE_CONNECTOR) !== 0;
  if (isNode && isConnector) return false;

  if (!isNode && !isConnector) {
    // Pure constancy modifiers (`ScType.Const`, `ScType.Var`).
    return (bits & ~SC_TYPE_CONSTANCY_MASK) === 0;
  }

  if (isNode) {
    if ((bits & (0x4 | 0x8 | 0x10 | 0x8000)) !== 0) return false;
    const semanticBits = bits & NODE_SUBTYPE_BITS;
    if (popcount(semanticBits) > 1) return false;
    if ((bits & SC_TYPE_NODE_LINK) === SC_TYPE_NODE_LINK) {
      return (semanticBits & ~(SC_TYPE_NODE_CLASS & ~SC_TYPE_NODE)) === 0;
    }
    return true;
  }

  // Connector validation
  if ((bits & 0x2) !== 0) return false; // node_link bit
  const kindBits = bits & (0x4 | 0x8 | 0x10);
  if (popcount(kindBits) > 1) return false;
  if ((bits & 0x4) !== 0 && (bits & 0x8000) !== 0) return false;
  if ((bits & (0x8 | 0x10)) !== 0 && (bits & 0x8000) === 0) return false;

  const isMembership = (bits & SC_TYPE_MEMBERSHIP_ARC) === SC_TYPE_MEMBERSHIP_ARC;
  if (!isMembership) {
    return (bits & ARC_AXIS_BITS) === 0;
  }

  const posCount = popcount(bits & ((SC_TYPE_POS_ARC | SC_TYPE_NEG_ARC) & ~SC_TYPE_MEMBERSHIP_ARC));
  const permCount = popcount(bits & ((SC_TYPE_PERM_ARC | SC_TYPE_TEMP_ARC) & ~SC_TYPE_MEMBERSHIP_ARC));
  const actCount = popcount(bits & ((SC_TYPE_ACTUAL_ARC | SC_TYPE_INACTUAL_ARC) & ~SC_TYPE_MEMBERSHIP_ARC));
  if (posCount > 1 || permCount > 1 || actCount > 1) return false;

  const isFuz = (bits & (SC_TYPE_FUZ_ARC & ~SC_TYPE_MEMBERSHIP_ARC)) !== 0;
  if (isFuz && (posCount > 0 || permCount > 0 || actCount > 0)) return false;

  return true;
}
