/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import * as Types from "./types.js";
import {
  connectChildFrame,
  FOQUERY_FRAME_MESSAGE_SOURCE,
  FOQUERY_FRAME_MESSAGE_VERSION,
  FoQueryIFrameParentNode,
  type FoQueryChildFrameConnection,
  type FoQueryChildFrameOptions,
  type SerializedFoQueryNode,
} from "./iframe.js";

export const FOQUERY_IFRAME_DEVTOOLS_METADATA_KEY = "__FOQUERY_IFRAME_DEVTOOLS_METADATA__";

type DevtoolsFrameMessageType =
  "devtools-highlight" | "devtools-clear-highlight" | "devtools-inspect";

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

export function installFoQueryIFrameDevtools(): void {
  FoQueryIFrameParentNode.onImportElement = storeRemoteNodeDevtoolsMetadata;
}

export function connectFoQueryChildFrameDevtools(
  rootNode: Types.FoQueryRootNode,
  options: FoQueryChildFrameOptions,
): FoQueryChildFrameConnection {
  installFoQueryIFrameDevtools();

  let highlight: { xpath: string; clear: () => void } | undefined;
  return connectChildFrame(rootNode, options, {
    serializeTree: serializeFoQueryDevtoolsTree,
    onDispose: () => {
      highlight?.clear();
      highlight = undefined;
    },
    onUnknownMessage: (message) => {
      if (typeof message.xpath !== "string") return;
      if (message.type === "devtools-highlight") {
        highlight?.clear();
        const clear = highlightDevtoolsTarget(rootNode, message.xpath);
        highlight = clear && { xpath: message.xpath, clear };
      } else if (
        message.type === "devtools-clear-highlight" &&
        highlight?.xpath === message.xpath
      ) {
        highlight.clear();
        highlight = undefined;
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

function storeRemoteNodeDevtoolsMetadata(
  xmlElement: Types.XmlElement,
  snapshot: DevtoolsSerializedFoQueryNode,
): void {
  const devtoolsXmlElement = xmlElement as DevtoolsXmlElement;
  if (snapshot.devtoolsActiveElement) {
    devtoolsXmlElement[FOQUERY_IFRAME_DEVTOOLS_METADATA_KEY] = {
      activeElement: snapshot.devtoolsActiveElement,
    };
  }
}

function getDevtoolsRemoteMetadata(
  xmlElement: Types.XmlElement,
): DevtoolsRemoteMetadata | undefined {
  return (xmlElement as DevtoolsXmlElement)[FOQUERY_IFRAME_DEVTOOLS_METADATA_KEY];
}

function highlightDevtoolsTarget(
  rootNode: Types.FoQueryRootNode,
  xpath: string,
): (() => void) | undefined {
  const target = rootNode.query(xpath)[0];
  if (!target) return;

  const remoteRef = target.foQueryRemoteFrameRef;
  if (remoteRef && postDevtoolsMessageToRemoteFrame(remoteRef, "devtools-highlight")) {
    // Clear the original target even if a newer snapshot no longer contains its path.
    return () => postDevtoolsMessageToRemoteFrame(remoteRef, "devtools-clear-highlight");
  }

  const element = getLocalDevtoolsTarget(target);
  if (!element) return;

  // A zero-duration filled effect overlays the app's styles without rewriting them.
  const effect = element.animate(
    {
      outline: "2px solid #38bdf8",
      outlineOffset: "2px",
      boxShadow: "0 0 0 4px rgba(56, 189, 248, 0.25)",
    },
    { duration: 0, fill: "forwards" },
  );
  element.scrollIntoView({ block: "nearest", behavior: "smooth" });
  return () => effect.cancel();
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
