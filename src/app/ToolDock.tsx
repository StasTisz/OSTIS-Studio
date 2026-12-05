/*
 * Left tool dock with the six SCg tools and the fly-out palettes of canonical OSTIS 0.10 node / pair types.
 */

import { CANONICAL_NODE_TYPES_010, CANONICAL_PAIR_TYPES_010 } from '../core/types.ts';
import type { EditorController } from '../input/controller.ts';
import type { RenderTheme } from '../rendering/alphabet.ts';
import { ScgGlyph } from './ScgGlyph.tsx';
import { ToolIcon } from './icons.tsx';
import { getNodeTypeLabel, getPairTypeLabel, getShortNodeLabel, getShortPairLabel, TOOL_META } from './labels.ts';

interface ToolDockProps {
  readonly controller: EditorController;
  readonly theme: RenderTheme;
}

export function ToolDock({ controller, theme }: ToolDockProps) {
  const tool = controller.getTool();
  const activeNodeType = controller.getActiveNodeType();
  const activePairType = controller.getActivePairType();

  return (
    <div className="cad-dock-wrap">
      <nav className="cad-tool-dock" aria-label="Инструменты SCg">
        {TOOL_META.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`cad-tool-btn ${tool === item.id ? 'active' : ''}`}
            title={`${item.label} (${item.hotkey})`}
            aria-label={item.label}
            onClick={() => controller.setTool(item.id)}
          >
            <ToolIcon tool={item.id} />
            <span className="tool-hotkey">{item.hotkey}</span>
          </button>
        ))}
      </nav>

      {tool === 'node' && (
        <div className="type-palette" aria-label="Тип узла SCg">
          <div className="cad-palette-header">УЗЕЛ SCg</div>
          <div className="palette-grid">
            {CANONICAL_NODE_TYPES_010.map((scType) => (
              <button
                key={scType}
                type="button"
                className={`glyph-btn ${activeNodeType === scType ? 'active' : ''}`}
                onClick={() => controller.setActiveNodeType(scType)}
                title={getNodeTypeLabel(scType)}
              >
                <ScgGlyph kind="node" scType={scType} theme={theme} />
                <span>{getShortNodeLabel(scType)}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {tool === 'pair' && (
        <div className="type-palette" aria-label="Тип пары SCg">
          <div className="cad-palette-header">КОННЕКТОР SCg</div>
          <div className="palette-grid pairs">
            {CANONICAL_PAIR_TYPES_010.map((scType) => (
              <button
                key={scType}
                type="button"
                className={`glyph-btn ${activePairType === scType ? 'active' : ''}`}
                onClick={() => controller.setActivePairType(scType)}
                title={getPairTypeLabel(scType)}
              >
                <ScgGlyph kind="pair" scType={scType} theme={theme} />
                <span>{getShortPairLabel(scType)}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
