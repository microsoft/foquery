/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import type * as Types from "./types.js";

// Keep public timestamps in epoch milliseconds while ordering synchronous focus changes.
type FocusSource = Pick<Types.LeafNode, "lastFocused">;
const focusOrder = new WeakMap<FocusSource, number>();
let nextFocusOrder = 0;

export function getFocusOrder(node: FocusSource): number {
  return focusOrder.get(node) ?? 0;
}

export function compareFocusRecency(a: FocusSource, b: FocusSource): number {
  const difference = (a.lastFocused ?? 0) - (b.lastFocused ?? 0);
  if (difference || a.lastFocused === undefined || b.lastFocused === undefined) return difference;
  return getFocusOrder(a) - getFocusOrder(b);
}

export function propagateFocus(
  node: Types.LeafNode | Types.ParentNode,
  target: WeakRef<Element> | undefined,
): void {
  if (node.lastFocused === undefined) return;
  const order = getFocusOrder(node);
  for (let p = node.parent; p; p = p.parent) {
    if (p.lastFocused !== undefined && compareFocusRecency(p, node) >= 0) break;
    p.lastFocused = node.lastFocused;
    p.lastFocusedElement = target;
    focusOrder.set(p, order);
    p.xmlElement.setAttribute("lastFocused", String(node.lastFocused));
  }
}

export function recordFocus(node: Types.LeafNode | Types.ParentNode, element: Element): void {
  const target = new WeakRef(element);
  node.lastFocused = Date.now();
  focusOrder.set(node, ++nextFocusOrder);
  if ("xmlElements" in node) {
    for (const xmlElement of node.xmlElements.values()) {
      xmlElement.setAttribute("lastFocused", String(node.lastFocused));
    }
  } else {
    node.lastFocusedElement = target;
    node.xmlElement.setAttribute("lastFocused", String(node.lastFocused));
  }
  propagateFocus(node, target);
}
