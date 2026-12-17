/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import type { Types } from "foquery";
import { FoQueryParentNode, FoQueryLeafNode } from "foquery";
import type { FoQueryDOMRoot } from "./foquery-dom-root.js";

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

export type Binding = FoQueryDOMParentBinding | FoQueryDOMLeaf;
type BoundNode = Types.ParentNode | Types.LeafNode;
type Target = FoQueryDOMRoot | FoQueryDOMParent;

// Each root has its own XML document, even for nested containers in the same HTML document.
export const rootBindings = new WeakMap<
  Document,
  { container: HTMLElement; bindings: Map<BoundNode, Binding> }
>();
export const elementBindings = new WeakMap<Element, Map<Document, Set<Binding>>>();

function boundNode(binding: Binding): BoundNode {
  return "node" in binding ? binding.node : binding.leaf;
}

// A moved element may have multiple bindings, even across nested roots.
export function detachMovedBindings(doc: Document, element: HTMLElement): void {
  const roots = elementBindings.get(element);
  if (!roots) return;
  for (const [previous, entries] of roots) {
    if (previous !== doc && !rootBindings.get(previous)?.container.contains(element)) {
      for (const entry of [...entries]) entry.remove();
    }
  }
}

export function trackBinding(doc: Document, element: HTMLElement, binding: Binding): void {
  const bindings = rootBindings.get(doc)?.bindings;
  if (!bindings) return;
  bindings.set(boundNode(binding), binding);

  const roots = elementBindings.get(element) ?? new Map<Document, Set<Binding>>();
  elementBindings.set(element, roots);
  const entries = roots.get(doc) ?? new Set<Binding>();
  entries.add(binding);
  roots.set(doc, entries);
}

export function untrackBinding(doc: Document, element: HTMLElement, binding: Binding): void {
  rootBindings.get(doc)?.bindings.delete(boundNode(binding));
  const roots = elementBindings.get(element);
  const entries = roots?.get(doc);
  entries?.delete(binding);
  if (!entries?.size) roots?.delete(doc);
  if (!roots?.size) elementBindings.delete(element);
}

// Core attachment synchronously notifies requests. Publish only initialized, tracked
// wrappers, and account for removal or disposal during cross-root cleanup.
export function publishBinding<T extends Binding>(
  target: Target,
  binding: T,
  attach: () => void,
): T {
  const { root } = target[getCore]();
  const bindings = rootBindings.get(root.xmlDoc)?.bindings;
  if (bindings?.has(boundNode(binding)) && (!("node" in target) || bindings.has(target.node))) {
    attach();
  } else {
    binding.remove();
  }
  return binding;
}

export function appendParent(
  target: Target,
  element: HTMLElement,
  name: string,
  focus?: string,
  options?: Types.HistoryOptions,
): FoQueryDOMParent {
  const { root, node } = target[getCore]();
  const child = new FoQueryParentNode(name, root, { ...options, focus });
  const binding = new FoQueryDOMParent(element, child, root);
  return publishBinding(target, binding, () => node.appendParent(child));
}

export function appendLeaf(
  target: Target,
  element: HTMLElement,
  names: readonly string[],
  focus?: () => boolean,
): FoQueryDOMLeaf {
  const { root, node } = target[getCore]();
  const leaf = new FoQueryLeafNode(names, root, focus);
  const binding = new FoQueryDOMLeaf(element, leaf, root.xmlDoc);
  return publishBinding(target, binding, () => node.appendLeaf(leaf, element));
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
    detachMovedBindings(root.xmlDoc, element);
    this.#unbind = coreNode.bindRegion(element);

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
    return appendParent(this, element, name, focus, options);
  }

  public appendLeaf(
    element: HTMLElement,
    names: readonly string[],
    focus?: () => boolean,
  ): FoQueryDOMLeaf {
    return appendLeaf(this, element, names, focus);
  }

  public remove(): void {
    untrackBinding(this.#root.xmlDoc, this.#element, this);
    this.#unbind();
    this.#coreNode.remove();

    const bindings = rootBindings.get(this.#root.xmlDoc)?.bindings;
    for (const child of this.node.children) bindings?.get(child)?.remove();
    for (const leaf of this.node.leafs) bindings?.get(leaf)?.remove();

    if (this.#element.__foQueryParent?.node === this.node) {
      this.#element.removeAttribute(PARENT_ATTR);
      delete this.#element.__foQueryParent;
    }
  }
}

export class FoQueryDOMLeaf {
  #coreLeaf: FoQueryLeafNode;
  #element: BoundElement;
  #doc?: Document;

  public get leaf() {
    return this.#coreLeaf.leaf;
  }

  /** @internal Use appendLeaf() on a FoQueryDOMParent or FoQueryDOMRoot instead. */
  constructor(
    element: HTMLElement,
    coreLeaf: FoQueryLeafNode,
    doc = coreLeaf.leaf.parent?.xmlElement.ownerDocument,
  ) {
    this.#element = element;
    this.#coreLeaf = coreLeaf;
    this.#doc = doc;

    if (doc) detachMovedBindings(doc, element);
    element.setAttribute("data-foquery-leaf", coreLeaf.leaf.names.join(","));
    this.#element.__foQueryDOMLeaf = this;
    if (doc) trackBinding(doc, element, this);
  }

  public rename(names: readonly string[]): void {
    this.#coreLeaf.rename(names);
    if (this.#element.__foQueryDOMLeaf === this) {
      this.#element.setAttribute("data-foquery-leaf", this.leaf.names.join(","));
    }
  }

  public remove(): void {
    if (this.#doc) untrackBinding(this.#doc, this.#element, this);
    this.#coreLeaf.remove();

    if (this.#element.__foQueryDOMLeaf === this) {
      this.#element.removeAttribute("data-foquery-leaf");
      delete this.#element.__foQueryDOMLeaf;
    }
  }
}
