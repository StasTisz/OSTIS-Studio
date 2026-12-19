/*
 * Pair/connector inspector section: OSTIS 0.10 sc-connector type selector
 * (with legacy format hint indicator) and direction reversal action.
 */

import { ReversePairCommand, SetPairTypeCommand } from '../core/commands.ts';
import { hasLegacyTypeHint, type ScgPair } from '../core/model.ts';
import { CANONICAL_PAIR_TYPES_010 } from '../core/types.ts';
import type { EditorController } from '../input/controller.ts';
import { getPairTypeLabel } from './labels.ts';

/** Props for `PairInspectorSection`. */
export interface PairInspectorSectionProps {
  readonly controller: EditorController;
  readonly pair: ScgPair;
}

/** Renders the OSTIS 0.10 connector type selector and direction reversal button for a selected pair. */
export function PairInspectorSection({ controller, pair }: PairInspectorSectionProps) {
  const isLegacy = hasLegacyTypeHint(pair);
  return (
    <>
      {isLegacy && (
        <div className="info-banner muted-banner">
          <span>
            Устаревший тип GWF ({getPairTypeLabel(pair.scType, true)}) сопоставлен с каноническим типом OSTIS 0.10.
          </span>
          <button
            type="button"
            className="link-btn"
            onClick={() => controller.executeCommand(new SetPairTypeCommand(pair.id, pair.scType))}
          >
            Закрепить тип 0.10
          </button>
        </div>
      )}
      <label className="field">
        <span>Тип sc-коннектора (OSTIS 0.10)</span>
        <select
          value={pair.scType}
          onChange={(e) => controller.executeCommand(new SetPairTypeCommand(pair.id, Number(e.target.value)))}
        >
          {!CANONICAL_PAIR_TYPES_010.includes(pair.scType) && (
            <option value={pair.scType}>{getPairTypeLabel(pair.scType, isLegacy)}</option>
          )}
          {CANONICAL_PAIR_TYPES_010.map((scType) => (
            <option key={scType} value={scType}>
              {getPairTypeLabel(scType)}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        className="secondary-btn"
        onClick={() => controller.executeCommand(new ReversePairCommand(pair.id))}
      >
        Развернуть направление
      </button>
    </>
  );
}
