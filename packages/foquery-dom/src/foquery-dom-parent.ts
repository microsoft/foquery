/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import type { Types } from "foquery";
import { FoQueryParentNode, FoQueryLeafNode } from "foquery";

const PARENT_ATTR = "data-foquery-parent";

type BoundElement = HTMLElement & {
  __foQueryParent?: FoQueryDOMParentBinding;
  __foQueryDOMLeaf?: FoQueryDOMLeaf;
};

export interface FoQueryDOMParentBinding {
  readonly node: Types.ParentNode;
  remove(): void;
}

interface Binding {
  remove(): void;
}

// Each root has its own XML document, even for nested containers in the same HTML document.
export const rootBindings = new WeakMap<
  Document,
  { container: HTMLElement; bindings: Map<Element, Binding[]> }
>();

export function trackBinding(doc: Document, element: HTMLElement, binding: Binding): void {
  const bindings = rootBindings.get(doc)?.bindings;
  if (!bindings) return;
  const existing = bindings.get(element);
  if (existing) existing.push(binding);
  else bindings.set(element, [binding]);
}

export function untrackBinding(doc: Document, element: HTMLElement, binding: Binding): void {
  const bindings = rootBindings.get(doc)?.bindings;
  if (!bindings) return;
  const existing = bindings.get(element);
  if (!existing) return;
  const index = existing.indexOf(binding);
  if (index !== -1) existing.splice(index, 1);
  if (!existing.length) bindings.delete(element);
}

// Release the old binding synchronously rather than waiting for its observer.
export function detachMovedParent(element: BoundElement): void {
  const previous = element.__foQueryParent;
  if (!previous) return;
  const container = rootBindings.get(previous.node.xmlElement.ownerDocument)?.container;
  if (container && !container.contains(element)) previous.remove();
}

export class FoQueryDOMParent {
  public readonly history: Types.History;
  private _coreNode: FoQueryParentNode;
  private _unbind: () => void;
  private _root: Types.RootNode;
  private _element: BoundElement;

  public get node(): Types.ParentNode {
    return this._coreNode.node;
  }

  /** @internal Use appendParent() on a FoQueryDOMParent or FoQueryDOMRoot instead. */
  constructor(element: HTMLElement, coreNode: FoQueryParentNode, root: Types.RootNode) {
    this._element = element;
    this._root = root;
    this._coreNode = coreNode;
    this.history = coreNode.history;
    this._unbind = coreNode.bindRegion(element);

    detachMovedParent(element);
    element.setAttribute(PARENT_ATTR, coreNode.node.name);

    this._element.__foQueryParent = this;
    trackBinding(root.xmlDoc, element, this);
  }

  public rename(name: string): void {
    this._coreNode.rename(name);
    if (this._element.__foQueryParent?.node === this.node) {
      this._element.setAttribute(PARENT_ATTR, name);
    }
  }

  public appendParent(
    element: HTMLElement,
    name: string,
    focus?: string,
    options?: Types.HistoryOptions,
  ): FoQueryDOMParent {
    const child = new FoQueryParentNode(name, this._root, { ...options, focus });
    this._coreNode.appendParent(child);
    return new FoQueryDOMParent(element, child, this._root);
  }

  public appendLeaf(
    element: HTMLElement,
    names: readonly string[],
    focus?: () => boolean,
  ): FoQueryDOMLeaf {
    const leaf = new FoQueryLeafNode(names, this._root, focus);
    this._coreNode.appendLeaf(leaf, element);
    return new FoQueryDOMLeaf(element, leaf);
  }

  public remove(): void {
    untrackBinding(this._root.xmlDoc, this._element, this);
    this._unbind();
    this._coreNode.remove();

    if (this._element.__foQueryParent?.node === this.node) {
      this._element.removeAttribute(PARENT_ATTR);
      delete this._element.__foQueryParent;
    }
  }
}

export class FoQueryDOMLeaf {
  private _coreLeaf: FoQueryLeafNode;
  private _element: BoundElement;

  public get leaf() {
    return this._coreLeaf.leaf;
  }

  /** @internal Use appendLeaf() on a FoQueryDOMParent or FoQueryDOMRoot instead. */
  constructor(element: HTMLElement, coreLeaf: FoQueryLeafNode) {
    this._element = element;
    this._coreLeaf = coreLeaf;

    const previous = this._element.__foQueryDOMLeaf;
    const doc = previous?.leaf.parent?.xmlElement.ownerDocument;
    const container = doc && rootBindings.get(doc)?.container;
    if (container && !container.contains(element)) previous?.remove();
    element.setAttribute("data-foquery-leaf", coreLeaf.leaf.names.join(","));
    this._element.__foQueryDOMLeaf = this;
    const parent = this.leaf.parent;
    if (parent) trackBinding(parent.xmlElement.ownerDocument, element, this);
  }

  public rename(names: readonly string[]): void {
    this._coreLeaf.rename(names);
    if (this._element.__foQueryDOMLeaf === this) {
      this._element.setAttribute("data-foquery-leaf", this.leaf.names.join(","));
    }
  }

  public remove(): void {
    const parent = this.leaf.parent;
    if (parent) untrackBinding(parent.xmlElement.ownerDocument, this._element, this);
    this._coreLeaf.remove();

    if (this._element.__foQueryDOMLeaf === this) {
      this._element.removeAttribute("data-foquery-leaf");
      delete this._element.__foQueryDOMLeaf;
    }
  }
}
