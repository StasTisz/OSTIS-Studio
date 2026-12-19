/*
 * Canonical OSTIS 0.10 keynode `ScType` bitmask table and core prefetch list
 * verified against `standards/keynodes.lock.json`.
 */

import {
  SC_TYPE_CONST,
  SC_TYPE_NODE,
  SC_TYPE_NODE_CLASS,
  SC_TYPE_NODE_NON_ROLE,
  SC_TYPE_NODE_ROLE,
} from '../core/scType.ts';

const CONST_NODE = SC_TYPE_CONST | SC_TYPE_NODE;
const CONST_NODE_CLASS = SC_TYPE_CONST | SC_TYPE_NODE_CLASS;
const CONST_NODE_ROLE = SC_TYPE_CONST | SC_TYPE_NODE_ROLE;
const CONST_NODE_NON_ROLE = SC_TYPE_CONST | SC_TYPE_NODE_NON_ROLE;

/**
 * Canonical `ScType` bitmasks for core OSTIS 0.10 system, action, and event keynodes
 * verified against `standards/keynodes.lock.json` (`ostisStandard` + all 37 `scMachineActionsAndEvents`).
 */
export const WELL_KNOWN_KEYNODE_TYPES: Readonly<Record<string, number>> = {
  // Core identifiers & languages (`ostisStandard`)
  lang_en: CONST_NODE_CLASS,
  lang_ru: CONST_NODE_CLASS,
  nrel_idtf: CONST_NODE_NON_ROLE,
  nrel_inclusion: CONST_NODE_NON_ROLE,
  nrel_main_idtf: CONST_NODE_NON_ROLE,
  nrel_system_identifier: CONST_NODE_NON_ROLE,

  // All 37 `scMachineActionsAndEvents` keynodes from `standards/keynodes.lock.json`
  abstract_sc_agent: CONST_NODE_CLASS,
  action: CONST_NODE_CLASS,
  action_deactivated: CONST_NODE_CLASS,
  action_finished: CONST_NODE_CLASS,
  action_finished_successfully: CONST_NODE_CLASS,
  action_finished_unsuccessfully: CONST_NODE_CLASS,
  action_finished_with_error: CONST_NODE_CLASS,
  action_initiated: CONST_NODE_CLASS,
  action_state: CONST_NODE_CLASS,
  behavioral_action: CONST_NODE_CLASS,
  effector_action: CONST_NODE_CLASS,
  information_action: CONST_NODE_CLASS,
  myself: CONST_NODE,
  nrel_basic_sequence: CONST_NODE_NON_ROLE,
  nrel_initiation_condition_and_result: CONST_NODE_NON_ROLE,
  nrel_primary_initiation_condition: CONST_NODE_NON_ROLE,
  nrel_result: CONST_NODE_NON_ROLE,
  nrel_sc_agent_action_class: CONST_NODE_NON_ROLE,
  nrel_sc_agent_program: CONST_NODE_NON_ROLE,
  receptor_action: CONST_NODE_CLASS,
  rrel_1: CONST_NODE_ROLE,
  rrel_2: CONST_NODE_ROLE,
  rrel_3: CONST_NODE_ROLE,
  rrel_last: CONST_NODE_ROLE,
  rrel_main_key_sc_element: CONST_NODE_ROLE,
  sc_event: CONST_NODE_CLASS,
  sc_event_after_generate_connector: CONST_NODE_NON_ROLE,
  sc_event_after_generate_edge: CONST_NODE_NON_ROLE,
  sc_event_after_generate_incoming_arc: CONST_NODE_NON_ROLE,
  sc_event_after_generate_outgoing_arc: CONST_NODE_NON_ROLE,
  sc_event_before_change_link_content: CONST_NODE_NON_ROLE,
  sc_event_before_erase_connector: CONST_NODE_NON_ROLE,
  sc_event_before_erase_edge: CONST_NODE_NON_ROLE,
  sc_event_before_erase_element: CONST_NODE_NON_ROLE,
  sc_event_before_erase_incoming_arc: CONST_NODE_NON_ROLE,
  sc_event_before_erase_outgoing_arc: CONST_NODE_NON_ROLE,
};

/** Default core system keynodes prefetched read-only after connecting to `sc-server`. */
export const CORE_SYSTEM_KEYNODE_IDTFS: readonly string[] = [
  'nrel_main_idtf',
  'nrel_system_identifier',
  'nrel_inclusion',
  'lang_ru',
  'lang_en',
  'action',
  'action_initiated',
  'action_finished',
  'action_finished_successfully',
  'action_finished_unsuccessfully',
  'action_finished_with_error',
  'nrel_result',
  'rrel_1',
  'rrel_2',
  'rrel_3',
];

const CORE_SYSTEM_KEYNODE_SET = new Set<string>(CORE_SYSTEM_KEYNODE_IDTFS);

/**
 * True when `idtf` identifies a core OSTIS 0.10 system keynode (`CORE_SYSTEM_KEYNODE_IDTFS`,
 * `WELL_KNOWN_KEYNODE_TYPES`, or `nrel_format`) that must never be physically erased or recreated.
 */
export function isCoreSystemKeynodeIdtf(idtf: string): boolean {
  return (
    idtf.length > 0 &&
    (CORE_SYSTEM_KEYNODE_SET.has(idtf) || Object.hasOwn(WELL_KNOWN_KEYNODE_TYPES, idtf) || idtf === 'nrel_format')
  );
}
