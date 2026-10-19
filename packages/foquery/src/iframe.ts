/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import * as Types from "./types";
import { FoQueryParentNode } from "./foquery-parent-node";
import { FoQueryRequest } from "./foquery-request";
import { RequestStatus } from "./consts";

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
  private readonly _frameRoot: Types.RootNode;
  private readonly _targetOrigin: string;
  private readonly _verifySource: boolean;
  private readonly _pendingRequests = new Map<string, FoQueryFrameRequest>();
  private readonly _childRequests = new Map<string, Types.Request>();
  private readonly _onMessage: (event: MessageEvent) => void;
  private readonly _explicitFrameId: boolean;
  private _frameId: string;
  private _connected = false;
  private _disposed = false;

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

    this.xmlElement.setAttribute("foquery-iframe", "true");
    (this.xmlElement as Types.XmlElement).foQueryIFrameParentNode = this.node;

    this._onMessage = (event) => {
      this._handleMessage(event);
    };
    this._connect();
  }

  public override rename(name: string): void {
    super.rename(name);
    this.xmlElement.setAttribute("foquery-iframe", "true");
    (this.xmlElement as Types.XmlElement).foQueryIFrameParentNode = this.node;
  }

  /** @internal */
  public override _attach(parent: Types.ParentNode): void {
    this._connect();
    super._attach(parent);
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
    this._childRequests.clear();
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

    this._frameRoot.window.removeEventListener("message", this._onMessage);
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
      this._adoptFrameId(message.frameId);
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
      // A (re)loaded child document never answers requests sent to its predecessor, and
      // results of its predecessor's requests must not reach it.
      this._pendingRequests.forEach((request) => request.complete(RequestStatus.Canceled));
      this._pendingRequests.clear();
      this._childRequests.clear();
    } else if (message.type === "tree-state") {
      this._importSnapshot(message.snapshot);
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

  private _adoptFrameId(frameId: string): void {
    // Requests delegated under the old id will never be answered.
    this._pendingRequests.forEach((request) => request.complete(RequestStatus.Canceled));
    this._pendingRequests.clear();
    this._childRequests.clear();
    this._removeRemoteSnapshot();
    this._frameId = frameId;
    this._frameRoot.notify(this.node);
  }

  private _acceptsOrigin(origin: string): boolean {
    return this._targetOrigin === "*" || origin === this._targetOrigin;
  }

  private _importSnapshot(snapshot: SerializedFoQueryNode): void {
    let remoteChildren: Types.XmlElement[];
    try {
      if (!snapshot || typeof snapshot !== "object") return;
      remoteChildren = getSerializedChildren(snapshot).map((child) =>
        this._createRemoteElement(child, []),
      );
    } catch {
      // Malformed snapshot (e.g. invalid XML names) — keep the previous one.
      return;
    }

    this._removeRemoteSnapshot();

    for (const child of remoteChildren) {
      this.xmlElement.appendChild(child);
    }

    this._frameRoot.notify(this.node);
  }

  private _removeRemoteSnapshot(): boolean {
    let removed = false;
    for (const child of Array.from(this.xmlElement.children)) {
      if (child.getAttribute(REMOTE_FRAME_ID_ATTR) === this.frameId) {
        child.remove();
        removed = true;
      }
    }
    return removed;
  }

  private _createRemoteElement(
    node: SerializedFoQueryNode,
    parentSegments: string[],
  ): Types.XmlElement {
    if (!node || typeof node !== "object" || typeof node.name !== "string") {
      throw new TypeError("Invalid FoQuery snapshot node");
    }

    const xmlElement = this._frameRoot.xmlDoc.createElement(node.name) as Types.XmlElement;
    const segments = [...parentSegments, node.name];
    const childXPath = `//${segments.join("/")}`;

    xmlElement.setAttribute("type", node.type === "leaf" ? "leaf" : "parent");
    xmlElement.setAttribute(REMOTE_FRAME_ID_ATTR, this.frameId);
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
      frameId: this.frameId,
      targetOrigin: this._targetOrigin,
      childXPath,
      leaf: node.type === "leaf",
      lastFocused,
    };

    for (const child of getSerializedChildren(node)) {
      xmlElement.appendChild(this._createRemoteElement(child, segments));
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
    const coordinatedXPath = isFrameLocalXPath(this.xmlElement, message.xpath)
      ? joinFrameXPath(getNodeXPath(this.node), message.xpath)
      : message.xpath;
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
    if (!hasParent) return originalRequestFocus(xpath, requestOptions);

    const request: FoQueryFrameRequest = new FoQueryFrameRequest(xpath, () => {
      postCancel(request.requestId);
    });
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
      treeStateScheduled = false;
      postTreeState();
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
      pendingRequests.forEach((request) => request.complete(RequestStatus.Canceled));
      pendingRequests.clear();
      delegatedRequests.forEach((request) => request.cancel());
      delegatedRequests.clear();
      if (activeChildFrameConnections.get(rootNode) === connection) {
        activeChildFrameConnections.delete(rootNode);
      }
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
      break;
    case "focus-result":
      if (typeof fields.requestId !== "string" || typeof fields.status !== "number") {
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

function getNodeXPath(node: Types.ParentNode): string {
  const segments: string[] = [];
  for (
    let current: Types.ParentNode | undefined = node;
    current?.parent;
    current = current.parent
  ) {
    segments.unshift(current.name);
  }
  return `//${segments.join("/")}`;
}

function joinFrameXPath(frameXPath: string, childXPath: string): string {
  if (childXPath.startsWith("//")) {
    return `${frameXPath}//${childXPath.slice(2)}`;
  }
  if (childXPath.startsWith("./")) {
    return `${frameXPath}/${childXPath.slice(2)}`;
  }
  return `${frameXPath}/${childXPath}`;
}

function isFrameLocalXPath(frameElement: Element, xpath: string): boolean {
  if (xpath.startsWith("./") || !xpath.startsWith("//")) return true;

  const firstSegment = getFirstAbsoluteXPathSegment(xpath);
  if (!firstSegment) return true;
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
