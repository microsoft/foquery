/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import * as Types from "./types";
import {
  connectChildFrame,
  FOQUERY_FRAME_MESSAGE_SOURCE,
  FOQUERY_FRAME_MESSAGE_VERSION,
  FoQueryIFrameParentNode,
  type FoQueryChildFrameConnection,
  type FoQueryChildFrameOptions,
  type FoQueryFrameMessage,
  type SerializedFoQueryNode,
} from "./iframe";

export const FOQUERY_IFRAME_DEVTOOLS_METADATA_KEY = "__FOQUERY_IFRAME_DEVTOOLS_METADATA__";

type DevtoolsFrameMessageType =
  | "devtools-highlight"
  | "devtools-clear-highlight"
  | "devtools-inspect";

interface DevtoolsFrameMessage {
  source: typeof FOQUERY_FRAME_MESSAGE_SOURCE;
  version: typeof FOQUERY_FRAME_MESSAGE_VERSION;
  type: DevtoolsFrameMessageType;
  frameId: string;
  xpath: string;
}

interface SerializedDevtoolsActiveElement {
  tag: string;
  id?: string;
  className?: string;
  text?: string;
}

interface DevtoolsSerializedFoQueryNode extends SerializedFoQueryNode {
  devtoolsActiveElement?: SerializedDevtoolsActiveElement;
  children?: DevtoolsSerializedFoQueryNode[];
}

interface DevtoolsRemoteMetadata {
  activeElement?: SerializedDevtoolsActiveElement;
}

interface DevtoolsXmlElement extends Types.XmlElement {
  [FOQUERY_IFRAME_DEVTOOLS_METADATA_KEY]?: DevtoolsRemoteMetadata;
}

let prototypePatched = false;

export function installFoQueryIFrameDevtools(): void {
  if (prototypePatched) return;
  prototypePatched = true;

  const originalHandleFrameMessage = FoQueryIFrameParentNode.prototype.handleFrameMessage;
  FoQueryIFrameParentNode.prototype.handleFrameMessage = function handleFrameMessageWithDevtools(
    message: FoQueryFrameMessage,
  ) {
    originalHandleFrameMessage.call(this, message);

    if (message.type === "tree-state") {
      storeRemoteDevtoolsMetadata(
        this.xmlElement as Types.XmlElement,
        message.snapshot as DevtoolsSerializedFoQueryNode,
        this.frameId,
      );
      getRootNode(this.node)?.notify(this.node);
    }
  };
}

export function connectFoQueryChildFrameDevtools(
  rootNode: Types.FoQueryRootNode,
  options: FoQueryChildFrameOptions,
): FoQueryChildFrameConnection {
  installFoQueryIFrameDevtools();

  return connectChildFrame(rootNode, options, {
    serializeTree: serializeFoQueryDevtoolsTree,
    onUnknownMessage: (message) => {
      if (typeof message.xpath !== "string") return;
      if (message.type === "devtools-highlight") {
        highlightDevtoolsTarget(rootNode, message.xpath);
      } else if (message.type === "devtools-clear-highlight") {
        clearDevtoolsTarget(rootNode, message.xpath);
      } else if (message.type === "devtools-inspect") {
        inspectDevtoolsTarget(rootNode, message.xpath);
      }
    },
  });
}

function serializeFoQueryDevtoolsTree(xmlElement: Types.XmlElement): DevtoolsSerializedFoQueryNode {
  const type = xmlElement.getAttribute("type") === "leaf" ? "leaf" : "parent";
  const lastFocusedAttr = xmlElement.getAttribute("lastFocused");
  const lastFocused = lastFocusedAttr === null ? undefined : Number(lastFocusedAttr);
  const activeElement = getSerializedActiveElement(xmlElement);

  return {
    type,
    name: xmlElement.tagName,
    lastFocused: Number.isFinite(lastFocused) ? lastFocused : undefined,
    devtoolsActiveElement: activeElement,
    iframe: xmlElement.getAttribute("foquery-iframe") === "true",
    children: Array.from(xmlElement.children).map((child) =>
      serializeFoQueryDevtoolsTree(child as Types.XmlElement),
    ),
  };
}

function getSerializedActiveElement(
  xmlElement: Types.XmlElement,
): SerializedDevtoolsActiveElement | undefined {
  const remoteRef = xmlElement.foQueryRemoteFrameRef;
  const remoteActiveElement = getDevtoolsRemoteMetadata(xmlElement)?.activeElement;
  if (remoteActiveElement && remoteRef) {
    const iframe = remoteRef.iframeElement.deref();
    if (iframe?.ownerDocument.activeElement === iframe) return remoteActiveElement;
  }

  const leafElement = xmlElement.foQueryLeafNode?.element.deref();
  if (!leafElement || leafElement.ownerDocument.activeElement !== leafElement) return undefined;

  return serializeActiveElement(leafElement);
}

function serializeActiveElement(element: HTMLElement): SerializedDevtoolsActiveElement {
  const className = typeof element.className === "string" ? element.className : undefined;
  const text = (element.textContent ?? "").trim().substring(0, 40) || undefined;
  return {
    tag: element.tagName.toLowerCase(),
    id: element.id || undefined,
    className: className || undefined,
    text,
  };
}

function storeRemoteDevtoolsMetadata(
  frameElement: Types.XmlElement,
  snapshot: DevtoolsSerializedFoQueryNode,
  frameId: string,
): void {
  const remoteChildren = Array.from(frameElement.children).filter(
    (child) => (child as Types.XmlElement).foQueryRemoteFrameRef?.frameId === frameId,
  ) as Types.XmlElement[];

  for (const [index, childSnapshot] of (snapshot.children ?? []).entries()) {
    const remoteChild = remoteChildren[index];
    if (remoteChild) storeRemoteNodeDevtoolsMetadata(remoteChild, childSnapshot);
  }
}

function storeRemoteNodeDevtoolsMetadata(
  xmlElement: Types.XmlElement,
  snapshot: DevtoolsSerializedFoQueryNode,
): void {
  const devtoolsXmlElement = xmlElement as DevtoolsXmlElement;
  if (snapshot.devtoolsActiveElement) {
    devtoolsXmlElement[FOQUERY_IFRAME_DEVTOOLS_METADATA_KEY] = {
      activeElement: snapshot.devtoolsActiveElement,
    };
  } else {
    delete devtoolsXmlElement[FOQUERY_IFRAME_DEVTOOLS_METADATA_KEY];
  }

  const childElements = Array.from(xmlElement.children) as Types.XmlElement[];
  for (const [index, childSnapshot] of (snapshot.children ?? []).entries()) {
    const childElement = childElements[index];
    if (childElement) storeRemoteNodeDevtoolsMetadata(childElement, childSnapshot);
  }
}

function getDevtoolsRemoteMetadata(
  xmlElement: Types.XmlElement,
): DevtoolsRemoteMetadata | undefined {
  return (xmlElement as DevtoolsXmlElement)[FOQUERY_IFRAME_DEVTOOLS_METADATA_KEY];
}

function getRootNode(node: Types.ParentNode): Types.RootNode | undefined {
  let current = node;
  while (current.parent) current = current.parent;
  return "notify" in current ? (current as Types.RootNode) : undefined;
}

function highlightDevtoolsTarget(rootNode: Types.FoQueryRootNode, xpath: string): void {
  const target = rootNode.query(xpath)[0];
  if (!target) return;

  const remoteRef = target.foQueryRemoteFrameRef;
  if (remoteRef && postDevtoolsMessageToRemoteFrame(remoteRef, "devtools-highlight")) return;

  const element = getLocalDevtoolsTarget(target);
  if (!element) return;

  clearDevtoolsHighlight(rootNode.root.window);
  const hadStyle = element.hasAttribute("style");
  const savedStyle = element.getAttribute("style") ?? "";
  element.setAttribute(
    "style",
    `${savedStyle}${savedStyle ? "; " : ""}outline: 2px solid #38bdf8; outline-offset: 2px; box-shadow: 0 0 0 4px rgba(56, 189, 248, 0.25);`,
  );
  element.scrollIntoView({ block: "nearest", behavior: "smooth" });
  (rootNode.root.window as unknown as Record<string, unknown>).__FOQUERY_DEVTOOLS_HIGHLIGHT__ = {
    element,
    hadStyle,
    savedStyle,
  };
}

function clearDevtoolsTarget(rootNode: Types.FoQueryRootNode, xpath: string): void {
  const target = rootNode.query(xpath)[0];
  const remoteRef = target?.foQueryRemoteFrameRef;
  if (remoteRef) {
    postDevtoolsMessageToRemoteFrame(remoteRef, "devtools-clear-highlight");
  }
  clearDevtoolsHighlight(rootNode.root.window);
}

function inspectDevtoolsTarget(rootNode: Types.FoQueryRootNode, xpath: string): void {
  const target = rootNode.query(xpath)[0];
  if (!target) return;

  const remoteRef = target.foQueryRemoteFrameRef;
  if (remoteRef && postDevtoolsMessageToRemoteFrame(remoteRef, "devtools-inspect")) return;

  const element = getLocalDevtoolsTarget(target);
  if (!element) return;

  const inspect = (rootNode.root.window as unknown as { inspect?: (element: Element) => void })
    .inspect;
  inspect?.(element);
}

function postDevtoolsMessageToRemoteFrame(
  remoteRef: Types.RemoteFrameRef,
  type: DevtoolsFrameMessageType,
): boolean {
  const iframe = remoteRef.iframeElement.deref();
  const childWindow = iframe?.contentWindow;
  if (!childWindow) return false;

  childWindow.postMessage(
    {
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type,
      frameId: remoteRef.frameId,
      xpath: remoteRef.childXPath,
    } satisfies DevtoolsFrameMessage,
    remoteRef.targetOrigin,
  );
  return true;
}

function getLocalDevtoolsTarget(xmlElement: Types.XmlElement): HTMLElement | undefined {
  if (xmlElement.foQueryLeafNode) {
    return xmlElement.foQueryLeafNode.element.deref();
  }
  return xmlElement.foQueryRemoteFrameRef?.iframeElement.deref();
}

function clearDevtoolsHighlight(win: Window & typeof globalThis): void {
  const state = (win as unknown as Record<string, unknown>).__FOQUERY_DEVTOOLS_HIGHLIGHT__ as
    | { element?: Element; hadStyle?: boolean; savedStyle?: string }
    | undefined;
  const element = state?.element;
  if (state && element?.removeAttribute) {
    if (state.hadStyle) element.setAttribute("style", state.savedStyle ?? "");
    else element.removeAttribute("style");
  }
  (win as unknown as Record<string, unknown>).__FOQUERY_DEVTOOLS_HIGHLIGHT__ = undefined;
}
