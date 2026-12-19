/*
 * Structural, referential, type-mask, coordinate, and scAddr integrity validator for `ScgDocument`.
 */

import { topoSort } from './graph.ts';
import { NO_PARENT, type Point, type ScgDocument, type ScgElement } from './model.ts';
import { isValidNodeScType, isValidPairScType } from './types.ts';

/** Structural or referential integrity problem reported by `validateDocument`. */
export interface ScgIssue {
  /** Id of the broken element, or null for a document-level problem. */
  elementId: string | null;
  message: string;
}

const MAX_SC_ADDR = 0xffffffff;

function isValidScAddr(addr: number): boolean {
  return Number.isInteger(addr) && addr >= 1 && addr <= MAX_SC_ADDR;
}

function isFinitePoint(point: Point): boolean {
  return Number.isFinite(point.x) && Number.isFinite(point.y);
}

function isValidDot(dot: number): boolean {
  return Number.isFinite(dot) && dot >= 0;
}

/** Resolves a node's canonical root id through `visualAliasOfId` safely (cycles collapse to min id inside the cycle). */
function resolveCanonicalId(doc: ScgDocument, element: ScgElement): string {
  if (element.kind !== 'node' || element.visualAliasOfId === undefined) return element.id;
  const path: string[] = [element.id];
  const visited = new Set<string>(path);
  let curId = element.id;
  let nextId: string | undefined = element.visualAliasOfId;
  while (nextId !== undefined) {
    if (visited.has(nextId)) {
      const cycleStart = path.indexOf(nextId);
      let minId = path[cycleStart]!;
      for (let i = cycleStart + 1; i < path.length; i++) {
        if (path[i]! < minId) minId = path[i]!;
      }
      return minId;
    }
    const target = doc.elements.get(nextId);
    if (target?.kind !== 'node') return curId;
    visited.add(target.id);
    path.push(target.id);
    curId = target.id;
    nextId = target.visualAliasOfId;
  }
  return curId;
}

/**
 * Checks that every reference resolves, all cycles are caught, coordinates/dots are finite,
 * `ScType` masks are consistent, `scAddr` bindings are valid and unique per canonical element,
 * and every shape is well formed.
 */
export function validateDocument(doc: ScgDocument): ScgIssue[] {
  const issues: ScgIssue[] = [];
  const issue = (elementId: string, message: string): void => {
    issues.push({ elementId, message });
  };
  const busOwners = new Map<string, string>();
  const scAddrOwners = new Map<number, { elementId: string; canonicalId: string }>();
  const selfParentIds = new Set<string>();
  const selfPairIds = new Set<string>();
  const selfAliasIds = new Set<string>();
  const contourIds: string[] = [];
  const pairIds: string[] = [];
  const aliasNodeIds: string[] = [];

  for (const [mapKey, element] of doc.elements.entries()) {
    const reportId = element.id;
    if (element.id === '') {
      issue(mapKey, 'element id must not be empty');
    } else if (element.id === NO_PARENT) {
      issue(mapKey, `element id "${NO_PARENT}" is reserved`);
    }
    if (mapKey !== element.id) {
      issue(mapKey, `map key "${mapKey}" does not match element id "${element.id}"`);
    }

    if (element.scAddr !== undefined) {
      if (element.kind === 'bus') {
        issue(reportId, 'bus must not have scAddr');
      } else if (!isValidScAddr(element.scAddr)) {
        issue(reportId, `invalid scAddr "${element.scAddr}" (expected uint32 in 1..0xffffffff)`);
      } else {
        const canonicalId = resolveCanonicalId(doc, element);
        const existing = scAddrOwners.get(element.scAddr);
        if (existing === undefined) {
          scAddrOwners.set(element.scAddr, { elementId: reportId, canonicalId });
        } else if (existing.canonicalId !== canonicalId) {
          issue(reportId, `duplicate scAddr ${element.scAddr} already assigned to element "${existing.elementId}"`);
        }
      }
    }

    if (element.parentId !== NO_PARENT) {
      const parent = doc.elements.get(element.parentId);
      if (parent === undefined) issue(reportId, `parent "${element.parentId}" does not exist`);
      else if (parent.kind !== 'contour') issue(reportId, `parent "${parent.id}" is a ${parent.kind}, not a contour`);
      else if (parent.id === element.id) {
        issue(reportId, 'contains itself');
        selfParentIds.add(element.id);
      }
    }

    switch (element.kind) {
      case 'node': {
        if (!isValidNodeScType(element.scType)) {
          issue(reportId, `invalid node scType: 0x${element.scType.toString(16)}`);
        }
        if (element.inferredScType !== undefined && !isValidNodeScType(element.inferredScType)) {
          issue(reportId, `invalid node inferredScType: 0x${element.inferredScType.toString(16)}`);
        }
        if (!isFinitePoint(element.pos)) {
          issue(reportId, `non-finite position (${element.pos.x}, ${element.pos.y})`);
        }
        if (element.visualAliasOfId !== undefined) {
          const target = doc.elements.get(element.visualAliasOfId);
          if (target === undefined) {
            issue(reportId, `visualAliasOfId "${element.visualAliasOfId}" does not exist`);
          } else if (target.kind !== 'node') {
            issue(reportId, `visualAliasOfId "${target.id}" is a ${target.kind}, not a node`);
          } else if (target.id === element.id) {
            issue(reportId, 'visualAliasOfId references itself');
            selfAliasIds.add(element.id);
          } else {
            aliasNodeIds.push(element.id);
          }
        }
        break;
      }
      case 'pair': {
        if (!isValidPairScType(element.scType)) {
          issue(reportId, `invalid pair scType: 0x${element.scType.toString(16)}`);
        }
        let isSelf = false;
        for (const [role, targetId] of [
          ['begin', element.beginId],
          ['end', element.endId],
        ] as const) {
          if (!doc.elements.has(targetId)) {
            issue(reportId, `${role} object "${targetId}" does not exist`);
          } else if (targetId === element.id) {
            issue(reportId, `${role} references itself`);
            isSelf = true;
          }
        }
        if (isSelf) selfPairIds.add(element.id);
        else pairIds.push(element.id);

        if (!isValidDot(element.beginDot)) {
          issue(reportId, `invalid beginDot "${element.beginDot}" (expected finite number >= 0)`);
        }
        if (!isValidDot(element.endDot)) {
          issue(reportId, `invalid endDot "${element.endDot}" (expected finite number >= 0)`);
        }
        for (let i = 0; i < element.points.length; i++) {
          const p = element.points[i]!;
          if (!isFinitePoint(p)) issue(reportId, `non-finite point at index ${i} (${p.x}, ${p.y})`);
        }
        break;
      }
      case 'bus': {
        const owner = doc.elements.get(element.ownerId);
        if (owner === undefined) issue(reportId, `owner node "${element.ownerId}" does not exist`);
        else if (owner.kind !== 'node') issue(reportId, `owner "${owner.id}" is a ${owner.kind}, not a node`);
        const otherBus = busOwners.get(element.ownerId);
        if (otherBus !== undefined) issue(reportId, `owner node "${element.ownerId}" already has bus "${otherBus}"`);
        busOwners.set(element.ownerId, reportId);
        if (element.points.length < 2) issue(reportId, 'has fewer than two points');
        for (let i = 0; i < element.points.length; i++) {
          const p = element.points[i]!;
          if (!isFinitePoint(p)) issue(reportId, `non-finite point at index ${i} (${p.x}, ${p.y})`);
        }
        break;
      }
      case 'contour': {
        if (element.points.length < 3) issue(reportId, 'has fewer than three points');
        for (let i = 0; i < element.points.length; i++) {
          const p = element.points[i]!;
          if (!isFinitePoint(p)) issue(reportId, `non-finite point at index ${i} (${p.x}, ${p.y})`);
        }
        if (!selfParentIds.has(element.id)) contourIds.push(element.id);
        break;
      }
    }
  }

  if (contourIds.length > 1) {
    const { cyclic } = topoSort(contourIds, (id) => {
      const el = doc.elements.get(id);
      if (el?.kind !== 'contour' || el.parentId === NO_PARENT || selfParentIds.has(el.parentId)) return [];
      return [el.parentId];
    });
    for (const id of cyclic) issue(id, 'participates in a parentId cycle');
  }

  if (pairIds.length > 1) {
    const { cyclic } = topoSort(pairIds, (id) => {
      const el = doc.elements.get(id);
      if (el?.kind !== 'pair') return [];
      const deps: string[] = [];
      if (!selfPairIds.has(el.beginId)) deps.push(el.beginId);
      if (!selfPairIds.has(el.endId)) deps.push(el.endId);
      return deps;
    });
    for (const id of cyclic) issue(id, 'participates in a pair reference cycle');
  }

  if (aliasNodeIds.length > 1) {
    const { cyclic } = topoSort(aliasNodeIds, (id) => {
      const el = doc.elements.get(id);
      if (el?.kind !== 'node' || el.visualAliasOfId === undefined || selfAliasIds.has(el.visualAliasOfId)) return [];
      return [el.visualAliasOfId];
    });
    for (const id of cyclic) issue(id, 'participates in a visualAliasOfId cycle');
  }

  return issues;
}
