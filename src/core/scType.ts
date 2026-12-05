/*
 * Canonical 16-bit ScType model for OSTIS 0.10 (`sc-machine` 0.10+ / `ts-sc-client` constants).
 * Pure ES2023 without DOM or external dependencies; compiled under `tsconfig.core.json`.
 */

/* ----------------------------------------------------- bit constants */

export const SC_TYPE_UNKNOWN = 0x0;
export const SC_TYPE_NODE = 0x1;
export const SC_TYPE_CONNECTOR = 0x4000;
export const SC_TYPE_COMMON_EDGE = SC_TYPE_CONNECTOR | 0x4;
export const SC_TYPE_ARC = SC_TYPE_CONNECTOR | 0x8000;
export const SC_TYPE_COMMON_ARC = SC_TYPE_ARC | 0x8;
export const SC_TYPE_MEMBERSHIP_ARC = SC_TYPE_ARC | 0x10;

export const SC_TYPE_CONST = 0x20;
export const SC_TYPE_VAR = 0x40;

export const SC_TYPE_POS_ARC = SC_TYPE_MEMBERSHIP_ARC | 0x80;
export const SC_TYPE_NEG_ARC = SC_TYPE_MEMBERSHIP_ARC | 0x100;
export const SC_TYPE_FUZ_ARC = SC_TYPE_MEMBERSHIP_ARC | 0x200;
export const SC_TYPE_TEMP_ARC = SC_TYPE_MEMBERSHIP_ARC | 0x400;
export const SC_TYPE_PERM_ARC = SC_TYPE_MEMBERSHIP_ARC | 0x800;
export const SC_TYPE_ACTUAL_ARC = SC_TYPE_MEMBERSHIP_ARC | 0x1000;
export const SC_TYPE_INACTUAL_ARC = SC_TYPE_MEMBERSHIP_ARC | 0x2000;

export const SC_TYPE_ACTUAL_TEMP_ARC = SC_TYPE_ACTUAL_ARC | SC_TYPE_TEMP_ARC;
export const SC_TYPE_INACTUAL_TEMP_ARC = SC_TYPE_INACTUAL_ARC | SC_TYPE_TEMP_ARC;

export const SC_TYPE_NODE_LINK = SC_TYPE_NODE | 0x2;
export const SC_TYPE_NODE_TUPLE = SC_TYPE_NODE | 0x80;
export const SC_TYPE_NODE_STRUCTURE = SC_TYPE_NODE | 0x100;
export const SC_TYPE_NODE_ROLE = SC_TYPE_NODE | 0x200;
export const SC_TYPE_NODE_NON_ROLE = SC_TYPE_NODE | 0x400;
export const SC_TYPE_NODE_CLASS = SC_TYPE_NODE | 0x800;
export const SC_TYPE_NODE_SUPERCLASS = SC_TYPE_NODE | 0x1000;
export const SC_TYPE_NODE_MATERIAL = SC_TYPE_NODE | 0x2000;
export const SC_TYPE_NODE_LINK_CLASS = SC_TYPE_NODE_LINK | SC_TYPE_NODE_CLASS;

/* ------------------------------------------------------------- masks */

export const SC_TYPE_ELEMENT_MASK = SC_TYPE_NODE | SC_TYPE_CONNECTOR;
export const SC_TYPE_CONNECTOR_MASK = SC_TYPE_COMMON_EDGE | SC_TYPE_COMMON_ARC | SC_TYPE_MEMBERSHIP_ARC;
export const SC_TYPE_ARC_MASK = SC_TYPE_COMMON_ARC | SC_TYPE_MEMBERSHIP_ARC;

export const SC_TYPE_CONSTANCY_MASK = SC_TYPE_CONST | SC_TYPE_VAR;
export const SC_TYPE_ACTUALITY_MASK = SC_TYPE_ACTUAL_ARC | SC_TYPE_INACTUAL_ARC;
export const SC_TYPE_PERMANENCY_MASK = SC_TYPE_PERM_ARC | SC_TYPE_TEMP_ARC;
export const SC_TYPE_POSITIVITY_MASK = SC_TYPE_POS_ARC | SC_TYPE_NEG_ARC;

export const SC_TYPE_MEMBERSHIP_ARC_MASK =
  SC_TYPE_ACTUALITY_MASK | SC_TYPE_PERMANENCY_MASK | SC_TYPE_POSITIVITY_MASK | SC_TYPE_FUZ_ARC;
export const SC_TYPE_COMMON_ARC_MASK = SC_TYPE_COMMON_ARC;
export const SC_TYPE_COMMON_EDGE_MASK = SC_TYPE_COMMON_EDGE;

export const SC_TYPE_NODE_MASK =
  SC_TYPE_NODE_LINK |
  SC_TYPE_NODE_TUPLE |
  SC_TYPE_NODE_STRUCTURE |
  SC_TYPE_NODE_ROLE |
  SC_TYPE_NODE_NON_ROLE |
  SC_TYPE_NODE_CLASS |
  SC_TYPE_NODE_SUPERCLASS |
  SC_TYPE_NODE_MATERIAL;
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

function isNotCompatibleByMask(type: number, newType: number, mask: number): boolean {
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

/* ----------------------------------------------------- ScType class */

/** Immutable wrapper around an OSTIS 0.10 16-bit `sc_type` value. */
export class ScType {
  readonly value: number;

  constructor(value: number | ScType = SC_TYPE_UNKNOWN) {
    if (value instanceof ScType) {
      this.value = value.value;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      this.value = value | 0;
    } else {
      this.value = SC_TYPE_UNKNOWN;
    }
  }

  static from(value: number | ScType): ScType {
    return value instanceof ScType ? value : new ScType(value);
  }

  private hasSubtype(subtype: number): boolean {
    return (this.value & subtype) === subtype;
  }

  isUnknown(): boolean {
    return this.value === SC_TYPE_UNKNOWN;
  }

  isValid(): boolean {
    return isValidScTypeBits(this.value);
  }

  hasConstancy(): boolean {
    return (this.value & SC_TYPE_CONSTANCY_MASK) !== 0;
  }

  hasDirection(): boolean {
    return this.isArc();
  }

  isConst(): boolean {
    return this.hasSubtype(SC_TYPE_CONST);
  }

  isVar(): boolean {
    return this.hasSubtype(SC_TYPE_VAR);
  }

  isNode(): boolean {
    return this.hasSubtype(SC_TYPE_NODE);
  }

  isLink(): boolean {
    return this.hasSubtype(SC_TYPE_NODE_LINK);
  }

  isConnector(): boolean {
    return this.hasSubtype(SC_TYPE_CONNECTOR);
  }

  isCommonEdge(): boolean {
    return this.hasSubtype(SC_TYPE_COMMON_EDGE);
  }

  isArc(): boolean {
    return this.hasSubtype(SC_TYPE_ARC);
  }

  isCommonArc(): boolean {
    return this.hasSubtype(SC_TYPE_COMMON_ARC);
  }

  isMembershipArc(): boolean {
    return this.hasSubtype(SC_TYPE_MEMBERSHIP_ARC);
  }

  isPos(): boolean {
    return this.hasSubtype(SC_TYPE_POS_ARC);
  }

  isNeg(): boolean {
    return this.hasSubtype(SC_TYPE_NEG_ARC);
  }

  isFuz(): boolean {
    return this.hasSubtype(SC_TYPE_FUZ_ARC);
  }

  isPerm(): boolean {
    return this.hasSubtype(SC_TYPE_PERM_ARC);
  }

  isTemp(): boolean {
    return this.hasSubtype(SC_TYPE_TEMP_ARC);
  }

  isActual(): boolean {
    return this.hasSubtype(SC_TYPE_ACTUAL_ARC);
  }

  isInactual(): boolean {
    return this.hasSubtype(SC_TYPE_INACTUAL_ARC);
  }

  isTuple(): boolean {
    return this.hasSubtype(SC_TYPE_NODE_TUPLE);
  }

  isStructure(): boolean {
    return this.hasSubtype(SC_TYPE_NODE_STRUCTURE);
  }

  isRole(): boolean {
    return this.hasSubtype(SC_TYPE_NODE_ROLE);
  }

  isNonRole(): boolean {
    return this.hasSubtype(SC_TYPE_NODE_NON_ROLE);
  }

  isClass(): boolean {
    return this.hasSubtype(SC_TYPE_NODE_CLASS);
  }

  isSuperclass(): boolean {
    return this.hasSubtype(SC_TYPE_NODE_SUPERCLASS);
  }

  isMaterial(): boolean {
    return this.hasSubtype(SC_TYPE_NODE_MATERIAL);
  }

  isLinkClass(): boolean {
    return this.hasSubtype(SC_TYPE_NODE_LINK_CLASS);
  }

  equal(other: ScType): boolean {
    return this.value === other.value;
  }

  asConst(): ScType {
    return new ScType((this.value & ~SC_TYPE_CONSTANCY_MASK) | SC_TYPE_CONST);
  }

  asVar(): ScType {
    return new ScType((this.value & ~SC_TYPE_CONSTANCY_MASK) | SC_TYPE_VAR);
  }

  changeConst(isConst: boolean): ScType {
    return isConst ? this.asConst() : this.asVar();
  }

  /**
   * Faithful port of `sc_storage_is_type_extendable_to` (`sc-machine` 0.10 `sc_storage.c`),
   * fixing the upstream `ts-sc-client@0.5.0` mask/connector bugs and rejecting invalid target masks.
   */
  isExtendableTo(newType: ScType): boolean {
    if (!isValidScTypeBits(newType.value)) return false;

    let thisValue = this.value;
    let newValue = newType.value;

    if (isNotCompatibleByMask(thisValue, newValue, SC_TYPE_ELEMENT_MASK)) return false;
    if (isNotCompatibleByMask(thisValue, newValue, SC_TYPE_CONSTANCY_MASK)) return false;

    if (this.isLink()) {
      if (!newType.isLink()) return false;

      thisValue &= ~SC_TYPE_NODE_LINK;
      newValue &= ~SC_TYPE_NODE_LINK;

      if (isNotCompatibleByMask(thisValue, newValue, SC_TYPE_NODE_LINK_MASK)) return false;
    } else if (this.isNode()) {
      if (!newType.isNode()) return false;

      thisValue &= ~SC_TYPE_NODE;
      newValue &= ~SC_TYPE_NODE;

      if (isNotCompatibleByMask(thisValue, newValue, SC_TYPE_NODE_MASK)) return false;
    } else if (this.isConnector()) {
      if (!newType.isConnector()) return false;

      if (isNotCompatibleByMask(thisValue, newValue, SC_TYPE_CONNECTOR_MASK)) {
        if (this.isCommonEdge()) {
          if (!newType.isCommonEdge()) return false;
        } else if (this.isArc()) {
          if (!newType.isArc()) return false;

          if (this.isCommonArc()) {
            if (!newType.isCommonArc()) return false;
          } else if (this.isMembershipArc()) {
            if (!newType.isMembershipArc()) return false;
          }
        }
      }

      thisValue &= ~SC_TYPE_CONNECTOR_MASK;
      newValue &= ~SC_TYPE_CONNECTOR_MASK;

      if (isNotCompatibleByMask(thisValue, newValue, SC_TYPE_ACTUALITY_MASK)) return false;
      if (isNotCompatibleByMask(thisValue, newValue, SC_TYPE_PERMANENCY_MASK)) return false;
      if (isNotCompatibleByMask(thisValue, newValue, SC_TYPE_POSITIVITY_MASK)) return false;
      if (isNotCompatibleByMask(thisValue, newValue, SC_TYPE_FUZ_ARC)) return false;
    }

    return true;
  }

  /** Symmetric compatibility merge for unifying multiple partial declarations in SCs. Returns null on conflict. */
  combine(other: ScType): ScType | null {
    if (other.isUnknown()) return this;
    if (this.isUnknown()) return other;
    const candidate = new ScType(this.value | other.value);
    return this.isExtendableTo(candidate) && other.isExtendableTo(candidate) ? candidate : null;
  }

  /** Extends `this` to `other`, throwing if `this` cannot be extended to `other`. */
  merge(other: ScType): ScType {
    if (!this.isExtendableTo(other)) {
      throw new Error(`ScType 0x${this.value.toString(16)} cannot be extended to 0x${other.value.toString(16)}`);
    }
    return new ScType(this.value | other.value);
  }

  /* --------------------------------------- canonical 0.10 singletons */

  static readonly Unknown = new ScType(SC_TYPE_UNKNOWN);

  // Elements
  static readonly Node = new ScType(SC_TYPE_NODE);
  static readonly Connector = new ScType(SC_TYPE_CONNECTOR);
  static readonly CommonEdge = new ScType(SC_TYPE_COMMON_EDGE);
  static readonly Arc = new ScType(SC_TYPE_ARC);
  static readonly CommonArc = new ScType(SC_TYPE_COMMON_ARC);
  static readonly MembershipArc = new ScType(SC_TYPE_MEMBERSHIP_ARC);

  // Constancy
  static readonly Const = new ScType(SC_TYPE_CONST);
  static readonly Var = new ScType(SC_TYPE_VAR);

  static readonly ConstNode = new ScType(SC_TYPE_CONST | SC_TYPE_NODE);
  static readonly VarNode = new ScType(SC_TYPE_VAR | SC_TYPE_NODE);
  static readonly ConstConnector = new ScType(SC_TYPE_CONST | SC_TYPE_CONNECTOR);
  static readonly VarConnector = new ScType(SC_TYPE_VAR | SC_TYPE_CONNECTOR);
  static readonly ConstCommonEdge = new ScType(SC_TYPE_CONST | SC_TYPE_COMMON_EDGE);
  static readonly VarCommonEdge = new ScType(SC_TYPE_VAR | SC_TYPE_COMMON_EDGE);
  static readonly ConstArc = new ScType(SC_TYPE_CONST | SC_TYPE_ARC);
  static readonly VarArc = new ScType(SC_TYPE_VAR | SC_TYPE_ARC);
  static readonly ConstCommonArc = new ScType(SC_TYPE_CONST | SC_TYPE_COMMON_ARC);
  static readonly VarCommonArc = new ScType(SC_TYPE_VAR | SC_TYPE_COMMON_ARC);
  static readonly ConstMembershipArc = new ScType(SC_TYPE_CONST | SC_TYPE_MEMBERSHIP_ARC);
  static readonly VarMembershipArc = new ScType(SC_TYPE_VAR | SC_TYPE_MEMBERSHIP_ARC);

  // Permanency
  static readonly PermArc = new ScType(SC_TYPE_PERM_ARC);
  static readonly TempArc = new ScType(SC_TYPE_TEMP_ARC);
  static readonly ConstPermArc = new ScType(SC_TYPE_CONST | SC_TYPE_PERM_ARC);
  static readonly VarPermArc = new ScType(SC_TYPE_VAR | SC_TYPE_PERM_ARC);
  static readonly ConstTempArc = new ScType(SC_TYPE_CONST | SC_TYPE_TEMP_ARC);
  static readonly VarTempArc = new ScType(SC_TYPE_VAR | SC_TYPE_TEMP_ARC);

  // Actuality
  static readonly ActualTempArc = new ScType(SC_TYPE_ACTUAL_TEMP_ARC);
  static readonly InactualTempArc = new ScType(SC_TYPE_INACTUAL_TEMP_ARC);
  static readonly ConstActualTempArc = new ScType(SC_TYPE_CONST | SC_TYPE_ACTUAL_TEMP_ARC);
  static readonly VarActualTempArc = new ScType(SC_TYPE_VAR | SC_TYPE_ACTUAL_TEMP_ARC);
  static readonly ConstInactualTempArc = new ScType(SC_TYPE_CONST | SC_TYPE_INACTUAL_TEMP_ARC);
  static readonly VarInactualTempArc = new ScType(SC_TYPE_VAR | SC_TYPE_INACTUAL_TEMP_ARC);

  // Positivity
  static readonly PosArc = new ScType(SC_TYPE_POS_ARC);
  static readonly NegArc = new ScType(SC_TYPE_NEG_ARC);

  static readonly ConstPosArc = new ScType(SC_TYPE_CONST | SC_TYPE_POS_ARC);
  static readonly VarPosArc = new ScType(SC_TYPE_VAR | SC_TYPE_POS_ARC);
  static readonly PermPosArc = new ScType(SC_TYPE_PERM_ARC | SC_TYPE_POS_ARC);
  static readonly TempPosArc = new ScType(SC_TYPE_TEMP_ARC | SC_TYPE_POS_ARC);
  static readonly ActualTempPosArc = new ScType(SC_TYPE_ACTUAL_TEMP_ARC | SC_TYPE_POS_ARC);
  static readonly InactualTempPosArc = new ScType(SC_TYPE_INACTUAL_TEMP_ARC | SC_TYPE_POS_ARC);

  static readonly ConstPermPosArc = new ScType(SC_TYPE_CONST | SC_TYPE_PERM_ARC | SC_TYPE_POS_ARC);
  static readonly ConstTempPosArc = new ScType(SC_TYPE_CONST | SC_TYPE_TEMP_ARC | SC_TYPE_POS_ARC);
  static readonly ConstActualTempPosArc = new ScType(SC_TYPE_CONST | SC_TYPE_ACTUAL_TEMP_ARC | SC_TYPE_POS_ARC);
  static readonly ConstInactualTempPosArc = new ScType(SC_TYPE_CONST | SC_TYPE_INACTUAL_TEMP_ARC | SC_TYPE_POS_ARC);

  static readonly VarPermPosArc = new ScType(SC_TYPE_VAR | SC_TYPE_PERM_ARC | SC_TYPE_POS_ARC);
  static readonly VarTempPosArc = new ScType(SC_TYPE_VAR | SC_TYPE_TEMP_ARC | SC_TYPE_POS_ARC);
  static readonly VarActualTempPosArc = new ScType(SC_TYPE_VAR | SC_TYPE_ACTUAL_TEMP_ARC | SC_TYPE_POS_ARC);
  static readonly VarInactualTempPosArc = new ScType(SC_TYPE_VAR | SC_TYPE_INACTUAL_TEMP_ARC | SC_TYPE_POS_ARC);

  static readonly ConstNegArc = new ScType(SC_TYPE_CONST | SC_TYPE_NEG_ARC);
  static readonly VarNegArc = new ScType(SC_TYPE_VAR | SC_TYPE_NEG_ARC);
  static readonly PermNegArc = new ScType(SC_TYPE_PERM_ARC | SC_TYPE_NEG_ARC);
  static readonly TempNegArc = new ScType(SC_TYPE_TEMP_ARC | SC_TYPE_NEG_ARC);
  static readonly ActualTempNegArc = new ScType(SC_TYPE_ACTUAL_TEMP_ARC | SC_TYPE_NEG_ARC);
  static readonly InactualTempNegArc = new ScType(SC_TYPE_INACTUAL_TEMP_ARC | SC_TYPE_NEG_ARC);

  static readonly ConstPermNegArc = new ScType(SC_TYPE_CONST | SC_TYPE_PERM_ARC | SC_TYPE_NEG_ARC);
  static readonly ConstTempNegArc = new ScType(SC_TYPE_CONST | SC_TYPE_TEMP_ARC | SC_TYPE_NEG_ARC);
  static readonly ConstActualTempNegArc = new ScType(SC_TYPE_CONST | SC_TYPE_ACTUAL_TEMP_ARC | SC_TYPE_NEG_ARC);
  static readonly ConstInactualTempNegArc = new ScType(SC_TYPE_CONST | SC_TYPE_INACTUAL_TEMP_ARC | SC_TYPE_NEG_ARC);

  static readonly VarPermNegArc = new ScType(SC_TYPE_VAR | SC_TYPE_PERM_ARC | SC_TYPE_NEG_ARC);
  static readonly VarTempNegArc = new ScType(SC_TYPE_VAR | SC_TYPE_TEMP_ARC | SC_TYPE_NEG_ARC);
  static readonly VarActualTempNegArc = new ScType(SC_TYPE_VAR | SC_TYPE_ACTUAL_TEMP_ARC | SC_TYPE_NEG_ARC);
  static readonly VarInactualTempNegArc = new ScType(SC_TYPE_VAR | SC_TYPE_INACTUAL_TEMP_ARC | SC_TYPE_NEG_ARC);

  // Fuzzy sc-arcs
  static readonly FuzArc = new ScType(SC_TYPE_FUZ_ARC);
  static readonly ConstFuzArc = new ScType(SC_TYPE_CONST | SC_TYPE_FUZ_ARC);
  static readonly VarFuzArc = new ScType(SC_TYPE_VAR | SC_TYPE_FUZ_ARC);

  // Semantic sc-nodes
  static readonly NodeLink = new ScType(SC_TYPE_NODE_LINK);
  static readonly NodeLinkClass = new ScType(SC_TYPE_NODE_LINK_CLASS);
  static readonly NodeTuple = new ScType(SC_TYPE_NODE_TUPLE);
  static readonly NodeStructure = new ScType(SC_TYPE_NODE_STRUCTURE);
  static readonly NodeRole = new ScType(SC_TYPE_NODE_ROLE);
  static readonly NodeNonRole = new ScType(SC_TYPE_NODE_NON_ROLE);
  static readonly NodeClass = new ScType(SC_TYPE_NODE_CLASS);
  static readonly NodeSuperclass = new ScType(SC_TYPE_NODE_SUPERCLASS);
  static readonly NodeMaterial = new ScType(SC_TYPE_NODE_MATERIAL);

  static readonly ConstNodeLink = new ScType(SC_TYPE_CONST | SC_TYPE_NODE_LINK);
  static readonly ConstNodeLinkClass = new ScType(SC_TYPE_CONST | SC_TYPE_NODE_LINK_CLASS);
  static readonly ConstNodeTuple = new ScType(SC_TYPE_CONST | SC_TYPE_NODE_TUPLE);
  static readonly ConstNodeStructure = new ScType(SC_TYPE_CONST | SC_TYPE_NODE_STRUCTURE);
  static readonly ConstNodeRole = new ScType(SC_TYPE_CONST | SC_TYPE_NODE_ROLE);
  static readonly ConstNodeNonRole = new ScType(SC_TYPE_CONST | SC_TYPE_NODE_NON_ROLE);
  static readonly ConstNodeClass = new ScType(SC_TYPE_CONST | SC_TYPE_NODE_CLASS);
  static readonly ConstNodeSuperclass = new ScType(SC_TYPE_CONST | SC_TYPE_NODE_SUPERCLASS);
  static readonly ConstNodeMaterial = new ScType(SC_TYPE_CONST | SC_TYPE_NODE_MATERIAL);

  static readonly VarNodeLink = new ScType(SC_TYPE_VAR | SC_TYPE_NODE_LINK);
  static readonly VarNodeLinkClass = new ScType(SC_TYPE_VAR | SC_TYPE_NODE_LINK_CLASS);
  static readonly VarNodeTuple = new ScType(SC_TYPE_VAR | SC_TYPE_NODE_TUPLE);
  static readonly VarNodeStructure = new ScType(SC_TYPE_VAR | SC_TYPE_NODE_STRUCTURE);
  static readonly VarNodeRole = new ScType(SC_TYPE_VAR | SC_TYPE_NODE_ROLE);
  static readonly VarNodeNonRole = new ScType(SC_TYPE_VAR | SC_TYPE_NODE_NON_ROLE);
  static readonly VarNodeClass = new ScType(SC_TYPE_VAR | SC_TYPE_NODE_CLASS);
  static readonly VarNodeSuperclass = new ScType(SC_TYPE_VAR | SC_TYPE_NODE_SUPERCLASS);
  static readonly VarNodeMaterial = new ScType(SC_TYPE_VAR | SC_TYPE_NODE_MATERIAL);
}

/* ------------------------------------------- pure UI/render decomposers */

export type ScNodeSemantic =
  'general' | 'tuple' | 'structure' | 'role' | 'non_role' | 'class' | 'superclass' | 'material';

export interface DecomposedNodeScType {
  readonly constancy: 'const' | 'var' | 'unspecified';
  readonly semantic: ScNodeSemantic;
  readonly isLink: boolean;
}

export interface DecomposedConnectorScType {
  readonly kind: 'common_edge' | 'common_arc' | 'membership_arc' | 'arc' | 'connector';
  readonly constancy: 'const' | 'var' | 'unspecified';
  readonly positivity: 'pos' | 'neg' | 'fuz' | 'unspecified';
  readonly permanency: 'perm' | 'temp' | 'unspecified';
  readonly actuality: 'actual' | 'inactual' | 'unspecified';
}

export function decomposeNodeScType(bits: number): DecomposedNodeScType {
  const t = ScType.from(bits);
  const constancy = t.isConst() ? 'const' : t.isVar() ? 'var' : 'unspecified';
  const semantic: ScNodeSemantic = t.isTuple()
    ? 'tuple'
    : t.isStructure()
      ? 'structure'
      : t.isRole()
        ? 'role'
        : t.isNonRole()
          ? 'non_role'
          : t.isClass()
            ? 'class'
            : t.isSuperclass()
              ? 'superclass'
              : t.isMaterial()
                ? 'material'
                : 'general';
  return { constancy, semantic, isLink: t.isLink() };
}

export function decomposeConnectorScType(bits: number): DecomposedConnectorScType {
  const t = ScType.from(bits);
  const kind = t.isCommonEdge()
    ? 'common_edge'
    : t.isCommonArc()
      ? 'common_arc'
      : t.isMembershipArc()
        ? 'membership_arc'
        : t.isArc()
          ? 'arc'
          : 'connector';
  const constancy = t.isConst() ? 'const' : t.isVar() ? 'var' : 'unspecified';
  const positivity = t.isPos() ? 'pos' : t.isNeg() ? 'neg' : t.isFuz() ? 'fuz' : 'unspecified';
  const permanency = t.isPerm() ? 'perm' : t.isTemp() ? 'temp' : 'unspecified';
  const actuality = t.isActual() ? 'actual' : t.isInactual() ? 'inactual' : 'unspecified';
  return { kind, constancy, positivity, permanency, actuality };
}
