/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import type { Types } from "foquery";
import { FoQueryParentNode, FoQueryLeafNode } from "foquery";

const PARENT_ATTR = "data-foquery-parent";

/** @internal Shared with the optional iframe entry point, not exported by the package. */
export const getCore = Symbol("getCore");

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
  #coreNode: FoQueryParentNode;
  #unbind: () => void;
  #root: Types.RootNode;
  #element: BoundElement;

  public get node(): Types.ParentNode {
    return this.#coreNode.node;
  }

  [getCore]() {
    return { root: this.#root, node: this.#coreNode };
  }

  /** @internal Use appendParent() on a FoQueryDOMParent or FoQueryDOMRoot instead. */
  constructor(element: HTMLElement, coreNode: FoQueryParentNode, root: Types.RootNode) {
    this.#element = element;
    this.#root = root;
    this.#coreNode = coreNode;
    this.history = coreNode.history;
    this.#unbind = coreNode.bindRegion(element);

    detachMovedParent(element);
    element.setAttribute(PARENT_ATTR, coreNode.node.name);

    this.#element.__foQueryParent = this;
    trackBinding(root.xmlDoc, element, this);
  }

  public rename(name: string): void {
    this.#coreNode.rename(name);
    if (this.#element.__foQueryParent?.node === this.node) {
      this.#element.setAttribute(PARENT_ATTR, name);
    }
  }

  public appendParent(
    element: HTMLElement,
    name: string,
    focus?: string,
    options?: Types.HistoryOptions,
  ): FoQueryDOMParent {
    const child = new FoQueryParentNode(name, this.#root, { ...options, focus });
    this.#coreNode.appendParent(child);
    return new FoQueryDOMParent(element, child, this.#root);
  }

  public appendLeaf(
    element: HTMLElement,
    names: readonly string[],
    focus?: () => boolean,
  ): FoQueryDOMLeaf {
    const leaf = new FoQueryLeafNode(names, this.#root, focus);
    this.#coreNode.appendLeaf(leaf, element);
    return new FoQueryDOMLeaf(element, leaf);
  }

  public remove(): void {
    untrackBinding(this.#root.xmlDoc, this.#element, this);
    this.#unbind();
    this.#coreNode.remove();

    if (this.#element.__foQueryParent?.node === this.node) {
      this.#element.removeAttribute(PARENT_ATTR);
      delete this.#element.__foQueryParent;
    }
  }
}

export class FoQueryDOMLeaf {
  #coreLeaf: FoQueryLeafNode;
  #element: BoundElement;

  public get leaf() {
    return this.#coreLeaf.leaf;
  }

  /** @internal Use appendLeaf() on a FoQueryDOMParent or FoQueryDOMRoot instead. */
  constructor(element: HTMLElement, coreLeaf: FoQueryLeafNode) {
    this.#element = element;
    this.#coreLeaf = coreLeaf;

    const previous = this.#element.__foQueryDOMLeaf;
    const doc = previous?.leaf.parent?.xmlElement.ownerDocument;
    const container = doc && rootBindings.get(doc)?.container;
    if (container && !container.contains(element)) previous?.remove();
    element.setAttribute("data-foquery-leaf", coreLeaf.leaf.names.join(","));
    this.#element.__foQueryDOMLeaf = this;
    const parent = this.leaf.parent;
    if (parent) trackBinding(parent.xmlElement.ownerDocument, element, this);
  }

  public rename(names: readonly string[]): void {
    this.#coreLeaf.rename(names);
    if (this.#element.__foQueryDOMLeaf === this) {
      this.#element.setAttribute("data-foquery-leaf", this.leaf.names.join(","));
    }
  }

  public remove(): void {
    const parent = this.leaf.parent;
    if (parent) untrackBinding(parent.xmlElement.ownerDocument, this.#element, this);
    this.#coreLeaf.remove();

    if (this.#element.__foQueryDOMLeaf === this) {
      this.#element.removeAttribute("data-foquery-leaf");
      delete this.#element.__foQueryDOMLeaf;
    }
  }
}
