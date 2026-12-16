/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import * as Types from "./types.js";
import { ownership } from "./dom-ownership.js";
import { recordFocus } from "./focus-history.js";

export class FoQueryLeafNode implements Types.FoQueryLeafNode {
  private _root: Types.RootNode;
  private _parent: Types.ParentNode | undefined;
  private _element: HTMLElement | undefined;
  private _unbind?: () => void;
  private _attached = false;

  public readonly leaf: Types.LeafNode;
  public readonly onFocusIn: (event?: Event) => void;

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

    this.onFocusIn = (event) => recordLeafFocus(this.leaf, this._root, event);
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
    this._unbind = ownership(this._root).bindElement(element, parent);

    for (const name of this.leaf.names) {
      const xmlElement = this._createXmlElement(name);
      this.leaf.xmlElements.set(name, xmlElement);
      parent.xmlElement.appendChild(xmlElement);
    }

    if (hasFocusWithin(element)) recordLeafFocus(this.leaf, this._root, undefined, true);

    this._root.notify(this.leaf);
  }

  public remove(): void {
    if (!this._attached) return;
    this._attached = false;

    this._element?.removeEventListener("focusin", this.onFocusIn, true);
    this._unbind?.();
    this._unbind = undefined;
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

export function recordLeafFocus(
  leaf: Types.LeafNode,
  root: Types.RootNode,
  event?: Event,
  attaching = false,
): void {
  const element = leaf.element.deref();
  if (!element) return;
  const target = focusedElementWithin(element) ?? element;
  const alreadyRecorded = attaching && leaf.parent?.lastFocusedElement?.deref() === target;
  recordFocus(leaf, target);
  if (leaf.parent && !alreadyRecorded) {
    const bindings = ownership(root);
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
  const active = rootNode.activeElement;
  return active && el.contains(active) ? active : undefined;
}
