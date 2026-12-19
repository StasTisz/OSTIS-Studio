/*
 * Node-specific inspector section: visual alias navigation, prefix-inferred type promotion,
 * OSTIS 0.10 sc-node / sc-link type selector, and `MediaContentEditor`.
 */

import { useMemo } from 'react';
import { SetNodeTypeCommand } from '../core/commands.ts';
import { getInferredScType, type ScgNode } from '../core/model.ts';
import { CANONICAL_NODE_TYPES_010, ScType } from '../core/types.ts';
import type { EditorController } from '../input/controller.ts';
import { getNodeTypeLabel } from './labels.ts';
import { MediaContentEditor } from './MediaContentEditor.tsx';

const LINK_TYPE_OPTIONS: readonly number[] = [
  ScType.NodeLink.value,
  ScType.ConstNodeLink.value,
  ScType.VarNodeLink.value,
  ScType.NodeLinkClass.value,
  ScType.ConstNodeLinkClass.value,
  ScType.VarNodeLinkClass.value,
];

/** Props for `NodeInspectorBanners`. */
export interface NodeInspectorBannersProps {
  readonly controller: EditorController;
  readonly node: ScgNode;
}

/** Banners displayed above identifier fields for visual aliases and prefix-inferred types. */
export function NodeInspectorBanners({ controller, node }: NodeInspectorBannersProps) {
  const inferredType = getInferredScType(node);
  const aliasTargetExists =
    node.visualAliasOfId !== undefined && controller.getDocument().elements.has(node.visualAliasOfId);

  return (
    <>
      {node.visualAliasOfId !== undefined && (
        <div className="info-banner">
          <span>
            Визуальный клон узла #{node.visualAliasOfId}
            {!aliasTargetExists && ' (оригинал отсутствует)'}
          </span>
          {aliasTargetExists && (
            <button type="button" className="link-btn" onClick={() => controller.select([node.visualAliasOfId!])}>
              К оригиналу
            </button>
          )}
        </div>
      )}

      {inferredType !== undefined && (
        <div className="info-banner muted-banner">
          <span>Значок по префиксу: {getNodeTypeLabel(inferredType)} (в памяти задан общий scType).</span>
          <button
            type="button"
            className="link-btn"
            onClick={() => controller.executeCommand(new SetNodeTypeCommand(node.id, inferredType))}
          >
            Закрепить тип
          </button>
        </div>
      )}
    </>
  );
}

/** Props for `NodeInspectorSection`. */
export interface NodeInspectorSectionProps {
  readonly controller: EditorController;
  readonly node: ScgNode;
  readonly onToast: (msg: string) => void;
}

/** Renders the OSTIS 0.10 node/link type selector and embedded `MediaContentEditor` for a selected node. */
export function NodeInspectorSection({ controller, node, onToast }: NodeInspectorSectionProps) {
  const nodeTypeOptions = useMemo(() => {
    const showLinkTypes = node.content.kind !== 'empty' || ScType.from(node.scType).isLink();
    const base = showLinkTypes ? [...LINK_TYPE_OPTIONS, ...CANONICAL_NODE_TYPES_010] : [...CANONICAL_NODE_TYPES_010];
    return base.includes(node.scType) ? base : [node.scType, ...base];
  }, [node.content.kind, node.scType]);

  return (
    <>
      <label className="field">
        <span>Тип sc-элемента (OSTIS 0.10)</span>
        <select
          value={node.scType}
          onChange={(e) => controller.executeCommand(new SetNodeTypeCommand(node.id, Number(e.target.value)))}
        >
          {nodeTypeOptions.map((scType) => (
            <option key={scType} value={scType}>
              {getNodeTypeLabel(scType)}
            </option>
          ))}
        </select>
      </label>

      <MediaContentEditor controller={controller} node={node} onToast={onToast} />
    </>
  );
}
