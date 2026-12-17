/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import type { Types } from "foquery";
import { FoQueryIFrameParentNode, connectFoQueryChildFrame } from "foquery/iframe";
import type { FoQueryIFrameParentOptions, FoQueryChildFrameOptions } from "foquery/iframe";
import type { FoQueryDOMRoot } from "./foquery-dom-root.js";
import {
  type FoQueryDOMParent,
  detachMovedBindings,
  publishBinding,
  getCore,
  trackBinding,
  untrackBinding,
  type FoQueryDOMParentBinding,
} from "./foquery-dom-parent.js";

const PARENT_ATTR = "data-foquery-parent";
const FRAME_ID_ATTR = "data-foquery-iframe-parent";

type IFrameWithBinding = HTMLIFrameElement & { __foQueryParent?: FoQueryDOMParentBinding };

export class FoQueryDOMIFrameParent {
  readonly #coreNode: FoQueryIFrameParentNode;
  readonly #iframe: IFrameWithBinding;
  #unsubscribe: (() => void) | undefined;

  public get node(): Types.ParentNode {
    return this.#coreNode.node;
  }

  public get iframe(): HTMLIFrameElement {
    return this.#iframe;
  }

  constructor(iframe: HTMLIFrameElement, coreNode: FoQueryIFrameParentNode, root?: Types.RootNode) {
    this.#iframe = iframe;
    this.#coreNode = coreNode;
    detachMovedBindings(this.node.xmlElement.ownerDocument, iframe);
    iframe.setAttribute(PARENT_ATTR, coreNode.node.name);
    iframe.setAttribute(FRAME_ID_ATTR, coreNode.frameId);
    // Without an explicit frameId the core node adopts the one announced by the child.
    this.#unsubscribe = root?.subscribe((changed) => {
      if (changed === coreNode.node && iframe.getAttribute(FRAME_ID_ATTR) !== coreNode.frameId) {
        iframe.setAttribute(FRAME_ID_ATTR, coreNode.frameId);
      }
    });
    this.#iframe.__foQueryParent = this;
    trackBinding(this.node.xmlElement.ownerDocument, iframe, this);
  }

  public rename(name: string): void {
    this.#coreNode.rename(name);
    if (this.#iframe.__foQueryParent?.node === this.node)
      this.#iframe.setAttribute(PARENT_ATTR, name);
  }

  public get frameId(): string {
    return this.#coreNode.frameId;
  }

  public remove(): void {
    untrackBinding(this.node.xmlElement.ownerDocument, this.#iframe, this);
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#coreNode.remove();
    if (this.#iframe.__foQueryParent?.node === this.node) {
      this.#iframe.removeAttribute(PARENT_ATTR);
      this.#iframe.removeAttribute(FRAME_ID_ATTR);
      delete this.#iframe.__foQueryParent;
    }
  }
}

export function appendIFrameParent(
  target: FoQueryDOMRoot | FoQueryDOMParent,
  iframe: HTMLIFrameElement,
  name: string,
  options: FoQueryIFrameParentOptions,
): FoQueryDOMIFrameParent {
  const { root, node } = target[getCore]();
  const coreNode = new FoQueryIFrameParentNode(name, root, iframe, options);
  const binding = new FoQueryDOMIFrameParent(iframe, coreNode, root);
  return publishBinding(target, binding, () => node.appendParent(coreNode));
}

export function connectFoQueryDOMChildFrame(
  root: FoQueryDOMRoot,
  options: FoQueryChildFrameOptions,
) {
  return connectFoQueryChildFrame(root[getCore]().node, options);
}
