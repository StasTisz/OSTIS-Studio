/*
 * Left tool dock with the six SCg tools and the fly-out palettes of node / pair types.
 */

import { allNodeTypeAliases, allPairTypeAliases } from '../core/types.ts';
import type { EditorController } from '../input/controller.ts';
import type { RenderTheme } from '../rendering/alphabet.ts';
import { ScgGlyph } from './ScgGlyph.tsx';
import { ToolIcon } from './icons.tsx';
import { SHORT_NODE_LABELS, SHORT_PAIR_LABELS, TOOL_META } from './labels.ts';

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
            {allNodeTypeAliases().map((alias) => (
              <button
                key={alias}
                type="button"
                className={`glyph-btn ${activeNodeType === alias ? 'active' : ''}`}
                onClick={() => controller.setActiveNodeType(alias)}
                title={alias}
              >
                <ScgGlyph kind="node" type={alias} theme={theme} />
                <span>{SHORT_NODE_LABELS[alias]}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {tool === 'pair' && (
        <div className="type-palette" aria-label="Тип пары SCg">
          <div className="cad-palette-header">КОННЕКТОР SCg</div>
          <div className="palette-grid pairs">
            {allPairTypeAliases().map((alias) => (
              <button
                key={alias}
                type="button"
                className={`glyph-btn ${activePairType === alias ? 'active' : ''}`}
                onClick={() => controller.setActivePairType(alias)}
                title={alias}
              >
                <ScgGlyph kind="pair" type={alias} theme={theme} />
                <span>{SHORT_PAIR_LABELS[alias]}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
