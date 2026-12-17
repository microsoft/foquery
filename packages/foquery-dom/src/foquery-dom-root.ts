/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import type { Types } from "foquery";
import { FoQueryRootNode } from "foquery";
import {
  type FoQueryDOMParent,
  type FoQueryDOMLeaf,
  type Binding,
  appendLeaf,
  appendParent,
  elementBindings,
  getCore,
  rootBindings,
} from "./foquery-dom-parent.js";

const ROOT_ATTR = "data-foquery-root";

export class FoQueryDOMRoot {
  #rootNode: FoQueryRootNode;
  #element: HTMLElement;
  #observer: MutationObserver;
  #disposed = false;

  public readonly root: Types.RootNode;
  public readonly history: Types.History;

  constructor(element: HTMLElement, rootName?: string, options?: Types.HistoryOptions) {
    const win = element.ownerDocument.defaultView;
    if (!win) {
      throw new Error("FoQueryDOMRoot: element must be attached to a document with a window");
    }
    this.#element = element;
    this.#rootNode = new FoQueryRootNode(win, rootName, options);
    this.history = this.#rootNode.history;
    this.root = this.#rootNode.root;
    rootBindings.set(this.root.xmlDoc, { container: element, bindings: new Map() });

    element.setAttribute(ROOT_ATTR, rootName ?? "Root");
    (element as HTMLElement & { __foQueryRoot: FoQueryDOMRoot }).__foQueryRoot = this;

    this.#observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        mutation.removedNodes.forEach((node) => {
          if (node.nodeType === Node.ELEMENT_NODE) {
            this.#handleRemovedSubtree(node as Element);
          }
        });
      }
    });

    this.#observer.observe(element, { childList: true, subtree: true });
  }

  [getCore]() {
    return { root: this.root, node: this.#rootNode };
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

  #handleRemovedSubtree(element: Element): void {
    // Moved within the root (removed and re-inserted before the observer ran).
    if (this.#element.contains(element)) return;

    const bindings = rootBindings.get(this.root.xmlDoc)?.bindings;
    if (!bindings?.size) return;
    // Collect before notifying subscribers. An element's attributes only reflect its last binding.
    const removed: { element: Element; binding: Binding }[] = [];
    const collect = (element: Element) => {
      const entries = elementBindings.get(element)?.get(this.root.xmlDoc);
      entries?.forEach((binding) => removed.push({ element, binding }));
    };
    collect(element);
    if (element.firstElementChild) {
      const walker = element.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_ELEMENT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        collect(node as Element);
      }
    }
    for (let i = removed.length - 1; i >= 0; i--) {
      // A removal subscriber may have reinserted the next element.
      const { element, binding } = removed[i];
      if (!this.#element.contains(element)) binding.remove();
    }
  }

  public getParentForElement(target: EventTarget | null): Types.ParentNode | undefined {
    return this.#rootNode.getParentForElement(target);
  }

  public query(xpath: string): Types.FoQueryXmlElement[] {
    return this.#rootNode.query(xpath);
  }

  public requestFocus(
    xpath: string,
    options?: Types.RequestFocusOptions,
  ): import("foquery").FoQueryRequest {
    return this.#rootNode.requestFocus(xpath, options);
  }

  public dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;

    this.#observer.disconnect();
    this.#rootNode.dispose();
    const registry = rootBindings.get(this.root.xmlDoc);
    rootBindings.delete(this.root.xmlDoc);
    registry?.bindings.forEach((binding) => binding.remove());
    const element = this.#element as HTMLElement & { __foQueryRoot?: FoQueryDOMRoot };
    if (element.__foQueryRoot === this) {
      element.removeAttribute(ROOT_ATTR);
      delete element.__foQueryRoot;
    }
  }
}
