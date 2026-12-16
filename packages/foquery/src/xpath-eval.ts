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
): Types.XmlElement[] {
  const history = parseHistoryExpression(xpath);
  if (!history) return evaluateNative(xmlDoc, contextNode, xpath);
  const root = rootForDocument(xmlDoc);
  if (!root) return [];
  const { selector, includeChildren, descending, limit, index } = history;
  const elements = queryHistory(root, contextNode, selector, includeChildren, descending, limit);
  if (index === undefined) return elements;
  return elements[index] ? [elements[index]] : [];
}

function evaluateNative(xmlDoc: Document, contextNode: Node, xpath: string): Types.XmlElement[] {
  try {
    const result = xmlDoc.evaluate(
      xpath,
      contextNode,
      null,
      XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
      null,
    );

    const elements: Types.XmlElement[] = [];

    for (let i = 0; i < result.snapshotLength; i++) {
      const node = result.snapshotItem(i);
      if (node?.nodeType === 1) {
        elements.push(node as Types.XmlElement);
      }
    }

    return elements;
  } catch {
    return [];
  }
}
