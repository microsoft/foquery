/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import * as Types from "./types.js";
import { FoQueryParentNode } from "./foquery-parent-node.js";
import { FoQueryRequest, trackRootRequest } from "./foquery-request.js";
import { createFrameDelegation } from "./iframe-delegation.js";
import { rootForDocument } from "./dom-ownership.js";
import { RequestStatus } from "./consts.js";
import { mapXPathBranches, parseHistoryExpression } from "./xpath-utils.js";

export const FOQUERY_FRAME_MESSAGE_SOURCE = "foquery";
export const FOQUERY_FRAME_MESSAGE_VERSION = 1;

type SerializedNodeType = "parent" | "leaf";

export interface SerializedFoQueryNode {
  type: SerializedNodeType;
  name: string;
  /** Stable across snapshots while the registration remains the same. */
  nodeId?: string;
  lastFocused?: number;
  iframe?: boolean;
  unavailable?: boolean;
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
      originRequestId?: string;
      historyRequestId?: string;
      nodeId?: string;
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
  arbiter?: (candidates: Types.FoQueryXmlElement[]) => Types.FoQueryXmlElement;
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
const FRAME_ROUTE_ATTR = "foquery-frame-route";
const requestRoute = Symbol("requestRoute");
interface FrameRequestOptions extends Types.RequestFocusOptions {
  [requestRoute]?: { frame: Types.ParentNode; requestId: string; historyXPath?: string };
}

let frameIdCounter = 0;
let requestIdCounter = 0;
const activeChildFrameConnections = new WeakMap<
  Types.FoQueryRootNode,
  FoQueryChildFrameConnection
>();

export class FoQueryIFrameParentNode extends FoQueryParentNode {
  /** @internal Optional development build hook, applied before publishing a new snapshot. */
  public static onImportElement?: (
    element: Types.FoQueryXmlElement,
    node: SerializedFoQueryNode,
  ) => void;

  readonly #frameRoot: Types.RootNode;
  readonly #routeId = createFrameId();
  readonly #targetOrigin: string;
  readonly #verifySource: boolean;
  readonly #pendingRequests = new Map<string, FoQueryFrameRequest>();
  readonly #childRequests = new Map<string, Types.Request>();
  readonly #onMessage: (event: MessageEvent) => void;
  readonly #explicitFrameId: boolean;
  #frameId: string;
  #childRootName: string | undefined;
  #connected = false;
  #disposed = false;
  #unbindRegion?: () => void;

  public readonly iframe: HTMLIFrameElement;

  public get frameId(): string {
    return this.#frameId;
  }

  constructor(
    name: string,
    root: Types.RootNode,
    iframe: HTMLIFrameElement,
    options: FoQueryIFrameParentOptions,
  ) {
    const targetOrigin = requireOrigin(options?.targetOrigin, "targetOrigin");
    super(name, root, options);
    this.#frameRoot = root;
    this.iframe = iframe;
    this.#explicitFrameId = options.frameId !== undefined;
    this.#frameId = options.frameId ?? createFrameId();
    this.#targetOrigin = targetOrigin;
    this.#verifySource = options.verifySource ?? true;

    this._initElementMetadata();

    this.#onMessage = (event) => {
      this.#handleMessage(event);
    };
    this.#connect();
  }

  protected override _initElementMetadata(): void {
    this.xmlElement.setAttribute("foquery-iframe", "true");
    this.xmlElement.setAttribute(FRAME_ROUTE_ATTR, this.#routeId);
    (this.xmlElement as Types.FoQueryXmlElement).foQueryIFrameParentNode = this.node;
  }

  /** @internal */
  public override _attach(parent: Types.ParentNode): void {
    this.#connect();
    super._attach(parent);
    if (this.#connected) this.#unbindRegion ??= this.bindRegion(this.iframe);
  }

  /** Detaches the node; it reconnects to the iframe when appended again. */
  public override remove(): void {
    this.#disconnect();
    super.remove();
  }

  /** Permanently stops listening to the iframe. */
  public dispose(): void {
    this.#disposed = true;
    this.#disconnect();
  }

  #connect(): void {
    if (this.#connected || this.#disposed) return;
    this.#connected = true;

    this.#frameRoot.window.addEventListener("message", this.#onMessage);
    this.node.createFrameDelegation = createFrameDelegation;
    this.node.iframeDelegateFocus = (xpath, requestOptions, nodeId) =>
      this.#delegateFocus(xpath, requestOptions, nodeId);

    // The child only (re)sends its tree on changes and right after connecting, which
    // may have happened before this node existed.
    this.#requestTreeState();
  }

  #disconnect(): void {
    if (!this.#connected) return;
    this.#connected = false;
    this.#unbindRegion?.();
    this.#unbindRegion = undefined;

    this.#frameRoot.window.removeEventListener("message", this.#onMessage);
    // Keep the entries until their promise handlers answer the still-live child.
    this.#childRequests.forEach((request) => request.cancel());
    this.#pendingRequests.forEach((request) => request.cancel());
    this.#pendingRequests.clear();
    this.node.createFrameDelegation = undefined;
    this.node.iframeDelegateFocus = undefined;

    // Without a delegate, stale remote elements would match but could never be focused.
    if (this.#removeRemoteSnapshot()) {
      this.#frameRoot.notify(this.node);
    }
  }

  #requestTreeState(): void {
    const childWindow = this.iframe.contentWindow;
    if (!childWindow || !mayPostTo(childWindow, this.#targetOrigin)) return;

    this.#postToChild({
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "request-tree-state",
      frameId: this.frameId,
    });
  }

  #handleMessage(event: MessageEvent): void {
    const message = parseFoQueryFrameMessage(event.data);
    if (!message) return;
    if (!this.#acceptsOrigin(event.origin)) return;
    const fromIframe =
      this.iframe.contentWindow !== null && event.source === this.iframe.contentWindow;
    if (this.#verifySource && !fromIframe) return;

    if (message.frameId !== this.frameId) {
      // Only the window loaded in this iframe may announce which frameId it uses.
      const announcesFrame = message.type === "child-ready" || message.type === "tree-state";
      if (this.#explicitFrameId || !fromIframe || !announcesFrame) return;
      if (message.type === "tree-state") {
        this.#importSnapshot(message.snapshot, message.frameId);
      } else {
        this.#resetDocument(message.frameId);
        this.#frameRoot.notify(this.node);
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
      if (this.#resetDocument(message.frameId)) this.#frameRoot.notify(this.node);
    } else if (message.type === "tree-state") {
      this.#importSnapshot(message.snapshot, message.frameId);
    } else if (message.type === "focus-result") {
      this.#pendingRequests
        .get(message.requestId)
        ?.complete(message.status, parseCancelReason(message.cancelReason));
      this.#pendingRequests.delete(message.requestId);
    } else if (message.type === "request-focus") {
      this.#handleChildRequestFocus(message);
    } else if (message.type === "cancel-focus") {
      const request = this.#childRequests.get(message.requestId);
      this.#childRequests.delete(message.requestId);
      request?.cancel();
    }
  }

  #resetDocument(frameId: string): boolean {
    // Even a document that reuses the id cannot answer its predecessor's requests.
    this.#childRequests.forEach((request) => request.cancel());
    this.#childRequests.clear();
    this.#pendingRequests.forEach((request) => request.complete(RequestStatus.Canceled));
    this.#pendingRequests.clear();
    const removed = this.#removeRemoteSnapshot();
    this.#frameId = frameId;
    return removed;
  }

  #acceptsOrigin(origin: string): boolean {
    return this.#targetOrigin === "*" || origin === this.#targetOrigin;
  }

  #importSnapshot(snapshot: SerializedFoQueryNode, frameId: string): void {
    let remoteChildren: Types.FoQueryXmlElement[];
    try {
      if (snapshot?.type !== "parent" || typeof snapshot.name !== "string") return;
      // The root itself isn't imported, but its name is used to rebase child requests.
      if (snapshot.name !== this.#childRootName)
        this.#frameRoot.xmlDoc.createElement(snapshot.name);
      // The child evaluates delegated paths from its own root element, whatever its name.
      remoteChildren = this.#createRemoteChildren(snapshot, "/*", frameId);
    } catch {
      // Malformed snapshot (e.g. invalid XML names) — keep the previous one.
      return;
    }

    if (frameId !== this.frameId) this.#resetDocument(frameId);
    else this.#removeRemoteSnapshot();
    this.#childRootName = snapshot.name;

    for (const child of remoteChildren) {
      this.xmlElement.appendChild(child);
    }

    this.#frameRoot.notify(this.node);
  }

  #removeRemoteSnapshot(): boolean {
    this.#childRootName = undefined;
    let removed = false;
    for (const child of Array.from(this.xmlElement.children)) {
      if (child.getAttribute(REMOTE_FRAME_ID_ATTR) === this.frameId) {
        child.remove();
        removed = true;
      }
    }
    return removed;
  }

  #createRemoteChildren(
    node: SerializedFoQueryNode,
    parentXPath: string,
    frameId: string,
  ): Types.FoQueryXmlElement[] {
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
      this.#createRemoteElement(child, `${parentXPath}/${steps[index]}`, frameId),
    );
  }

  #createRemoteElement(
    node: SerializedFoQueryNode,
    childXPath: string,
    frameId: string,
  ): Types.FoQueryXmlElement {
    const xmlElement = this.#frameRoot.xmlDoc.createElement(node.name) as Types.FoQueryXmlElement;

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
      targetOrigin: this.#targetOrigin,
      childXPath,
      nodeId: typeof node.nodeId === "string" ? node.nodeId : undefined,
      leaf: node.type === "leaf",
      unavailable: node.unavailable === true,
      lastFocused,
    };

    FoQueryIFrameParentNode.onImportElement?.(xmlElement, node);
    for (const child of this.#createRemoteChildren(node, childXPath, frameId)) {
      xmlElement.appendChild(child);
    }

    return xmlElement;
  }

  #delegateFocus(
    xpath: string,
    options?: FrameRequestOptions,
    nodeId?: string,
  ): FoQueryFrameRequest {
    const childWindow = this.iframe.contentWindow;
    const request: FoQueryFrameRequest = new FoQueryFrameRequest(xpath, () => {
      if (childWindow !== this.iframe.contentWindow) return;
      this.#postToChild({
        source: FOQUERY_FRAME_MESSAGE_SOURCE,
        version: FOQUERY_FRAME_MESSAGE_VERSION,
        type: "cancel-focus",
        frameId: this.frameId,
        requestId: request.requestId,
      });
    });
    this.#pendingRequests.set(request.requestId, request);

    const route = options?.[requestRoute];
    // Only a return trip to the originating frame depends on its pending request.
    const returning = route?.frame === this.node ? route : undefined;
    this.#postToChild({
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "delegate-focus",
      frameId: this.frameId,
      requestId: request.requestId,
      xpath: returning?.historyXPath ?? xpath,
      historyRequestId: returning?.historyXPath ? returning.requestId : undefined,
      originRequestId: returning?.requestId,
      nodeId: returning?.historyXPath ? undefined : nodeId,
      options: serializeRequestFocusOptions(options),
    });

    request.promise.finally(() => {
      this.#pendingRequests.delete(request.requestId);
    });

    return request;
  }

  #handleChildRequestFocus(message: Extract<FoQueryFrameMessage, { type: "request-focus" }>): void {
    const history = parseHistoryExpression(message.xpath);
    // History visits aren't in the snapshot. Route through the frame's imported
    // children for app coordination, but let the sender arbitrate its own history.
    // Bind to the frame instance, not its position among same-named siblings.
    const frameXPath = history
      ? `//*[@${FRAME_ROUTE_ATTR}='${this.#routeId}']`
      : getAbsoluteXPath(this.xmlElement);
    const coordinatedXPath = history
      ? `${frameXPath}/*[@${REMOTE_FRAME_ID_ATTR}]`
      : mapXPathBranches(message.xpath, (path) =>
          isFrameLocalXPath(this.xmlElement, path)
            ? joinFrameXPath(frameXPath, path, this.#childRootName)
            : path,
        );
    const options: FrameRequestOptions = {
      ...message.options,
      [requestRoute]: {
        frame: this.node,
        requestId: message.requestId,
        historyXPath: history ? message.xpath : undefined,
      },
    };
    const coordinatedRequest =
      this.#frameRoot.requestFocus?.(coordinatedXPath, options) ??
      new FoQueryRequest(coordinatedXPath, this.#frameRoot, options);
    this.#childRequests.set(message.requestId, coordinatedRequest);
    coordinatedRequest.promise.then((status) => {
      // Untracked: the child canceled it, or the document that asked is gone.
      if (this.#childRequests.get(message.requestId) !== coordinatedRequest) return;
      this.#childRequests.delete(message.requestId);
      this.#postToChild({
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

  #postToChild(message: FoQueryFrameMessage): void {
    const childWindow = this.iframe.contentWindow;
    if (!childWindow) return;

    childWindow.postMessage(message, this.#targetOrigin);
  }
}

/** @internal Extension points used by the devtools build of the child connection. */
export interface FoQueryChildFrameHooks {
  onSerializeElement?: (
    xmlElement: Types.FoQueryXmlElement,
    snapshot: SerializedFoQueryNode,
  ) => void;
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
  const frameId = options.frameId ?? createFrameId();
  const verifySource = options.verifySource ?? true;
  const win = rootNode.root.window;
  // Opened top-level (not embedded): nobody would answer, so requests stay local.
  const hasParent = win.parent !== win;
  const originalRequestFocus = rootNode.requestFocus.bind(rootNode);
  const originalRootRequestFocus = rootNode.root.requestFocus;
  const pendingRequests = new Map<string, FoQueryFrameRequest>();
  const delegatedRequests = new Map<string, FoQueryRequest>();
  const availability = new Map<Types.FoQueryXmlElement, boolean>();
  const unavailableTargets = new Set<Types.FoQueryXmlElement>();
  const observedShadows = new WeakSet<ShadowRoot>();
  let readyTreeStateTimeout: ReturnType<typeof setTimeout> | undefined;
  let readyTreeStateInterval: ReturnType<typeof setInterval> | undefined;
  let focusTreeStateTimeout: ReturnType<typeof setTimeout> | undefined;
  let availabilityTimeout: ReturnType<typeof setTimeout> | undefined;
  let treeStateScheduled = false;
  let disposed = false;

  const postToParent = (message: FoQueryFrameMessage) => {
    if (disposed || !hasParent) return;
    // A removed iframe's window has no parent anymore.
    win.parent?.postMessage(message, parentOrigin);
  };

  // A detached registration may be inserted straight into an unobserved shadow root.
  // Only keep a timer while there are unavailable targets to check.
  const checkUnavailable = () => {
    availabilityTimeout = undefined;
    for (const element of unavailableTargets) {
      if (!isUnavailable(element)) {
        scheduleTreeState();
        return;
      }
    }
    if (unavailableTargets.size) availabilityTimeout = setTimeout(checkUnavailable, 50);
  };

  const postTreeState = () => {
    treeStateScheduled = false;
    if (disposed || !hasParent) return;
    availability.clear();
    unavailableTargets.clear();
    const tracked = new Set<Types.LeafNode | Types.ParentNode>();
    const snapshot = serializeTree(rootNode.root.xmlElement, (element, node) => {
      const remote = element.foQueryRemoteFrameRef;
      const source = element.foQueryLeafNode ?? remote?.iframeParentNode;
      // Aliases share one DOM element and a whole imported tree shares one iframe.
      if (source && !remote?.unavailable && !tracked.has(source)) {
        tracked.add(source);
        availability.set(element, !!node.unavailable);
        if (node.unavailable) unavailableTargets.add(element);
        const target = element.foQueryLeafNode?.element ?? remote?.iframeElement.deref();
        let root = target?.getRootNode();
        while (root instanceof win.ShadowRoot && !observedShadows.has(root)) {
          observedShadows.add(root);
          observer.observe(root, { childList: true, subtree: true });
          root = root.host.getRootNode();
        }
      }
      hooks?.onSerializeElement?.(element, node);
    });
    if (unavailableTargets.size) availabilityTimeout ??= setTimeout(checkUnavailable, 50);
    postToParent({
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "tree-state",
      frameId,
      snapshot,
    });
  };

  const requestFocus = (xpath: string, requestOptions?: FrameRequestOptions): Types.Request => {
    if (disposed) {
      const request = new FoQueryFrameRequest(xpath);
      request.complete(RequestStatus.Canceled);
      return request;
    }
    if (!hasParent) return originalRequestFocus(xpath, requestOptions);

    // The parent uses the snapshot to decide which branches are local to this frame.
    if (treeStateScheduled) postTreeState();
    const request: FoQueryFrameRequest = new FoQueryFrameRequest(
      xpath,
      () => {
        request.delegation?.cancel();
        postCancel(request.requestId);
      },
      requestOptions?.[requestRoute],
    );
    const untrack = trackRootRequest(rootNode.root, request);
    pendingRequests.set(request.requestId, request);
    postToParent({
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "request-focus",
      frameId,
      requestId: request.requestId,
      xpath: request.route?.historyXPath ?? xpath,
      options: serializeRequestFocusOptions(requestOptions),
    });
    // The parent may never answer (no FoQuery parent node, or not connected yet).
    const timeoutId = requestOptions?.timeout
      ? setTimeout(() => {
          request.withdraw();
          request.complete(RequestStatus.TimedOut);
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

  const onInteraction = (event: Event) => {
    if (!pendingRequests.size) return;
    const path = event.composedPath();
    if (path.some((target) => (target as Element).hasAttribute?.("data-foquery-ignore"))) return;
    for (const request of pendingRequests.values()) {
      // While delegated, the local request observes its own interactions (including
      // focus entering a nested iframe). Its constructor can also focus synchronously.
      if (request.ownFocus || request.delegation?.status === RequestStatus.Waiting) continue;
      request.cancel(event.type === "focusin" ? "focus-moved" : "user-click");
    }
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
      const originId = message.originRequestId ?? message.historyRequestId;
      const forwarded = originId === undefined ? undefined : pendingRequests.get(originId);
      if (originId !== undefined && forwarded?.status !== RequestStatus.Waiting) return;
      if (
        message.historyRequestId !== undefined &&
        (forwarded?.route?.historyXPath ?? forwarded?.xpath) !== message.xpath
      )
        return;
      // A nested frame resumes its own hop; only the originating child evaluates history().
      const requestOptions: FrameRequestOptions | undefined = forwarded?.route
        ? { ...message.options, [requestRoute]: forwarded.route }
        : message.options;
      const localRequest = new FoQueryRequest(
        message.historyRequestId !== undefined && forwarded ? forwarded.xpath : message.xpath,
        rootNode.root,
        requestOptions,
        {
          skipAppCoordination: true,
          acceptMatch:
            message.nodeId === undefined
              ? undefined
              : (element) => getNodeId(element) === message.nodeId,
          onOwnFocus: (active) => {
            if (forwarded) forwarded.ownFocus = active;
          },
        },
      );
      if (forwarded) forwarded.delegation = localRequest;
      delegatedRequests.set(message.requestId, localRequest);
      localRequest.promise.then((status) => {
        if (forwarded?.delegation === localRequest) forwarded.delegation = undefined;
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
      // Don't acknowledge a nested cancellation until it has reached the next hop.
      delegatedRequests.get(message.requestId)?.cancelAfterDelegatedFocusSettles(250);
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
  win.document.addEventListener("focusin", onInteraction, true);
  win.document.addEventListener("mousedown", onInteraction, true);
  const unsubscribe = rootNode.root.subscribe(scheduleTreeState);
  // DOM attachment can change without registration changes. Keep unavailable nodes
  // in the snapshot so native XPath positions still match the child document.
  const observer = new win.MutationObserver(() => {
    if (treeStateScheduled) return;
    for (const [element, unavailable] of availability) {
      if (isUnavailable(element) !== unavailable) {
        scheduleTreeState();
        break;
      }
    }
  });
  if (hasParent) observer.observe(win.document, { childList: true, subtree: true });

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
      win.document.removeEventListener("focusin", onInteraction, true);
      win.document.removeEventListener("mousedown", onInteraction, true);
      unsubscribe();
      observer.disconnect();
      availability.clear();
      unavailableTargets.clear();
      clearTimeout(availabilityTimeout);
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

export function serializeFoQueryTree(xmlElement: Types.FoQueryXmlElement): SerializedFoQueryNode {
  return serializeTree(xmlElement);
}

const nodeIds = new WeakMap<Types.FoQueryXmlElement, string>();
const nodeIdPrefix = randomIdPart();
let nodeIdCounter = 0;

function getNodeId(element: Types.FoQueryXmlElement): string {
  // Imports recreate XML elements on every snapshot. Preserve the nested identity,
  // scoped to its iframe so siblings with independent counters remain distinct.
  const remote = element.foQueryRemoteFrameRef;
  if (remote?.nodeId !== undefined)
    return `${getNodeId(remote.iframeParentNode.xmlElement)}:${remote.nodeId}`;
  let id = nodeIds.get(element);
  if (!id) {
    id = `${nodeIdPrefix}-${++nodeIdCounter}`;
    nodeIds.set(element, id);
  }
  return id;
}

function isUnavailable(element: Types.FoQueryXmlElement): boolean {
  const leaf = element.foQueryLeafNode;
  const remote = element.foQueryRemoteFrameRef;
  if (!leaf && !remote) return false;
  const frame = remote?.iframeElement.deref();
  const target = frame ?? leaf?.element;
  if (!target?.isConnected || (remote && (remote.unavailable || !frame?.contentWindow)))
    return true;
  const root = rootForDocument(element.ownerDocument);
  return !!root && target.ownerDocument !== root.window.document;
}

function serializeTree(
  xmlElement: Types.FoQueryXmlElement,
  onSerializeElement?: FoQueryChildFrameHooks["onSerializeElement"],
): SerializedFoQueryNode {
  const type = xmlElement.getAttribute("type") === "leaf" ? "leaf" : "parent";
  const lastFocusedAttr = xmlElement.getAttribute("lastFocused");
  const lastFocused = lastFocusedAttr === null ? undefined : Number(lastFocusedAttr);

  const snapshot: SerializedFoQueryNode = {
    type,
    name: xmlElement.tagName,
    nodeId: getNodeId(xmlElement),
    lastFocused: Number.isFinite(lastFocused) ? lastFocused : undefined,
    iframe: xmlElement.getAttribute("foquery-iframe") === "true",
    unavailable: isUnavailable(xmlElement) || undefined,
    children: Array.from(xmlElement.children).map((child) =>
      serializeTree(child as Types.FoQueryXmlElement, onSerializeElement),
    ),
  };
  onSerializeElement?.(xmlElement, snapshot);
  return snapshot;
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
      for (const field of ["historyRequestId", "originRequestId", "nodeId"]) {
        if (fields[field] !== undefined && typeof fields[field] !== "string") return undefined;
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
  #resolve: ((status: Types.RequestStatus) => void) | undefined;
  #onCancel?: () => void;

  public readonly requestId = createRequestId();
  public readonly promise: Promise<Types.RequestStatus>;
  public readonly diagnostics = undefined;
  public status: Types.RequestStatus = RequestStatus.Waiting;
  public cancelReason: Types.CancelReason | undefined;
  public delegation?: FoQueryRequest;
  public ownFocus = false;

  constructor(
    public readonly xpath: string,
    onCancel?: () => void,
    readonly route?: FrameRequestOptions[typeof requestRoute],
  ) {
    this.#onCancel = onCancel;
    this.promise = new Promise((resolve) => {
      this.#resolve = resolve;
    });
  }

  public complete(status: Types.RequestStatus, cancelReason?: Types.CancelReason): boolean {
    if (!this.#resolve) return false;
    this.status = status;
    if (status === RequestStatus.Canceled) this.cancelReason = cancelReason;
    this.#resolve(status);
    this.#resolve = undefined;
    this.#onCancel = undefined;
    return true;
  }

  public withdraw(): void {
    const cancel = this.#onCancel;
    this.#onCancel = undefined;
    cancel?.();
  }

  /** Cancels locally and tells the other frame to stop working on the request. */
  public cancel(reason?: Types.CancelReason): void {
    this.withdraw();
    this.complete(RequestStatus.Canceled, reason);
  }
}
