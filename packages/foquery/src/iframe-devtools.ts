/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import * as Types from "./types.js";
import { FoQueryRequest } from "./foquery-request.js";
import { evaluateXPath } from "./xpath-eval.js";
import {
  connectChildFrame,
  createFrameId,
  FOQUERY_FRAME_MESSAGE_SOURCE,
  FOQUERY_FRAME_MESSAGE_VERSION,
  FoQueryIFrameParentNode,
  type FoQueryChildFrameConnection,
  type FoQueryChildFrameOptions,
  type SerializedFoQueryNode,
} from "./iframe.js";

export const FOQUERY_IFRAME_DEVTOOLS_METADATA_KEY = "__FOQUERY_IFRAME_DEVTOOLS_METADATA__";

type DevtoolsFrameMessageType = "devtools-highlight" | "devtools-clear-highlight";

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
  devtoolsFrameKey?: string;
}

interface DevtoolsRemoteMetadata {
  activeElement?: SerializedDevtoolsActiveElement;
  frameKey?: string;
  getContext?: typeof getRemoteContext;
}

interface DevtoolsFrameWindow extends Window {
  __FOQUERY_DEVTOOLS_FRAMES_V2__?: Map<
    string,
    (xpath: string) => Types.FoQueryXmlElement | undefined
  >;
}

interface DevtoolsXmlElement extends Types.FoQueryXmlElement {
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

  // DevTools selects an evaluation context by URL. Verify the actual connection too:
  // siblings can load the same URL and even share the same explicit frameId.
  const win: DevtoolsFrameWindow = rootNode.root.window;
  const frameKey = createFrameId();
  let highlight: { xpath: string; clear: () => void } | undefined;
  const connection = connectChildFrame(rootNode, options, {
    onSerializeElement: (xmlElement, snapshot: DevtoolsSerializedFoQueryNode) => {
      if (snapshot.type !== "leaf" || snapshot.unavailable) return;
      snapshot.devtoolsFrameKey = frameKey;
      snapshot.devtoolsActiveElement = getSerializedActiveElement(xmlElement);
    },
    onDispose: () => {
      const frames = win.__FOQUERY_DEVTOOLS_FRAMES_V2__;
      frames?.delete(frameKey);
      if (frames?.size === 0) delete win.__FOQUERY_DEVTOOLS_FRAMES_V2__;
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
      }
    },
  });

  const frames = (win.__FOQUERY_DEVTOOLS_FRAMES_V2__ ??= new Map());
  frames.set(frameKey, (xpath: string) => rootNode.query(xpath)[0]);
  return connection;
}

function getSerializedActiveElement(
  xmlElement: Types.FoQueryXmlElement,
): SerializedDevtoolsActiveElement | undefined {
  const remoteRef = xmlElement.foQueryRemoteFrameRef;
  const remoteActiveElement = getDevtoolsRemoteMetadata(xmlElement)?.activeElement;
  if (remoteActiveElement && remoteRef) {
    const iframe = remoteRef.iframeElement.deref();
    if (iframe && iframe.ownerDocument.activeElement === iframe) return remoteActiveElement;
  }

  const leafElement = xmlElement.foQueryLeafNode?.element;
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
  xmlElement: Types.FoQueryXmlElement,
  snapshot: DevtoolsSerializedFoQueryNode,
): void {
  const devtoolsXmlElement = xmlElement as DevtoolsXmlElement;
  if (snapshot.type === "parent" || snapshot.devtoolsActiveElement || snapshot.devtoolsFrameKey) {
    devtoolsXmlElement[FOQUERY_IFRAME_DEVTOOLS_METADATA_KEY] = {
      activeElement: snapshot.devtoolsActiveElement,
      frameKey: snapshot.devtoolsFrameKey,
      getContext: snapshot.type === "parent" ? getRemoteContext : undefined,
    };
  }
}

function getRemoteContext(element: Types.FoQueryXmlElement): Types.ParentNode {
  const { iframeParentNode, frameId, nodeId, childXPath } = element.foQueryRemoteFrameRef!;
  const context: Types.ParentNode = {
    ...iframeParentNode,
    // Requests can outlive the imported XML snapshot. Keep the same owning frame and
    // parent for each rematch, leaving the context detached if the parent disappeared.
    get xmlElement() {
      if (element.isConnected) return element;
      return (
        iframeParentNode.query(".//*").find((candidate) => {
          const ref = candidate.foQueryRemoteFrameRef;
          return (
            ref?.iframeParentNode === iframeParentNode &&
            !ref.leaf &&
            ref.frameId === frameId &&
            (nodeId === undefined ? ref.childXPath === childXPath : ref.nodeId === nodeId)
          );
        }) ?? element
      );
    },
    query: (xpath) => evaluateXPath(element.ownerDocument, context.xmlElement, xpath),
    requestFocus: (xpath) => new FoQueryRequest(xpath, context),
  };
  return context;
}

function getDevtoolsRemoteMetadata(
  xmlElement: Types.FoQueryXmlElement,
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

function getLocalDevtoolsTarget(xmlElement: Types.FoQueryXmlElement): HTMLElement | undefined {
  if (xmlElement.foQueryLeafNode) {
    return xmlElement.foQueryLeafNode.element;
  }
  return xmlElement.foQueryRemoteFrameRef?.iframeElement.deref();
}
