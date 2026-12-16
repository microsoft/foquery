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
  private _root: Types.RootNode;
  private _attached = false;
  private _xmlElement: Types.XmlElement;

  public readonly node: Types.ParentNode;
  public readonly history: Types.History = (...args) =>
    queryHistory(this._root, this._xmlElement, ...args);

  public get xmlElement(): Element {
    return this._xmlElement;
  }

  constructor(
    name: string,
    root: Types.RootNode,
    options?: Types.HistoryOptions & {
      focus?: string;
      arbiter?: (candidates: Types.XmlElement[]) => Types.XmlElement;
    },
  ) {
    this._root = root;

    const xmlElement: Types.XmlElement = root.xmlDoc.createElement(name);
    xmlElement.setAttribute("type", "parent");

    this._xmlElement = xmlElement;

    xmlElement.foQueryParentInst = this;
    xmlElement.foQueryParentNode = this.node = {
      xmlElement,
      name,
      history: this.history,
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
    return ownership(this._root).bindRegion(this.node, region);
  }

  public appendParent(child: FoQueryParentNode): void {
    child._attach(this.node);
  }

  public appendLeaf(leaf: FoQueryLeafNode, element: HTMLElement): void {
    leaf._attach(this.node, element);
  }

  public query(xpath: string): Types.XmlElement[] {
    return evaluateXPath(this._root.xmlDoc, this._xmlElement, xpath);
  }

  public requestFocus(xpath: string, options?: Types.RequestFocusOptions): FoQueryRequest {
    return new FoQueryRequest(xpath, this.node, options, { root: this._root });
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
    const newXmlElement: Types.XmlElement = this._root.xmlDoc.createElement(name);
    this.node.name = name;
    newXmlElement.setAttribute("type", "parent");
    if (this.node.lastFocused !== undefined) {
      newXmlElement.setAttribute("lastFocused", this.node.lastFocused.toString());
    }
    newXmlElement.foQueryParentNode = this.node;
    newXmlElement.foQueryParentInst = this;

    while (this._xmlElement.firstChild) {
      newXmlElement.appendChild(this._xmlElement.firstChild);
    }

    if (this._xmlElement.parentNode) {
      this._xmlElement.parentNode.replaceChild(newXmlElement, this._xmlElement);
    }

    delete this._xmlElement.foQueryParentNode;
    delete this._xmlElement.foQueryParentInst;
    this._xmlElement = newXmlElement;
    this.node.xmlElement = newXmlElement;

    this._initElementMetadata?.();
    this._root.notify(this.node);
  }

  /** @internal Called by parent's appendParent() or FoQueryRootNode.appendParent() */
  _attach(parent: Types.ParentNode): void {
    if (this._attached) return;
    if (parent.xmlElement.ownerDocument !== this._root.xmlDoc) {
      throw new Error("Cannot attach a parent to another FoQuery root");
    }

    // appendChild rejects cycles. Commit the logical links only after it succeeds.
    parent.xmlElement.appendChild(this._xmlElement);
    this._attached = true;

    parent.children.add(this.node);
    this.node.parent = parent;
    // Children can receive focus before their parents mount (e.g. React autoFocus).
    propagateFocus(this.node, this.node.lastFocusedElement);
    this._root.notify(this.node);
  }

  public remove(): void {
    if (!this._attached) return;
    this._attached = false;

    this._xmlElement.remove();

    if (this.node.parent) {
      this.node.parent.children.delete(this.node);
    }

    this.node.parent = undefined;

    this._root.notify(this.node, true);
  }
}
