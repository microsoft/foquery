/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import * as Types from "./types.js";
import { FoQueryParentNode } from "./foquery-parent-node.js";
import { FoQueryLeafNode } from "./foquery-leaf-node.js";
import { ownership } from "./dom-ownership.js";
import { FoQueryRequest, cancelRootRequests } from "./foquery-request.js";
import { evaluateXPath, queryHistory } from "./xpath-eval.js";
import { reportError } from "./report-error.js";

export class FoQueryRootNode implements Types.FoQueryRootNode {
  #subscriptions: Set<
    (parentOrLeaf: Types.ParentNode | Types.LeafNode, removed?: boolean) => void
  > = new Set();

  public readonly root: Types.RootNode;
  public readonly history: Types.History = (...args) =>
    queryHistory(this.root, this.root.xmlElement, ...args);

  constructor(
    win: Window & typeof globalThis,
    rootName: string = "Root",
    options?: Types.HistoryOptions & {
      arbiter?: (candidates: Types.FoQueryXmlElement[]) => Types.FoQueryXmlElement;
      /** Only used by the development export. */
      devtools?: boolean | string;
    },
  ) {
    const arbiter = options?.arbiter;
    const xmlDoc = win.document.implementation.createDocument(null, rootName);

    this.root = {
      window: win,
      xmlDoc,
      xmlElement: xmlDoc.documentElement,
      name: rootName,
      history: this.history,
      query: (xpath) => this.query(xpath),
      historyLimit: options?.historyLimit,
      allowHistoryDuplicates: options?.allowHistoryDuplicates,
      parent: undefined,
      children: new Set(),
      leafs: new Set(),
      arbiter,
      checkCallbacks: new Set(),
      lastFocused: undefined,

      subscribe: (
        callback: (parentOrLeaf: Types.ParentNode | Types.LeafNode, removed?: boolean) => void,
      ) => {
        this.#subscriptions.add(callback);

        return () => {
          this.#subscriptions.delete(callback);
        };
      },

      notify: (parentOrLeaf: Types.ParentNode | Types.LeafNode, removed?: boolean) => {
        // A throwing subscriber (e.g. a request running a user arbiter or focus callback) must
        // not starve the others or break the tree mutation that triggered the notification.
        if (!this.#subscriptions.size) return;
        // Iterating a live Set would revisit a subscriber that re-subscribes itself.
        for (const callback of [...this.#subscriptions]) {
          if (!this.#subscriptions.has(callback)) continue;
          try {
            callback(parentOrLeaf, removed);
          } catch (error) {
            reportError(win, error);
          }
        }
      },

      requestFocus: (xpath: string, requestOptions?: Types.RequestFocusOptions) =>
        this.requestFocus(xpath, requestOptions),
    };
  }

  public dispose(): void {
    ownership(this.root).dispose();
    cancelRootRequests(this.root);
  }

  public getParentForElement(target: EventTarget | null): Types.ParentNode | undefined {
    return ownership(this.root).find(target);
  }

  public appendParent(child: FoQueryParentNode): void {
    child._attach(this.root);
  }

  public appendLeaf(leaf: FoQueryLeafNode, element: HTMLElement): void {
    leaf._attach(this.root, element);
  }

  public query(xpath: string): Types.FoQueryXmlElement[] {
    // Same context as requestFocus(), so relative XPaths match the same nodes in both.
    return evaluateXPath(this.root.xmlDoc, this.root.xmlElement, xpath);
  }

  public requestFocus(xpath: string, options?: Types.RequestFocusOptions): FoQueryRequest {
    return new FoQueryRequest(xpath, this.root, options);
  }

  public registerCheck(callback: Types.CheckCallback): () => void {
    this.root.checkCallbacks.add(callback);
    return () => {
      this.root.checkCallbacks.delete(callback);
    };
  }
}
