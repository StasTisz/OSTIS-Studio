/*
 * Left tool dock with the six SCg tools and grouped fly-out palettes for canonical OSTIS 0.10 types.
 */

import type { EditorController } from '../input/controller.ts';
import type { RenderTheme } from '../rendering/alphabet.ts';
import { ScgGlyph } from './ScgGlyph.tsx';
import { ToolIcon } from './icons.tsx';
import {
  getNodeTypeLabel,
  getPairTypeLabel,
  getShortNodeLabel,
  getShortPairLabel,
  NODE_PALETTE_GROUPS,
  PAIR_PALETTE_GROUPS,
  TOOL_META,
} from './labels.ts';

interface ToolDockProps {
  readonly controller: EditorController;
  readonly theme: RenderTheme;
}

/** Floating bottom CAD-style tool dock with OSTIS 0.10 node/pair creation sub-palettes. */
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
            aria-pressed={tool === item.id}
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
        <div className="type-palette" aria-label="Типы узлов SCg">
          <div className="cad-palette-header">УЗЛЫ OSTIS 0.10</div>
          {NODE_PALETTE_GROUPS.map((group) => (
            <div key={group.title} className="palette-section">
              <div className="palette-section-title">{group.title}</div>
              <div className="palette-grid">
                {group.types.map((scType) => (
                  <button
                    key={scType}
                    type="button"
                    className={`glyph-btn ${activeNodeType === scType ? 'active' : ''}`}
                    aria-pressed={activeNodeType === scType}
                    onClick={() => controller.setActiveNodeType(scType)}
                    title={getNodeTypeLabel(scType)}
                  >
                    <ScgGlyph kind="node" scType={scType} theme={theme} />
                    <span>{getShortNodeLabel(scType)}</span>
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {tool === 'pair' && (
        <div className="type-palette" aria-label="Типы коннекторов SCg">
          <div className="cad-palette-header">КОННЕКТОРЫ OSTIS 0.10</div>
          {PAIR_PALETTE_GROUPS.map((group) => (
            <div key={group.title} className="palette-section">
              <div className="palette-section-title">{group.title}</div>
              <div className="palette-grid pairs">
                {group.types.map((scType) => (
                  <button
                    key={scType}
                    type="button"
                    className={`glyph-btn ${activePairType === scType ? 'active' : ''}`}
                    aria-pressed={activePairType === scType}
                    onClick={() => controller.setActivePairType(scType)}
                    title={getPairTypeLabel(scType)}
                  >
                    <ScgGlyph kind="pair" scType={scType} theme={theme} />
                    <span>{getShortPairLabel(scType)}</span>
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
