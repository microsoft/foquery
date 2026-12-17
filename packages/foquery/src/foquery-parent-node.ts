/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import * as Types from "./types.js";
import { FoQueryLeafNode } from "./foquery-leaf-node.js";
import { propagateFocus } from "./focus-history.js";
import { FoQueryRequest } from "./foquery-request.js";
import { evaluateXPath, queryHistory } from "./xpath-eval.js";
import { ownership } from "./dom-ownership.js";

export class FoQueryParentNode implements Types.FoQueryParentNode {
  #root: Types.RootNode;
  #attached = false;
  #xmlElement: Types.FoQueryXmlElement;

  public readonly node: Types.ParentNode;
  public readonly history: Types.History = (...args) =>
    queryHistory(this.#root, this.#xmlElement, ...args);

  public get xmlElement(): Element {
    return this.#xmlElement;
  }

  constructor(
    name: string,
    root: Types.RootNode,
    options?: Types.HistoryOptions & {
      focus?: string;
      arbiter?: (candidates: Types.FoQueryXmlElement[]) => Types.FoQueryXmlElement;
    },
  ) {
    this.#root = root;

    const xmlElement: Types.FoQueryXmlElement = root.xmlDoc.createElement(name);
    xmlElement.setAttribute("type", "parent");

    this.#xmlElement = xmlElement;

    xmlElement.foQueryParentNode = this.node = {
      xmlElement,
      name,
      history: this.history,
      query: (xpath) => this.query(xpath),
      requestFocus: (xpath, options) => this.requestFocus(xpath, options),
      historyLimit: options?.historyLimit,
      allowHistoryDuplicates: options?.allowHistoryDuplicates,
      parent: undefined,
      children: new Set(),
      leafs: new Set(),
      focus: options?.focus,
      arbiter: options?.arbiter,
      checkCallbacks: new Set(),
      lastFocused: undefined,
    };
  }

  public bindRegion(region: Element | ((target: Node) => boolean)): () => void {
    return ownership(this.#root).bindRegion(this.node, region);
  }

  public appendParent(child: FoQueryParentNode): void {
    child._attach(this.node);
  }

  public appendLeaf(leaf: FoQueryLeafNode, element: HTMLElement): void {
    leaf._attach(this.node, element);
  }

  public query(xpath: string): Types.FoQueryXmlElement[] {
    return evaluateXPath(this.#root.xmlDoc, this.#xmlElement, xpath);
  }

  public requestFocus(xpath: string, options?: Types.RequestFocusOptions): FoQueryRequest {
    return new FoQueryRequest(xpath, this.node, options, { root: this.#root });
  }

  public registerCheck(callback: Types.CheckCallback): () => void {
    this.node.checkCallbacks.add(callback);
    return () => {
      this.node.checkCallbacks.delete(callback);
    };
  }

  /** @internal Initialize subclass metadata before publishing a replacement element. */
  protected _initElementMetadata?(): void;

  public rename(name: string): void {
    if (this.node.name === name) return;

    // Throws on an invalid XML name before anything is changed.
    const newXmlElement: Types.FoQueryXmlElement = this.#root.xmlDoc.createElement(name);
    this.node.name = name;
    newXmlElement.setAttribute("type", "parent");
    if (this.node.lastFocused !== undefined) {
      newXmlElement.setAttribute("lastFocused", this.node.lastFocused.toString());
    }
    newXmlElement.foQueryParentNode = this.node;

    while (this.#xmlElement.firstChild) {
      newXmlElement.appendChild(this.#xmlElement.firstChild);
    }

    if (this.#xmlElement.parentNode) {
      this.#xmlElement.parentNode.replaceChild(newXmlElement, this.#xmlElement);
    }

    delete this.#xmlElement.foQueryParentNode;
    this.#xmlElement = newXmlElement;
    this.node.xmlElement = newXmlElement;

    this._initElementMetadata?.();
    this.#root.notify(this.node);
  }

  /** @internal Called by parent's appendParent() or FoQueryRootNode.appendParent() */
  _attach(parent: Types.ParentNode): void {
    if (parent.xmlElement.ownerDocument !== this.#root.xmlDoc) {
      throw new Error("Cannot attach a parent to another FoQuery root");
    }
    if (this.#attached) return;

    // appendChild rejects cycles. Commit the logical links only after it succeeds.
    parent.xmlElement.appendChild(this.#xmlElement);
    this.#attached = true;

    parent.children.add(this.node);
    this.node.parent = parent;
    // Children can receive focus before their parents mount (e.g. React autoFocus).
    propagateFocus(this.node, this.node.lastFocusedElement);
    this.#root.notify(this.node);
  }

  public remove(): void {
    if (!this.#attached) return;
    this.#attached = false;

    this.#xmlElement.remove();

    if (this.node.parent) {
      this.node.parent.children.delete(this.node);
    }

    this.node.parent = undefined;

    this.#root.notify(this.node, true);
  }
}
