/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import * as Types from "./types.js";

export class FoQueryLeafNode implements Types.FoQueryLeafNode {
  private _root: Types.RootNode;
  private _parent: Types.ParentNode | undefined;
  private _element: HTMLElement | undefined;
  private _attached = false;

  public readonly leaf: Types.LeafNode;
  public readonly onFocusIn: () => void;

  constructor(inputNames: readonly string[], root: Types.RootNode, focus?: () => boolean) {
    this._root = root;
    const names = uniqueNames(inputNames);
    validateNames(root.xmlDoc, names);

    this.leaf = {
      xmlElements: new Map(),
      names,
      element: undefined!,
      parent: undefined,
      lastFocused: undefined,
      focus,
      checkCallbacks: new Set(),
    };

    this.onFocusIn = () => recordLeafFocus(this.leaf);
  }

  public registerCheck(callback: Types.CheckCallback): () => void {
    this.leaf.checkCallbacks.add(callback);
    return () => {
      this.leaf.checkCallbacks.delete(callback);
    };
  }

  public rename(inputNames: readonly string[]): void {
    if (this._hasNames(inputNames)) return;
    const names = uniqueNames(inputNames);
    if (names.length !== inputNames.length && this._hasNames(names)) return;
    validateNames(this._root.xmlDoc, names);

    if (!this._attached || !this._parent) {
      this.leaf.names = names;
      return;
    }

    const oldXmlElements = this.leaf.xmlElements;
    const newXmlElements = new Map<string, Types.XmlElement>();

    for (const name of names) {
      const existing = oldXmlElements.get(name);
      if (existing) {
        newXmlElements.set(name, existing);
        oldXmlElements.delete(name);
      } else {
        const xmlElement = this._createXmlElement(name);
        newXmlElements.set(name, xmlElement);
        this._parent.xmlElement.appendChild(xmlElement);
      }
    }

    oldXmlElements.forEach((xmlElement) => {
      xmlElement.remove();
      delete (xmlElement as Types.XmlElement).foQueryLeafNode;
    });

    this.leaf.names = names;
    this.leaf.xmlElements = newXmlElements;

    this._root.notify(this.leaf);
  }

  private _hasNames(names: readonly string[]): boolean {
    const { names: current, xmlElements } = this.leaf;
    return (
      this._attached &&
      current.length === names.length &&
      xmlElements.size === names.length &&
      names.every((name, index) => name === current[index] && xmlElements.has(name))
    );
  }

  private _createXmlElement(name: string): Types.XmlElement {
    const xmlElement: Types.XmlElement = this._root.xmlDoc.createElement(name);
    xmlElement.setAttribute("type", "leaf");
    if (this.leaf.lastFocused !== undefined) {
      xmlElement.setAttribute("lastFocused", this.leaf.lastFocused.toString());
    }
    xmlElement.foQueryLeafNode = this.leaf;
    return xmlElement;
  }

  /** @internal Called by FoQueryParentNode/FoQueryRootNode.appendLeaf() */
  _attach(parent: Types.ParentNode, element: HTMLElement): void {
    if (this._attached) return;
    if (parent.xmlElement.ownerDocument !== this._root.xmlDoc) {
      throw new Error("Cannot attach a leaf to another FoQuery root");
    }
    this._attached = true;

    this._parent = parent;
    this._element = element;
    this.leaf.element = new WeakRef(element);

    element.addEventListener("focusin", this.onFocusIn, true);

    this.leaf.parent = parent;
    parent.leafs.add(this.leaf);

    for (const name of this.leaf.names) {
      const xmlElement = this._createXmlElement(name);
      this.leaf.xmlElements.set(name, xmlElement);
      parent.xmlElement.appendChild(xmlElement);
    }

    if (hasFocusWithin(element)) this.onFocusIn();

    this._root.notify(this.leaf);
  }

  public remove(): void {
    if (!this._attached) return;
    this._attached = false;

    this._element?.removeEventListener("focusin", this.onFocusIn, true);
    this._element = undefined;

    if (this._parent) {
      this._parent.leafs.delete(this.leaf);
    }

    this.leaf.parent = undefined;
    this._parent = undefined;

    this.leaf.xmlElements.forEach((xmlElement) => {
      xmlElement.remove();
      delete (xmlElement as Types.XmlElement).foQueryLeafNode;
    });
    this.leaf.xmlElements.clear();

    this._root.notify(this.leaf, true);
  }
}

/** Throws on an invalid XML name, so that no partial tree change is made later. */
function validateNames(xmlDoc: Document, names: string[]): void {
  for (const name of names) {
    xmlDoc.createElement(name);
  }
}

function uniqueNames(names: readonly string[]): string[] {
  return names.length > 1 ? Array.from(new Set(names)) : names.slice();
}

// Keep public timestamps in epoch milliseconds while ordering synchronous focus changes.
type FocusSource = Pick<Types.LeafNode, "lastFocused">;
const focusOrder = new WeakMap<FocusSource, number>();
let nextFocusOrder = 0;

export function compareFocusRecency(a: FocusSource, b: FocusSource): number {
  const difference = (a.lastFocused ?? 0) - (b.lastFocused ?? 0);
  if (difference || a.lastFocused === undefined || b.lastFocused === undefined) return difference;
  return (focusOrder.get(a) ?? 0) - (focusOrder.get(b) ?? 0);
}

export function propagateFocus(node: Types.LeafNode | Types.ParentNode): void {
  if (node.lastFocused === undefined) return;
  const order = focusOrder.get(node) ?? 0;
  for (let p = node.parent; p; p = p.parent) {
    if (p.lastFocused !== undefined && compareFocusRecency(p, node) >= 0) break;
    p.lastFocused = node.lastFocused;
    focusOrder.set(p, order);
    p.xmlElement.setAttribute("lastFocused", String(node.lastFocused));
  }
}

export function recordLeafFocus(leaf: Types.LeafNode): void {
  const lastFocused = Date.now();
  leaf.lastFocused = lastFocused;
  focusOrder.set(leaf, ++nextFocusOrder);
  propagateFocus(leaf);
  for (const xmlElement of leaf.xmlElements.values()) {
    xmlElement.setAttribute("lastFocused", String(lastFocused));
  }
}

export function hasFocusWithin(el: HTMLElement): boolean {
  // A detached element's root node is not a Document/ShadowRoot and has no activeElement.
  const rootNode = el.getRootNode() as Partial<DocumentOrShadowRoot>;
  const active = rootNode.activeElement;
  return !!active && (active === el || el.contains(active));
}
