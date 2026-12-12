/*
 * Complete bijective mapping table between OSTIS 0.10 SCs connectors
 * (`standards/scs-grammar/scs.g4` — all 105 active + 8 deprecated connectors)
 * and 16-bit `ScType` bitmasks (`src/core/scType.ts`).
 *
 * Pure ES2023 without DOM/Node dependencies.
 */

import { ScType } from '../../core/types.ts';

/** Decoded OSTIS 0.10 `ScType` bitmask, reversal flag, and deprecation warning for one SCs connector token. */
export interface ParsedScsConnector {
  readonly scType: number;
  readonly reversed: boolean;
  readonly warning?: string;
}

/**
 * All 105 active (non-deprecated) connectors of rule `connector` in `standards/scs-grammar/scs.g4`.
 * Maps deterministically to 54 unique 16-bit `ScType` connector bitmasks (`!reversed` gives the
 * canonical forward spelling for each bitmask).
 */
export const SCS_ACTIVE_CONNECTOR_TABLE: Readonly<Record<string, ParsedScsConnector>> = {
  // Common edges (3)
  '?<=>': { scType: ScType.CommonEdge.value, reversed: false },
  '<=>': { scType: ScType.ConstCommonEdge.value, reversed: false },
  '_<=>': { scType: ScType.VarCommonEdge.value, reversed: false },

  // Common arcs (6)
  '?=>': { scType: ScType.CommonArc.value, reversed: false },
  '<=?': { scType: ScType.CommonArc.value, reversed: true },
  '=>': { scType: ScType.ConstCommonArc.value, reversed: false },
  '<=': { scType: ScType.ConstCommonArc.value, reversed: true },
  '_=>': { scType: ScType.VarCommonArc.value, reversed: false },
  '<=_': { scType: ScType.VarCommonArc.value, reversed: true },

  // Partial membership arcs: base / unspecified positivity & permanency (6)
  '?.?>': { scType: ScType.MembershipArc.value, reversed: false },
  '<?.?': { scType: ScType.MembershipArc.value, reversed: true },
  '.?>': { scType: ScType.ConstMembershipArc.value, reversed: false },
  '<?.': { scType: ScType.ConstMembershipArc.value, reversed: true },
  '_.?>': { scType: ScType.VarMembershipArc.value, reversed: false },
  '<?._': { scType: ScType.VarMembershipArc.value, reversed: true },

  // Partial membership arcs: positivity without permanency (18)
  '?.>': { scType: ScType.PosArc.value, reversed: false },
  '<.?': { scType: ScType.PosArc.value, reversed: true },
  '?.|>': { scType: ScType.NegArc.value, reversed: false },
  '<|.?': { scType: ScType.NegArc.value, reversed: true },
  '?/>': { scType: ScType.FuzArc.value, reversed: false },
  '</?': { scType: ScType.FuzArc.value, reversed: true },
  '.>': { scType: ScType.ConstPosArc.value, reversed: false },
  '<.': { scType: ScType.ConstPosArc.value, reversed: true },
  '.|>': { scType: ScType.ConstNegArc.value, reversed: false },
  '<|.': { scType: ScType.ConstNegArc.value, reversed: true },
  '/>': { scType: ScType.ConstFuzArc.value, reversed: false },
  '</': { scType: ScType.ConstFuzArc.value, reversed: true },
  '_.>': { scType: ScType.VarPosArc.value, reversed: false },
  '<._': { scType: ScType.VarPosArc.value, reversed: true },
  '_.|>': { scType: ScType.VarNegArc.value, reversed: false },
  '<|._': { scType: ScType.VarNegArc.value, reversed: true },
  '_/>': { scType: ScType.VarFuzArc.value, reversed: false },
  '</_': { scType: ScType.VarFuzArc.value, reversed: true },

  // Partial membership arcs: unspecified constancy + permanency/actuality only (8)
  '?-?>': { scType: ScType.PermArc.value, reversed: false },
  '<?-?': { scType: ScType.PermArc.value, reversed: true },
  '?..?>': { scType: ScType.TempArc.value, reversed: false },
  '<?..?': { scType: ScType.TempArc.value, reversed: true },
  '?~?>': { scType: ScType.ActualTempArc.value, reversed: false },
  '<?~?': { scType: ScType.ActualTempArc.value, reversed: true },
  '?%?>': { scType: ScType.InactualTempArc.value, reversed: false },
  '<?%?': { scType: ScType.InactualTempArc.value, reversed: true },

  // Partial membership arcs: permanency + positivity (unspecified constancy), constancy + permanency (8)
  '?->': { scType: ScType.PermPosArc.value, reversed: false },
  '<-?': { scType: ScType.PermPosArc.value, reversed: true },
  '?-|>': { scType: ScType.PermNegArc.value, reversed: false },
  '<|-?': { scType: ScType.PermNegArc.value, reversed: true },
  '-?>': { scType: ScType.ConstPermArc.value, reversed: false },
  '<?-': { scType: ScType.ConstPermArc.value, reversed: true },
  '_-?>': { scType: ScType.VarPermArc.value, reversed: false },
  '<?-_': { scType: ScType.VarPermArc.value, reversed: true },

  // Partial membership arcs: temporal/actuality + positivity (unspecified constancy) (12)
  '?..>': { scType: ScType.TempPosArc.value, reversed: false },
  '<..?': { scType: ScType.TempPosArc.value, reversed: true },
  '?~>': { scType: ScType.ActualTempPosArc.value, reversed: false },
  '<~?': { scType: ScType.ActualTempPosArc.value, reversed: true },
  '?%>': { scType: ScType.InactualTempPosArc.value, reversed: false },
  '<%?': { scType: ScType.InactualTempPosArc.value, reversed: true },
  '?..|>': { scType: ScType.TempNegArc.value, reversed: false },
  '<|..?': { scType: ScType.TempNegArc.value, reversed: true },
  '?~|>': { scType: ScType.ActualTempNegArc.value, reversed: false },
  '<|~?': { scType: ScType.ActualTempNegArc.value, reversed: true },
  '?%|>': { scType: ScType.InactualTempNegArc.value, reversed: false },
  '<|%?': { scType: ScType.InactualTempNegArc.value, reversed: true },

  // Partial membership arcs: constancy + temporal/actuality (unspecified positivity) (12)
  '..?>': { scType: ScType.ConstTempArc.value, reversed: false },
  '<?..': { scType: ScType.ConstTempArc.value, reversed: true },
  '~?>': { scType: ScType.ConstActualTempArc.value, reversed: false },
  '<?~': { scType: ScType.ConstActualTempArc.value, reversed: true },
  '%?>': { scType: ScType.ConstInactualTempArc.value, reversed: false },
  '<?%': { scType: ScType.ConstInactualTempArc.value, reversed: true },
  '_..?>': { scType: ScType.VarTempArc.value, reversed: false },
  '<?.._': { scType: ScType.VarTempArc.value, reversed: true },
  '_~?>': { scType: ScType.VarActualTempArc.value, reversed: false },
  '<?~_': { scType: ScType.VarActualTempArc.value, reversed: true },
  '_%?>': { scType: ScType.VarInactualTempArc.value, reversed: false },
  '<?%_': { scType: ScType.VarInactualTempArc.value, reversed: true },

  // Full permanent membership arcs (8)
  '->': { scType: ScType.ConstPermPosArc.value, reversed: false },
  '<-': { scType: ScType.ConstPermPosArc.value, reversed: true },
  '_->': { scType: ScType.VarPermPosArc.value, reversed: false },
  '<-_': { scType: ScType.VarPermPosArc.value, reversed: true },
  '-|>': { scType: ScType.ConstPermNegArc.value, reversed: false },
  '<|-': { scType: ScType.ConstPermNegArc.value, reversed: true },
  '_-|>': { scType: ScType.VarPermNegArc.value, reversed: false },
  '<|-_': { scType: ScType.VarPermNegArc.value, reversed: true },

  // Full temporal / actual / inactual positive membership arcs (12)
  '..>': { scType: ScType.ConstTempPosArc.value, reversed: false },
  '<..': { scType: ScType.ConstTempPosArc.value, reversed: true },
  '_..>': { scType: ScType.VarTempPosArc.value, reversed: false },
  '<.._': { scType: ScType.VarTempPosArc.value, reversed: true },
  '~>': { scType: ScType.ConstActualTempPosArc.value, reversed: false },
  '<~': { scType: ScType.ConstActualTempPosArc.value, reversed: true },
  '_~>': { scType: ScType.VarActualTempPosArc.value, reversed: false },
  '<~_': { scType: ScType.VarActualTempPosArc.value, reversed: true },
  '%>': { scType: ScType.ConstInactualTempPosArc.value, reversed: false },
  '<%': { scType: ScType.ConstInactualTempPosArc.value, reversed: true },
  '_%>': { scType: ScType.VarInactualTempPosArc.value, reversed: false },
  '<%_': { scType: ScType.VarInactualTempPosArc.value, reversed: true },

  // Full temporal / actual / inactual negative membership arcs (12)
  '..|>': { scType: ScType.ConstTempNegArc.value, reversed: false },
  '<|..': { scType: ScType.ConstTempNegArc.value, reversed: true },
  '_..|>': { scType: ScType.VarTempNegArc.value, reversed: false },
  '<|.._': { scType: ScType.VarTempNegArc.value, reversed: true },
  '~|>': { scType: ScType.ConstActualTempNegArc.value, reversed: false },
  '<|~': { scType: ScType.ConstActualTempNegArc.value, reversed: true },
  '_~|>': { scType: ScType.VarActualTempNegArc.value, reversed: false },
  '<|~_': { scType: ScType.VarActualTempNegArc.value, reversed: true },
  '%|>': { scType: ScType.ConstInactualTempNegArc.value, reversed: false },
  '<|%': { scType: ScType.ConstInactualTempNegArc.value, reversed: true },
  '_%|>': { scType: ScType.VarInactualTempNegArc.value, reversed: false },
  '<|%_': { scType: ScType.VarInactualTempNegArc.value, reversed: true },
};

/** All 8 deprecated connectors from `standards/scs-grammar/scs.g4` with explicit warnings. */
export const SCS_DEPRECATED_CONNECTOR_TABLE: Readonly<Record<string, ParsedScsConnector>> = {
  '>': { scType: ScType.ConstCommonArc.value, reversed: false, warning: "Deprecated connector '>' mapped to '=>'" },
  '<': { scType: ScType.ConstCommonArc.value, reversed: true, warning: "Deprecated connector '<' mapped to '<='" },
  '<>': { scType: ScType.ConstCommonEdge.value, reversed: false, warning: "Deprecated connector '<>' mapped to '<=>'" },
  '_<=': {
    scType: ScType.VarCommonArc.value,
    reversed: true,
    warning: "Deprecated connector '_<=' mapped to '<=_'",
  },
  '_<-': {
    scType: ScType.VarPermPosArc.value,
    reversed: true,
    warning: "Deprecated connector '_<-' mapped to '<-_'",
  },
  '_<|-': {
    scType: ScType.VarPermNegArc.value,
    reversed: true,
    warning: "Deprecated connector '_<|-' mapped to '<|-_'",
  },
  '_<~': {
    scType: ScType.VarActualTempPosArc.value,
    reversed: true,
    warning: "Deprecated connector '_<~' mapped to '<~_'",
  },
  '_<|~': {
    scType: ScType.VarActualTempNegArc.value,
    reversed: true,
    warning: "Deprecated connector '_<|~' mapped to '<|~_'",
  },
};

/** Every non-deprecated connector of rule `connector` in `scs.g4` (105 total). */
export const SCS_VALID_CONNECTORS: ReadonlySet<string> = new Set(Object.keys(SCS_ACTIVE_CONNECTOR_TABLE));

/** Reverse lossless lookup: 54 unique 16-bit connector bitmasks → forward active SCs connector. */
export const SC_TYPE_TO_SCS_CONNECTOR: ReadonlyMap<number, string> = (() => {
  const map = new Map<number, string>();
  for (const [connector, entry] of Object.entries(SCS_ACTIVE_CONNECTOR_TABLE)) {
    if (!entry.reversed && !map.has(entry.scType)) {
      map.set(entry.scType, connector);
    }
  }
  return map;
})();

/** All multi-character SCs connectors sorted descending by length for maximal-munch lexing. */
export const SCS_ALL_CONNECTORS_BY_LENGTH: readonly string[] = [
  ...new Set([
    ...Object.keys(SCS_ACTIVE_CONNECTOR_TABLE),
    ...Object.keys(SCS_DEPRECATED_CONNECTOR_TABLE).filter((c) => c !== '<' && c !== '>'),
  ]),
].sort((a, b) => b.length - a.length);

/** Looks up an active or deprecated `scs.g4` connector string, returning its `ScType` and reversal flag. */
export function mapScsConnectorToPair(connector: string): ParsedScsConnector | undefined {
  if (Object.hasOwn(SCS_ACTIVE_CONNECTOR_TABLE, connector)) return SCS_ACTIVE_CONNECTOR_TABLE[connector];
  if (Object.hasOwn(SCS_DEPRECATED_CONNECTOR_TABLE, connector)) return SCS_DEPRECATED_CONNECTOR_TABLE[connector];
  return undefined;
}
