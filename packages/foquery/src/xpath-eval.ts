/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import type * as Types from "./types.js";
import { ownership, rootForDocument } from "./dom-ownership.js";
import { parseHistoryExpression } from "./xpath-utils.js";

export function queryHistory(
  root: Types.RootNode,
  contextNode: Node,
  xpath = ".",
  includeChildren = false,
  descending = true,
  limit = Infinity,
): Element[] {
  if (contextNode.getRootNode() !== root.xmlDoc) return [];
  const parents = new Set<Types.ParentNode>();
  for (const match of evaluateNative(root.xmlDoc, contextNode, xpath)) {
    const parent = match === root.xmlElement ? root : match.foQueryParentNode;
    if (parent) parents.add(parent);
  }
  return ownership(root).history(parents, includeChildren, descending, limit);
}

export function evaluateXPath(
  xmlDoc: Document,
  contextNode: Node,
  xpath: string,
): Types.FoQueryXmlElement[] {
  return evaluateRequestXPath(xmlDoc, contextNode, xpath);
}

export function evaluateRequestXPath(
  xmlDoc: Document,
  contextNode: Node,
  xpath: string,
  unavailable?: () => void,
): Types.FoQueryXmlElement[] {
  if (contextNode.getRootNode() !== xmlDoc) return [];
  const history = parseHistoryExpression(xpath);
  if (!history) return evaluateNative(xmlDoc, contextNode, xpath, unavailable);
  const root = rootForDocument(xmlDoc);
  if (!root) return [];
  const { selector, includeChildren, descending, limit, index } = history;
  const elements = queryHistory(root, contextNode, selector, includeChildren, descending, limit);
  if (index === undefined) return elements;
  return elements[index] ? [elements[index]] : [];
}

function evaluateNative(
  xmlDoc: Document,
  contextNode: Node,
  xpath: string,
  unavailable?: () => void,
): Types.FoQueryXmlElement[] {
  const root = rootForDocument(xmlDoc);
  try {
    const result = xmlDoc.evaluate(
      xpath,
      contextNode,
      null,
      XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
      null,
    );

    const elements: Types.FoQueryXmlElement[] = [];

    for (let i = 0; i < result.snapshotLength; i++) {
      const node = result.snapshotItem(i) as Types.FoQueryXmlElement | null;
      if (node?.nodeType !== 1) continue;
      if (node.foQueryLeafNode || node.foQueryRemoteFrameRef) {
        const target =
          node.foQueryLeafNode?.element ?? node.foQueryRemoteFrameRef?.iframeElement.deref();
        if (!target) continue;
        if (
          !target.isConnected ||
          (root && target.ownerDocument !== root.window.document) ||
          node.foQueryRemoteFrameRef?.unavailable
        ) {
          unavailable?.();
          continue;
        }
      }
      elements.push(node);
    }

    return elements;
  } catch {
    return [];
  }
}
