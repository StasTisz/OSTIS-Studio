/*
 * Contour and Bus inspector section: contextual summary and owner-node shortcut for buses.
 */

import { childrenOf } from '../core/document.ts';
import type { ScgBus, ScgContour, ScgDocument } from '../core/model.ts';
import type { EditorController } from '../input/controller.ts';

/** Props for `ContourBusInspectorSection`. */
export interface ContourBusInspectorSectionProps {
  readonly controller: EditorController;
  readonly doc: ScgDocument;
  readonly element: ScgBus | ScgContour;
}

/** Renders contextual metadata and navigation actions for a selected `ScgBus` or `ScgContour`. */
export function ContourBusInspectorSection({ controller, doc, element }: ContourBusInspectorSectionProps) {
  if (element.kind === 'bus') {
    const ownerExists = doc.elements.has(element.ownerId);
    return (
      <>
        <div className="info-banner muted-banner">
          <span>
            Шина узла #{element.ownerId} · точек: {element.points.length}
          </span>
          {ownerExists && (
            <button type="button" className="link-btn" onClick={() => controller.select([element.ownerId])}>
              К владельцу
            </button>
          )}
        </div>
        <div className="info-banner muted-banner">
          Шина в OSTIS 0.10 является визуальным продолжением узла-владельца и не имеет собственных{' '}
          <code>system_idtf</code> / <code>nrel_main_idtf</code> — редактируйте идентификаторы у узла-владельца.
        </div>
      </>
    );
  }

  const childCount = childrenOf(doc, element.id).length;
  return (
    <div className="info-banner muted-banner">
      <span>
        Контур (<code>sc_node_structure</code>) · внутри: {childCount} эл. · вершин: {element.points.length}
      </span>
    </div>
  );
}
