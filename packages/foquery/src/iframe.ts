/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import * as Types from "./types.js";
import { FoQueryParentNode } from "./foquery-parent-node.js";
import { FoQueryRequest, trackRootRequest } from "./foquery-request.js";
import { RequestStatus } from "./consts.js";
import { mapXPathBranches } from "./xpath-utils.js";

export const FOQUERY_FRAME_MESSAGE_SOURCE = "foquery";
export const FOQUERY_FRAME_MESSAGE_VERSION = 1;

type SerializedNodeType = "parent" | "leaf";

export interface SerializedFoQueryNode {
  type: SerializedNodeType;
  name: string;
  lastFocused?: number;
  iframe?: boolean;
  children?: SerializedFoQueryNode[];
}

export interface SerializedRequestFocusOptions {
  timeout?: number;
  focusOptions?: FocusOptions;
}

export type FoQueryFrameMessage =
  | {
      source: typeof FOQUERY_FRAME_MESSAGE_SOURCE;
      version: typeof FOQUERY_FRAME_MESSAGE_VERSION;
      type: "child-ready";
      frameId: string;
    }
  | {
      source: typeof FOQUERY_FRAME_MESSAGE_SOURCE;
      version: typeof FOQUERY_FRAME_MESSAGE_VERSION;
      type: "tree-state";
      frameId: string;
      snapshot: SerializedFoQueryNode;
    }
  | {
      source: typeof FOQUERY_FRAME_MESSAGE_SOURCE;
      version: typeof FOQUERY_FRAME_MESSAGE_VERSION;
      type: "request-focus";
      frameId: string;
      requestId: string;
      xpath: string;
      options?: SerializedRequestFocusOptions;
    }
  | {
      source: typeof FOQUERY_FRAME_MESSAGE_SOURCE;
      version: typeof FOQUERY_FRAME_MESSAGE_VERSION;
      type: "delegate-focus";
      frameId: string;
      requestId: string;
      xpath: string;
      options?: SerializedRequestFocusOptions;
    }
  | {
      source: typeof FOQUERY_FRAME_MESSAGE_SOURCE;
      version: typeof FOQUERY_FRAME_MESSAGE_VERSION;
      type: "focus-result";
      frameId: string;
      requestId: string;
      status: Types.RequestStatus;
      /** Set when `status` is Canceled. */
      cancelReason?: Types.CancelReason;
    }
  | {
      source: typeof FOQUERY_FRAME_MESSAGE_SOURCE;
      version: typeof FOQUERY_FRAME_MESSAGE_VERSION;
      type: "cancel-focus";
      frameId: string;
      requestId: string;
    }
  | {
      source: typeof FOQUERY_FRAME_MESSAGE_SOURCE;
      version: typeof FOQUERY_FRAME_MESSAGE_VERSION;
      type: "request-tree-state";
      frameId: string;
    };

export interface FoQueryIFrameParentOptions {
  /**
   * Must match the child's frameId. When omitted, the node adopts the frameId announced
   * by the child document loaded in `iframe` (messages whose `source` is its contentWindow).
   */
  frameId?: string;
  /**
   * Origin of the document loaded in the iframe (e.g. `"https://child.example"`). Messages
   * from other origins are ignored and messages are only posted to it. `"*"` accepts any
   * origin; only use it when every document the iframe may load is trusted.
   */
  targetOrigin: string;
  verifySource?: boolean;
  arbiter?: (candidates: Types.XmlElement[]) => Types.XmlElement;
  focus?: string;
}

export interface FoQueryChildFrameOptions {
  frameId?: string;
  /**
   * Origin of the parent document (e.g. `"https://app.example"`). Messages from other
   * origins are ignored and messages are only posted to it. `"*"` accepts any origin; only
   * use it when every document that may embed this frame is trusted.
   */
  parentOrigin: string;
  /**
   * Only accept messages whose `source` is the parent window. Defaults to `true`.
   * Disable when the parent frame's code drives this frame from its own JS realm
   * (e.g. rendering into a same-origin iframe), where `event.source` is the caller's window.
   */
  verifySource?: boolean;
}

export interface FoQueryChildFrameConnection {
  readonly frameId: string;
  readonly rootNode: Types.FoQueryRootNode;
  requestFocus(xpath: string, options?: Types.RequestFocusOptions): Types.Request;
  dispose(): void;
}

const REMOTE_FRAME_ID_ATTR = "foquery-remote-frame-id";
let frameIdCounter = 0;
let requestIdCounter = 0;
const activeChildFrameConnections = new WeakMap<
  Types.FoQueryRootNode,
  FoQueryChildFrameConnection
>();

export class FoQueryIFrameParentNode extends FoQueryParentNode {
  /** @internal Optional development build hook, applied before publishing a new snapshot. */
  public static onImportElement?: (element: Types.XmlElement, node: SerializedFoQueryNode) => void;

  private readonly _frameRoot: Types.RootNode;
  private readonly _targetOrigin: string;
  private readonly _verifySource: boolean;
  private readonly _pendingRequests = new Map<string, FoQueryFrameRequest>();
  private readonly _childRequests = new Map<string, Types.Request>();
  private readonly _onMessage: (event: MessageEvent) => void;
  private readonly _explicitFrameId: boolean;
  private _frameId: string;
  private _childRootName: string | undefined;
  private _connected = false;
  private _disposed = false;
  private _unbindRegion?: () => void;

  public readonly iframe: HTMLIFrameElement;

  public get frameId(): string {
    return this._frameId;
  }

  constructor(
    name: string,
    root: Types.RootNode,
    iframe: HTMLIFrameElement,
    options: FoQueryIFrameParentOptions,
  ) {
    const targetOrigin = requireOrigin(options?.targetOrigin, "targetOrigin");
    super(name, root, options);
    this._frameRoot = root;
    this.iframe = iframe;
    this._explicitFrameId = options.frameId !== undefined;
    this._frameId = options.frameId ?? createFrameId();
    this._targetOrigin = targetOrigin;
    this._verifySource = options.verifySource ?? true;

    this._initElementMetadata();

    this._onMessage = (event) => {
      this._handleMessage(event);
    };
    this._connect();
  }

  protected override _initElementMetadata(): void {
    this.xmlElement.setAttribute("foquery-iframe", "true");
    (this.xmlElement as Types.XmlElement).foQueryIFrameParentNode = this.node;
  }

  /** @internal */
  public override _attach(parent: Types.ParentNode): void {
    this._connect();
    super._attach(parent);
    if (this._connected) this._unbindRegion ??= this.bindRegion(this.iframe);
  }

  /** Detaches the node; it reconnects to the iframe when appended again. */
  public override remove(): void {
    this._disconnect();
    super.remove();
  }

  /** Permanently stops listening to the iframe. */
  public dispose(): void {
    this._disposed = true;
    this._disconnect();
  }

  private _connect(): void {
    if (this._connected || this._disposed) return;
    this._connected = true;

    this._frameRoot.window.addEventListener("message", this._onMessage);
    this.node.iframeDelegateFocus = (xpath, requestOptions) =>
      this._delegateFocus(xpath, requestOptions);

    // The child only (re)sends its tree on changes and right after connecting, which
    // may have happened before this node existed.
    this._requestTreeState();
  }

  private _disconnect(): void {
    if (!this._connected) return;
    this._connected = false;
    this._unbindRegion?.();
    this._unbindRegion = undefined;

    this._frameRoot.window.removeEventListener("message", this._onMessage);
    // Keep the entries until their promise handlers answer the still-live child.
    this._childRequests.forEach((request) => request.cancel());
    this._pendingRequests.forEach((request) => request.cancel());
    this._pendingRequests.clear();
    this.node.iframeDelegateFocus = undefined;

    // Without a delegate, stale remote elements would match but could never be focused.
    if (this._removeRemoteSnapshot()) {
      this._frameRoot.notify(this.node);
    }
  }

  private _requestTreeState(): void {
    const childWindow = this.iframe.contentWindow;
    if (!childWindow || !mayPostTo(childWindow, this._targetOrigin)) return;

    this._postToChild({
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "request-tree-state",
      frameId: this.frameId,
    });
  }

  private _handleMessage(event: MessageEvent): void {
    const message = parseFoQueryFrameMessage(event.data);
    if (!message) return;
    if (!this._acceptsOrigin(event.origin)) return;
    const fromIframe =
      this.iframe.contentWindow !== null && event.source === this.iframe.contentWindow;
    if (this._verifySource && !fromIframe) return;

    if (message.frameId !== this.frameId) {
      // Only the window loaded in this iframe may announce which frameId it uses.
      const announcesFrame = message.type === "child-ready" || message.type === "tree-state";
      if (this._explicitFrameId || !fromIframe || !announcesFrame) return;
      if (message.type === "tree-state") {
        this._importSnapshot(message.snapshot, message.frameId);
      } else {
        this._resetDocument(message.frameId);
        this._frameRoot.notify(this.node);
      }
      return;
    }

    if (
      message.type === "child-ready" ||
      message.type === "tree-state" ||
      message.type === "focus-result" ||
      message.type === "request-focus" ||
      message.type === "cancel-focus"
    ) {
      this.handleFrameMessage(message);
    }
  }

  public handleFrameMessage(message: FoQueryFrameMessage): void {
    if (message.frameId !== this.frameId) return;

    if (message.type === "child-ready") {
      if (this._resetDocument(message.frameId)) this._frameRoot.notify(this.node);
    } else if (message.type === "tree-state") {
      this._importSnapshot(message.snapshot, message.frameId);
    } else if (message.type === "focus-result") {
      this._pendingRequests
        .get(message.requestId)
        ?.complete(message.status, parseCancelReason(message.cancelReason));
      this._pendingRequests.delete(message.requestId);
    } else if (message.type === "request-focus") {
      this._handleChildRequestFocus(message);
    } else if (message.type === "cancel-focus") {
      const request = this._childRequests.get(message.requestId);
      this._childRequests.delete(message.requestId);
      request?.cancel();
    }
  }

  private _resetDocument(frameId: string): boolean {
    // Even a document that reuses the id cannot answer its predecessor's requests.
    this._childRequests.forEach((request) => request.cancel());
    this._childRequests.clear();
    this._pendingRequests.forEach((request) => request.complete(RequestStatus.Canceled));
    this._pendingRequests.clear();
    const removed = this._removeRemoteSnapshot();
    this._frameId = frameId;
    return removed;
  }

  private _acceptsOrigin(origin: string): boolean {
    return this._targetOrigin === "*" || origin === this._targetOrigin;
  }

  private _importSnapshot(snapshot: SerializedFoQueryNode, frameId: string): void {
    let remoteChildren: Types.XmlElement[];
    try {
      if (snapshot?.type !== "parent" || typeof snapshot.name !== "string") return;
      // The root itself isn't imported, but its name is used to rebase child requests.
      if (snapshot.name !== this._childRootName)
        this._frameRoot.xmlDoc.createElement(snapshot.name);
      // The child evaluates delegated paths from its own root element, whatever its name.
      remoteChildren = this._createRemoteChildren(snapshot, "/*", frameId);
    } catch {
      // Malformed snapshot (e.g. invalid XML names) — keep the previous one.
      return;
    }

    if (frameId !== this.frameId) this._resetDocument(frameId);
    else this._removeRemoteSnapshot();
    this._childRootName = snapshot.name;

    for (const child of remoteChildren) {
      this.xmlElement.appendChild(child);
    }

    this._frameRoot.notify(this.node);
  }

  private _removeRemoteSnapshot(): boolean {
    this._childRootName = undefined;
    let removed = false;
    for (const child of Array.from(this.xmlElement.children)) {
      if (child.getAttribute(REMOTE_FRAME_ID_ATTR) === this.frameId) {
        child.remove();
        removed = true;
      }
    }
    return removed;
  }

  private _createRemoteChildren(
    node: SerializedFoQueryNode,
    parentXPath: string,
    frameId: string,
  ): Types.XmlElement[] {
    const children = getSerializedChildren(node);
    const steps = getXPathSteps(
      children.map((child) => {
        if (!child || typeof child !== "object" || typeof child.name !== "string") {
          throw new TypeError("Invalid FoQuery snapshot node");
        }
        return child.name;
      }),
    );
    return children.map((child, index) =>
      this._createRemoteElement(child, `${parentXPath}/${steps[index]}`, frameId),
    );
  }

  private _createRemoteElement(
    node: SerializedFoQueryNode,
    childXPath: string,
    frameId: string,
  ): Types.XmlElement {
    const xmlElement = this._frameRoot.xmlDoc.createElement(node.name) as Types.XmlElement;

    xmlElement.setAttribute("type", node.type === "leaf" ? "leaf" : "parent");
    xmlElement.setAttribute(REMOTE_FRAME_ID_ATTR, frameId);
    if (node.iframe) {
      xmlElement.setAttribute("foquery-iframe", "true");
    }
    const lastFocused = Number.isFinite(node.lastFocused) ? node.lastFocused : undefined;
    if (lastFocused !== undefined) {
      xmlElement.setAttribute("lastFocused", lastFocused.toString());
    }

    xmlElement.foQueryRemoteFrameRef = {
      iframeParentNode: this.node,
      iframeElement: new WeakRef(this.iframe),
      frameId,
      targetOrigin: this._targetOrigin,
      childXPath,
      leaf: node.type === "leaf",
      lastFocused,
    };

    FoQueryIFrameParentNode.onImportElement?.(xmlElement, node);
    for (const child of this._createRemoteChildren(node, childXPath, frameId)) {
      xmlElement.appendChild(child);
    }

    return xmlElement;
  }

  private _delegateFocus(xpath: string, options?: Types.RequestFocusOptions): Types.Request {
    const request: FoQueryFrameRequest = new FoQueryFrameRequest(xpath, () => {
      this._postToChild({
        source: FOQUERY_FRAME_MESSAGE_SOURCE,
        version: FOQUERY_FRAME_MESSAGE_VERSION,
        type: "cancel-focus",
        frameId: this.frameId,
        requestId: request.requestId,
      });
    });
    this._pendingRequests.set(request.requestId, request);

    this._postToChild({
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "delegate-focus",
      frameId: this.frameId,
      requestId: request.requestId,
      xpath,
      options: serializeRequestFocusOptions(options),
    });

    request.promise.finally(() => {
      this._pendingRequests.delete(request.requestId);
    });

    return request;
  }

  private _handleChildRequestFocus(
    message: Extract<FoQueryFrameMessage, { type: "request-focus" }>,
  ): void {
    const frameXPath = getAbsoluteXPath(this.xmlElement);
    const coordinatedXPath = mapXPathBranches(message.xpath, (path) =>
      isFrameLocalXPath(this.xmlElement, path)
        ? joinFrameXPath(frameXPath, path, this._childRootName)
        : path,
    );
    const coordinatedRequest =
      this._frameRoot.requestFocus?.(coordinatedXPath, message.options) ??
      new FoQueryRequest(coordinatedXPath, this._frameRoot, message.options);
    this._childRequests.set(message.requestId, coordinatedRequest);
    coordinatedRequest.promise.then((status) => {
      // Untracked: the child canceled it, or the document that asked is gone.
      if (this._childRequests.get(message.requestId) !== coordinatedRequest) return;
      this._childRequests.delete(message.requestId);
      this._postToChild({
        source: FOQUERY_FRAME_MESSAGE_SOURCE,
        version: FOQUERY_FRAME_MESSAGE_VERSION,
        type: "focus-result",
        frameId: this.frameId,
        requestId: message.requestId,
        status,
        cancelReason: coordinatedRequest.diagnostics?.cancelReason,
      });
    });
  }

  private _postToChild(message: FoQueryFrameMessage): void {
    const childWindow = this.iframe.contentWindow;
    if (!childWindow) return;

    childWindow.postMessage(message, this._targetOrigin);
  }
}

/** @internal Extension points used by the devtools build of the child connection. */
export interface FoQueryChildFrameHooks {
  serializeTree?: (xmlElement: Types.XmlElement) => SerializedFoQueryNode;
  onDispose?: () => void;
  /** Receives verified messages for this frame whose type the protocol doesn't handle. */
  onUnknownMessage?: (message: { type: string; frameId: string } & Record<string, unknown>) => void;
}

export function connectFoQueryChildFrame(
  rootNode: Types.FoQueryRootNode,
  options: FoQueryChildFrameOptions,
): FoQueryChildFrameConnection {
  return connectChildFrame(rootNode, options);
}

/** @internal */
export function connectChildFrame(
  rootNode: Types.FoQueryRootNode,
  options: FoQueryChildFrameOptions,
  hooks?: FoQueryChildFrameHooks,
): FoQueryChildFrameConnection {
  const parentOrigin = requireOrigin(options?.parentOrigin, "parentOrigin");
  if (activeChildFrameConnections.has(rootNode)) {
    throw new Error("FoQuery child frame root is already connected");
  }
  const serializeTree = hooks?.serializeTree ?? serializeFoQueryTree;

  const frameId = options.frameId ?? createFrameId();
  const verifySource = options.verifySource ?? true;
  const win = rootNode.root.window;
  // Opened top-level (not embedded): nobody would answer, so requests stay local.
  const hasParent = win.parent !== win;
  const originalRequestFocus = rootNode.requestFocus.bind(rootNode);
  const originalRootRequestFocus = rootNode.root.requestFocus;
  const pendingRequests = new Map<string, FoQueryFrameRequest>();
  const delegatedRequests = new Map<string, Types.Request>();
  let readyTreeStateTimeout: ReturnType<typeof setTimeout> | undefined;
  let readyTreeStateInterval: ReturnType<typeof setInterval> | undefined;
  let focusTreeStateTimeout: ReturnType<typeof setTimeout> | undefined;
  let treeStateScheduled = false;
  let disposed = false;

  const postToParent = (message: FoQueryFrameMessage) => {
    if (disposed || !hasParent) return;
    // A removed iframe's window has no parent anymore.
    win.parent?.postMessage(message, parentOrigin);
  };

  const postTreeState = () => {
    treeStateScheduled = false;
    if (disposed || !hasParent) return;
    postToParent({
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "tree-state",
      frameId,
      snapshot: serializeTree(rootNode.root.xmlElement),
    });
  };

  const requestFocus = (
    xpath: string,
    requestOptions?: Types.RequestFocusOptions,
  ): Types.Request => {
    if (disposed) {
      const request = new FoQueryFrameRequest(xpath);
      request.complete(RequestStatus.Canceled);
      return request;
    }
    if (!hasParent) return originalRequestFocus(xpath, requestOptions);

    // The parent uses the snapshot to decide which branches are local to this frame.
    if (treeStateScheduled) postTreeState();
    const request: FoQueryFrameRequest = new FoQueryFrameRequest(xpath, () => {
      postCancel(request.requestId);
    });
    const untrack = trackRootRequest(rootNode.root, request);
    pendingRequests.set(request.requestId, request);
    postToParent({
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "request-focus",
      frameId,
      requestId: request.requestId,
      xpath,
      options: serializeRequestFocusOptions(requestOptions),
    });
    // The parent may never answer (no FoQuery parent node, or not connected yet).
    const timeoutId = requestOptions?.timeout
      ? setTimeout(() => {
          if (request.complete(RequestStatus.TimedOut)) {
            postCancel(request.requestId);
          }
        }, requestOptions.timeout)
      : undefined;
    request.promise.finally(() => {
      untrack();
      clearTimeout(timeoutId);
      pendingRequests.delete(request.requestId);
    });
    return request;
  };

  const postCancel = (requestId: string) => {
    postToParent({
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "cancel-focus",
      frameId,
      requestId,
    });
  };

  const onMessage = (event: MessageEvent) => {
    const message = parseFoQueryFrameMessage(event.data);
    if (!message) return;
    if (parentOrigin !== "*" && event.origin !== parentOrigin) return;
    if (verifySource && event.source !== win.parent) return;

    // Answered regardless of frameId: it lets a parent without an explicit frameId adopt ours.
    if (message.type === "request-tree-state") {
      postTreeState();
      return;
    }
    if (message.frameId !== frameId) return;

    if (message.type === "delegate-focus") {
      const localRequest = new FoQueryRequest(message.xpath, rootNode.root, message.options, {
        skipAppCoordination: true,
      });
      delegatedRequests.set(message.requestId, localRequest);
      localRequest.promise.then((status) => {
        delegatedRequests.delete(message.requestId);
        postToParent({
          source: FOQUERY_FRAME_MESSAGE_SOURCE,
          version: FOQUERY_FRAME_MESSAGE_VERSION,
          type: "focus-result",
          frameId,
          requestId: message.requestId,
          status,
          cancelReason: localRequest.diagnostics?.cancelReason,
        });
      });
    } else if (message.type === "child-ready") {
      postTreeState();
    } else if (message.type === "focus-result") {
      pendingRequests
        .get(message.requestId)
        ?.complete(message.status, parseCancelReason(message.cancelReason));
      pendingRequests.delete(message.requestId);
    } else if (message.type === "cancel-focus") {
      delegatedRequests.get(message.requestId)?.cancel();
    } else if (
      message.type !== "tree-state" &&
      message.type !== "request-focus" &&
      hooks?.onUnknownMessage
    ) {
      hooks.onUnknownMessage(
        message as unknown as { type: string; frameId: string } & Record<string, unknown>,
      );
    }
  };

  // Coalesce bursts of tree changes (e.g. a whole React commit) into one snapshot.
  const scheduleTreeState = () => {
    if (treeStateScheduled) return;
    treeStateScheduled = true;
    queueMicrotask(() => {
      if (treeStateScheduled) postTreeState();
    });
  };

  // Focus changes update lastFocused without a tree notification; the parent needs them to
  // rank this frame's candidates. A timeout lets the leaves' own focusin listeners run first.
  const scheduleFocusTreeState = () => {
    if (focusTreeStateTimeout !== undefined) return;
    focusTreeStateTimeout = setTimeout(() => {
      focusTreeStateTimeout = undefined;
      postTreeState();
    }, 0);
  };

  win.addEventListener("message", onMessage);
  win.document.addEventListener("focusin", scheduleFocusTreeState, true);
  const unsubscribe = rootNode.root.subscribe(scheduleTreeState);

  rootNode.requestFocus = requestFocus;
  rootNode.root.requestFocus = requestFocus;

  postToParent({
    source: FOQUERY_FRAME_MESSAGE_SOURCE,
    version: FOQUERY_FRAME_MESSAGE_VERSION,
    type: "child-ready",
    frameId,
  });
  postTreeState();
  readyTreeStateTimeout = setTimeout(postTreeState, 0);
  let readyTreeStateRepeats = 0;
  readyTreeStateInterval = setInterval(() => {
    readyTreeStateRepeats += 1;
    postTreeState();
    if (readyTreeStateRepeats >= 5 && readyTreeStateInterval !== undefined) {
      clearInterval(readyTreeStateInterval);
      readyTreeStateInterval = undefined;
    }
  }, 50);

  const connection: FoQueryChildFrameConnection = {
    frameId,
    rootNode,
    requestFocus,
    dispose: () => {
      if (disposed) return;
      // Cancel before publishing the empty tree: it can trigger a rematch in the parent.
      pendingRequests.forEach((request) => request.cancel());
      pendingRequests.clear();
      // Tell the parent this root has nothing to focus anymore (its snapshot would otherwise
      // keep matching), then answer the requests it is waiting for.
      postToParent({
        source: FOQUERY_FRAME_MESSAGE_SOURCE,
        version: FOQUERY_FRAME_MESSAGE_VERSION,
        type: "tree-state",
        frameId,
        snapshot: { type: "parent", name: rootNode.root.name, children: [] },
      });
      delegatedRequests.forEach((_request, requestId) => {
        postToParent({
          source: FOQUERY_FRAME_MESSAGE_SOURCE,
          version: FOQUERY_FRAME_MESSAGE_VERSION,
          type: "focus-result",
          frameId,
          requestId,
          status: RequestStatus.Canceled,
        });
      });
      disposed = true;
      win.removeEventListener("message", onMessage);
      win.document.removeEventListener("focusin", scheduleFocusTreeState, true);
      unsubscribe();
      if (focusTreeStateTimeout !== undefined) {
        clearTimeout(focusTreeStateTimeout);
        focusTreeStateTimeout = undefined;
      }
      if (readyTreeStateTimeout !== undefined) {
        clearTimeout(readyTreeStateTimeout);
        readyTreeStateTimeout = undefined;
      }
      if (readyTreeStateInterval !== undefined) {
        clearInterval(readyTreeStateInterval);
        readyTreeStateInterval = undefined;
      }
      rootNode.requestFocus = originalRequestFocus;
      rootNode.root.requestFocus = originalRootRequestFocus;
      delegatedRequests.forEach((request) => request.cancel());
      delegatedRequests.clear();
      if (activeChildFrameConnections.get(rootNode) === connection) {
        activeChildFrameConnections.delete(rootNode);
      }
      hooks?.onDispose?.();
    },
  };

  activeChildFrameConnections.set(rootNode, connection);

  return connection;
}

export function serializeFoQueryTree(xmlElement: Types.XmlElement): SerializedFoQueryNode {
  const type = xmlElement.getAttribute("type") === "leaf" ? "leaf" : "parent";
  const lastFocusedAttr = xmlElement.getAttribute("lastFocused");
  const lastFocused = lastFocusedAttr === null ? undefined : Number(lastFocusedAttr);

  return {
    type,
    name: xmlElement.tagName,
    lastFocused: Number.isFinite(lastFocused) ? lastFocused : undefined,
    iframe: xmlElement.getAttribute("foquery-iframe") === "true",
    children: Array.from(xmlElement.children).map((child) =>
      serializeFoQueryTree(child as Types.XmlElement),
    ),
  };
}

/** @internal Origins are required so that accepting any sender (`"*"`) is a deliberate choice. */
export function requireOrigin(origin: unknown, optionName: string): string {
  if (typeof origin !== "string" || origin === "") {
    throw new TypeError(
      `FoQuery iframe: \`${optionName}\` is required. Pass the other frame's origin, or "*" to accept any origin.`,
    );
  }
  return origin;
}

function mayPostTo(win: Window, targetOrigin: string): boolean {
  if (targetOrigin === "*") return true;
  try {
    // Same-origin access means the iframe still shows its initial about:blank document,
    // and posting with a mismatched targetOrigin would only log an error.
    return win.location.origin === targetOrigin;
  } catch {
    return true;
  }
}

function parseFoQueryFrameMessage(data: unknown): FoQueryFrameMessage | undefined {
  if (!data || typeof data !== "object") return undefined;
  const message = data as Partial<FoQueryFrameMessage>;
  if (message.source !== FOQUERY_FRAME_MESSAGE_SOURCE) return undefined;
  if (message.version !== FOQUERY_FRAME_MESSAGE_VERSION) return undefined;
  if (typeof message.type !== "string") return undefined;
  if (typeof message.frameId !== "string") return undefined;
  const fields = message as Record<string, unknown>;
  switch (message.type) {
    case "request-focus":
    case "delegate-focus":
      if (typeof fields.requestId !== "string" || typeof fields.xpath !== "string") {
        return undefined;
      }
      if (message.options !== undefined) {
        const options = message.options;
        if (!options || typeof options !== "object" || Array.isArray(options)) return undefined;
        if (options.timeout !== undefined && !Number.isFinite(options.timeout)) return undefined;
        if (
          options.focusOptions !== undefined &&
          (!options.focusOptions ||
            typeof options.focusOptions !== "object" ||
            Array.isArray(options.focusOptions))
        ) {
          return undefined;
        }
      }
      break;
    case "focus-result":
      if (
        typeof fields.requestId !== "string" ||
        (message.status !== RequestStatus.Succeeded &&
          message.status !== RequestStatus.Canceled &&
          message.status !== RequestStatus.TimedOut &&
          message.status !== RequestStatus.NoCandidates)
      ) {
        return undefined;
      }
      break;
    case "cancel-focus":
      if (typeof fields.requestId !== "string") return undefined;
      break;
  }
  return message as FoQueryFrameMessage;
}

const CANCEL_REASONS: ReadonlySet<string> = new Set<Types.CancelReason>([
  "superseded",
  "user-click",
  "focus-moved",
  "api",
]);

/** @internal */
export function parseCancelReason(reason: unknown): Types.CancelReason | undefined {
  return typeof reason === "string" && CANCEL_REASONS.has(reason)
    ? (reason as Types.CancelReason)
    : undefined;
}

function getSerializedChildren(node: SerializedFoQueryNode): SerializedFoQueryNode[] {
  if (node.children === undefined) return [];
  if (!Array.isArray(node.children)) throw new TypeError("Invalid FoQuery snapshot children");
  return node.children;
}

function serializeRequestFocusOptions(
  options: Types.RequestFocusOptions | undefined,
): SerializedRequestFocusOptions | undefined {
  if (!options) return undefined;
  return {
    timeout: options.timeout,
    focusOptions: options.focusOptions,
  };
}

/**
 * @internal Random part: every child document starts its own counter, so counters alone collide.
 */
export function createFrameId(): string {
  frameIdCounter += 1;
  return `foquery-frame-${randomIdPart()}-${frameIdCounter}`;
}

function randomIdPart(): string {
  const cryptoApi = (globalThis as { crypto?: Crypto }).crypto;
  if (cryptoApi?.getRandomValues) {
    const values = cryptoApi.getRandomValues(new Uint32Array(2));
    return Array.from(values, (value) => value.toString(36)).join("");
  }
  return Math.random().toString(36).slice(2);
}

// Every document starts its own counter; the random part keeps ids of a reloaded document apart.
const requestIdPrefix = `foquery-request-${randomIdPart()}`;

function createRequestId(): string {
  requestIdCounter += 1;
  return `${requestIdPrefix}-${requestIdCounter}`;
}

/**
 * Location steps for siblings named `names`; same-named siblings get a position predicate so
 * that the step selects only that sibling.
 */
function getXPathSteps(names: string[]): string[] {
  const totals = new Map<string, number>();
  for (const name of names) totals.set(name, (totals.get(name) ?? 0) + 1);
  const seen = new Map<string, number>();
  return names.map((name) => {
    if (totals.get(name) === 1) return name;
    const position = (seen.get(name) ?? 0) + 1;
    seen.set(name, position);
    return `${name}[${position}]`;
  });
}

/** An absolute path selecting exactly `element` (not every element with the same names). */
function getAbsoluteXPath(element: Element): string {
  const steps: string[] = [];
  for (let current: Element | null = element; current; current = current.parentElement) {
    const parent = current.parentElement;
    if (parent) {
      const siblings = Array.from(parent.children);
      const stepsOfSiblings = getXPathSteps(siblings.map((sibling) => sibling.tagName));
      steps.unshift(stepsOfSiblings[siblings.indexOf(current)]);
    } else {
      steps.unshift(current.tagName);
    }
  }
  return `/${steps.join("/")}`;
}

function joinFrameXPath(frameXPath: string, childXPath: string, childRootName?: string): string {
  if (childXPath.startsWith("//")) {
    return `${frameXPath}//${childXPath.slice(2)}`;
  }
  if (childXPath.startsWith("/")) {
    // Replace only the child root's name, retaining its predicates. An explicit path
    // rooted elsewhere belongs to an ancestor document.
    const root = /^\/([^/[\s]+)/.exec(childXPath)?.[1];
    if (!root || (root !== "*" && childRootName && root !== childRootName)) return childXPath;
    return frameXPath + childXPath.slice(root.length + 1);
  }
  if (childXPath.startsWith("./")) {
    return `${frameXPath}/${childXPath.slice(2)}`;
  }
  return `${frameXPath}/${childXPath}`;
}

function isFrameLocalXPath(frameElement: Element, xpath: string): boolean {
  if (xpath.startsWith("./") || !xpath.startsWith("//")) return true;

  const firstSegment = getFirstAbsoluteXPathSegment(xpath);
  if (!firstSegment || firstSegment === "*") return true;
  if (frameElement.children.length === 0) return true;

  return hasDescendantWithTagName(frameElement, firstSegment);
}

function getFirstAbsoluteXPathSegment(xpath: string): string | undefined {
  const match = /^\/\/([^/[\s]+)/.exec(xpath);
  return match?.[1];
}

function hasDescendantWithTagName(element: Element, tagName: string): boolean {
  for (const child of Array.from(element.children)) {
    if (child.tagName === tagName || hasDescendantWithTagName(child, tagName)) {
      return true;
    }
  }
  return false;
}

class FoQueryFrameRequest implements Types.DelegatedRequest {
  private _resolve: ((status: Types.RequestStatus) => void) | undefined;

  public readonly requestId = createRequestId();
  public readonly promise: Promise<Types.RequestStatus>;
  public readonly diagnostics = undefined;
  public status: Types.RequestStatus = RequestStatus.Waiting;
  public cancelReason: Types.CancelReason | undefined;

  constructor(
    public readonly xpath: string,
    private readonly _onCancel?: () => void,
  ) {
    this.promise = new Promise((resolve) => {
      this._resolve = resolve;
    });
  }

  public complete(status: Types.RequestStatus, cancelReason?: Types.CancelReason): boolean {
    if (!this._resolve) return false;
    this.status = status;
    if (status === RequestStatus.Canceled) this.cancelReason = cancelReason;
    this._resolve(status);
    this._resolve = undefined;
    return true;
  }

  /** Cancels locally and tells the other frame to stop working on the request. */
  public cancel(): void {
    if (this.complete(RequestStatus.Canceled)) {
      this._onCancel?.();
    }
  }
}
