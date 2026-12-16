/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import type { Types } from "foquery";
import { FoQueryRootNode, FoQueryParentNode, FoQueryLeafNode } from "foquery";
import { FoQueryDOMParent, FoQueryDOMLeaf, rootBindings } from "./foquery-dom-parent.js";

const ROOT_ATTR = "data-foquery-root";

export class FoQueryDOMRoot {
  private _rootNode: FoQueryRootNode;
  private _element: HTMLElement;
  private _observer: MutationObserver;
  private _disposed = false;

  public readonly root: Types.RootNode;
  public readonly history: Types.History;

  constructor(element: HTMLElement, rootName?: string, options?: Types.HistoryOptions) {
    const win = element.ownerDocument.defaultView;
    if (!win) {
      throw new Error("FoQueryDOMRoot: element must be attached to a document with a window");
    }
    this._element = element;
    this._rootNode = new FoQueryRootNode(win, rootName, options);
    this.history = this._rootNode.history;
    this.root = this._rootNode.root;
    rootBindings.set(this.root.xmlDoc, { container: element, bindings: new Map() });

    element.setAttribute(ROOT_ATTR, rootName ?? "Root");
    (element as HTMLElement & { __foQueryRoot: FoQueryDOMRoot }).__foQueryRoot = this;

    this._observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        mutation.removedNodes.forEach((node) => {
          if (node.nodeType === Node.ELEMENT_NODE) {
            this._handleRemovedSubtree(node as Element);
          }
        });
      }
    });

    this._observer.observe(element, { childList: true, subtree: true });
  }

  public appendParent(
    element: HTMLElement,
    name: string,
    focus?: string,
    options?: Types.HistoryOptions,
  ): FoQueryDOMParent {
    const child = new FoQueryParentNode(name, this.root, { ...options, focus });
    this._rootNode.appendParent(child);
    return new FoQueryDOMParent(element, child, this.root);
  }

  public appendLeaf(
    element: HTMLElement,
    names: readonly string[],
    focus?: () => boolean,
  ): FoQueryDOMLeaf {
    const leaf = new FoQueryLeafNode(names, this.root, focus);
    this._rootNode.appendLeaf(leaf, element);
    return new FoQueryDOMLeaf(element, leaf);
  }

  private _handleRemovedSubtree(element: Element): void {
    // Moved within the root (removed and re-inserted before the observer ran).
    if (this._element.contains(element)) return;

    const bindings = rootBindings.get(this.root.xmlDoc)?.bindings;
    if (!bindings?.size) return;
    // Collect before notifying subscribers. An element's attributes only reflect its last binding.
    const removed = bindings.get(element)?.slice() ?? [];
    if (element.firstElementChild) {
      const walker = element.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_ELEMENT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const entries = bindings.get(node as Element);
        if (entries) removed.push(...entries);
      }
    }
    for (let i = removed.length - 1; i >= 0; i--) removed[i].remove();
  }

  public getParentForElement(target: EventTarget | null): Types.ParentNode | undefined {
    return this._rootNode.getParentForElement(target);
  }

  public query(xpath: string): Types.XmlElement[] {
    return this._rootNode.query(xpath);
  }

  public requestFocus(
    xpath: string,
    options?: Types.RequestFocusOptions,
  ): import("foquery").FoQueryRequest {
    return this._rootNode.requestFocus(xpath, options);
  }

  public dispose(): void {
    if (this._disposed) return;
    this._disposed = true;

    this._observer.disconnect();
    this._rootNode.dispose();
    const registry = rootBindings.get(this.root.xmlDoc);
    rootBindings.delete(this.root.xmlDoc);
    registry?.bindings.forEach((entries) => entries.forEach((binding) => binding.remove()));
    const element = this._element as HTMLElement & { __foQueryRoot?: FoQueryDOMRoot };
    if (element.__foQueryRoot === this) {
      element.removeAttribute(ROOT_ATTR);
      delete element.__foQueryRoot;
    }
  }
}
