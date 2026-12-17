/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import * as Types from "./types.js";
import { ownership } from "./dom-ownership.js";
import { recordFocus } from "./focus-history.js";

export class FoQueryLeafNode implements Types.FoQueryLeafNode {
  #root: Types.RootNode;
  #parent: Types.ParentNode | undefined;
  #element?: WeakRef<HTMLElement>;
  #unbind?: () => void;
  #attached = false;

  public readonly leaf: Types.LeafNode;
  public readonly onFocusIn: (event?: Event) => void;

  constructor(inputNames: readonly string[], root: Types.RootNode, focus?: () => boolean) {
    this.#root = root;
    const names = uniqueNames(inputNames);
    validateNames(root.xmlDoc, names);

    const getElement = () => this.#element?.deref();
    this.leaf = {
      xmlElements: new Map(),
      names,
      get element() {
        return getElement();
      },
      parent: undefined,
      lastFocused: undefined,
      focus,
      checkCallbacks: new Set(),
    };

    this.onFocusIn = (event) => recordLeafFocus(this.leaf, this.#root, event);
  }

  public registerCheck(callback: Types.CheckCallback): () => void {
    this.leaf.checkCallbacks.add(callback);
    return () => {
      this.leaf.checkCallbacks.delete(callback);
    };
  }

  public rename(inputNames: readonly string[]): void {
    if (this.#hasNames(inputNames)) return;
    const names = uniqueNames(inputNames);
    if (names.length !== inputNames.length && this.#hasNames(names)) return;
    validateNames(this.#root.xmlDoc, names);

    if (!this.#attached || !this.#parent) {
      this.leaf.names = names;
      return;
    }

    const oldXmlElements = this.leaf.xmlElements;
    const newXmlElements = new Map<string, Types.FoQueryXmlElement>();

    for (const name of names) {
      const existing = oldXmlElements.get(name);
      if (existing) {
        newXmlElements.set(name, existing);
        oldXmlElements.delete(name);
      } else {
        const xmlElement = this.#createXmlElement(name);
        newXmlElements.set(name, xmlElement);
        this.#parent.xmlElement.appendChild(xmlElement);
      }
    }

    oldXmlElements.forEach((xmlElement) => {
      xmlElement.remove();
      delete (xmlElement as Types.FoQueryXmlElement).foQueryLeafNode;
    });

    this.leaf.names = names;
    this.leaf.xmlElements = newXmlElements;

    this.#root.notify(this.leaf);
  }

  #hasNames(names: readonly string[]): boolean {
    const { names: current, xmlElements } = this.leaf;
    return (
      this.#attached &&
      current.length === names.length &&
      xmlElements.size === names.length &&
      names.every((name, index) => name === current[index] && xmlElements.has(name))
    );
  }

  #createXmlElement(name: string): Types.FoQueryXmlElement {
    const xmlElement: Types.FoQueryXmlElement = this.#root.xmlDoc.createElement(name);
    xmlElement.setAttribute("type", "leaf");
    if (this.leaf.lastFocused !== undefined) {
      xmlElement.setAttribute("lastFocused", this.leaf.lastFocused.toString());
    }
    xmlElement.foQueryLeafNode = this.leaf;
    return xmlElement;
  }

  /** @internal Called by FoQueryParentNode/FoQueryRootNode.appendLeaf() */
  _attach(parent: Types.ParentNode, element: HTMLElement): void {
    if (parent.xmlElement.ownerDocument !== this.#root.xmlDoc) {
      throw new Error("Cannot attach a leaf to another FoQuery root");
    }
    if (this.#attached) return;
    this.#attached = true;

    this.#parent = parent;
    this.#element = new WeakRef(element);

    const bindings = ownership(this.#root);
    element.addEventListener("focusin", this.onFocusIn, { capture: true, signal: bindings.signal });

    this.leaf.parent = parent;
    parent.leafs.add(this.leaf);
    this.#unbind = bindings.bindElement(element, parent);

    for (const name of this.leaf.names) {
      const xmlElement = this.#createXmlElement(name);
      this.leaf.xmlElements.set(name, xmlElement);
      parent.xmlElement.appendChild(xmlElement);
    }

    if (hasFocusWithin(element)) recordLeafFocus(this.leaf, this.#root, undefined, true);

    this.#root.notify(this.leaf);
  }

  public remove(): void {
    if (!this.#attached) return;
    this.#attached = false;

    this.leaf.element?.removeEventListener("focusin", this.onFocusIn, true);
    this.#unbind?.();
    this.#unbind = undefined;
    this.#element = undefined;

    if (this.#parent) {
      this.#parent.leafs.delete(this.leaf);
    }

    this.leaf.parent = undefined;
    this.#parent = undefined;

    this.leaf.xmlElements.forEach((xmlElement) => {
      xmlElement.remove();
      delete (xmlElement as Types.FoQueryXmlElement).foQueryLeafNode;
    });
    this.leaf.xmlElements.clear();

    this.#root.notify(this.leaf, true);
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

export function recordLeafFocus(
  leaf: Types.LeafNode,
  root: Types.RootNode,
  event?: Event,
  attaching = false,
): void {
  const element = leaf.element;
  if (!element || element.ownerDocument !== root.window.document) return;
  const target = focusedElementWithin(element) ?? element;
  const bindings = ownership(root);
  bindings.observeShadow(target);
  const alreadyRecorded = attaching && leaf.parent && bindings.hasVisit(leaf.parent, target);
  recordFocus(leaf, target);
  if (leaf.parent && !alreadyRecorded) {
    // React can attach an auto-focused leaf before its containing subtree.
    const owner =
      leaf.parent.xmlElement.getRootNode() === root.xmlDoc ? bindings.find(target) : leaf.parent;
    if (owner) bindings.remember(owner, target, event);
  }
}

export function hasFocusWithin(el: HTMLElement): boolean {
  return !!focusedElementWithin(el);
}

function focusedElementWithin(el: HTMLElement): Element | undefined {
  // A detached element's root node is not a Document/ShadowRoot and has no activeElement.
  const rootNode = el.getRootNode() as Partial<DocumentOrShadowRoot>;
  let active = rootNode.activeElement;
  if (!active || !el.contains(active)) return undefined;
  while (active.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}
