/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
export type CheckCallback = (element: HTMLElement) => boolean;

export interface LeafNode {
  names: string[];
  xmlElements: Map<string, FoQueryXmlElement>;
  readonly element: HTMLElement | undefined;
  parent: ParentNode | undefined;
  focus?: () => boolean;
  checkCallbacks: Set<CheckCallback>;
  lastFocused: number | undefined;
}

export interface HistoryOptions {
  historyLimit?: number;
  allowHistoryDuplicates?: boolean;
}

export type History = (
  xpath?: string,
  includeChildren?: boolean,
  descending?: boolean,
  limit?: number,
) => Element[];

export interface ParentNode extends HistoryOptions {
  readonly history: History;
  query(xpath: string): FoQueryXmlElement[];
  requestFocus(xpath: string, options?: RequestFocusOptions): Request;
  name: string;
  xmlElement: FoQueryXmlElement;
  parent: ParentNode | undefined;
  children: Set<ParentNode>;
  leafs: Set<LeafNode>;
  focus?: string;
  arbiter?: (candidates: FoQueryXmlElement[]) => FoQueryXmlElement;
  checkCallbacks: Set<CheckCallback>;
  lastFocused: number | undefined;
  lastFocusedElement?: WeakRef<Element>;
  /** @internal Supplied by the optional iframe entry point, not the core runtime. */
  createFrameDelegation?: typeof import("./iframe-delegation.js").createFrameDelegation;
  iframeDelegateFocus?: (
    xpath: string,
    options?: RequestFocusOptions,
    nodeId?: string,
  ) => DelegatedRequest;
}

export interface RootNode extends ParentNode {
  window: Window & typeof globalThis;
  xmlDoc: Document;
  subscribe: (
    callback: (parentOrLeaf: ParentNode | LeafNode, removed?: boolean) => void,
  ) => () => void;
  notify: (parentOrLeaf: ParentNode | LeafNode, removed?: boolean) => void;
  arbiter?: (candidates: FoQueryXmlElement[]) => FoQueryXmlElement;
}

export interface FoQueryXmlElement extends Element {
  foQueryParentNode?: ParentNode;
  foQueryIFrameParentNode?: ParentNode;
  foQueryRemoteFrameRef?: RemoteFrameRef;
  foQueryLeafNode?: LeafNode;
}

export interface RemoteFrameRef {
  unavailable?: boolean;
  iframeParentNode: ParentNode;
  iframeElement: WeakRef<HTMLIFrameElement>;
  frameId: string;
  targetOrigin: string;
  childXPath: string;
  nodeId?: string;
  leaf: boolean;
  lastFocused: number | undefined;
}

export interface RequestFocusOptions {
  timeout?: number;
  focusOptions?: FocusOptions;
}

export interface FoQueryParentNode {
  readonly node: ParentNode;
  readonly history: History;
  readonly xmlElement: Element;
  bindRegion(region: Element | ((target: Node) => boolean)): () => void;
  appendParent(child: FoQueryParentNode): void;
  appendLeaf(leaf: FoQueryLeafNode, element: HTMLElement): void;
  query(xpath: string): FoQueryXmlElement[];
  requestFocus(xpath: string, options?: RequestFocusOptions): Request;
  registerCheck(callback: CheckCallback): () => void;
  rename(name: string): void;
  remove(): void;
}

export interface FoQueryLeafNode {
  readonly leaf: LeafNode;
  readonly onFocusIn: () => void;
  registerCheck(callback: CheckCallback): () => void;
  rename(names: readonly string[]): void;
  remove(): void;
}

export interface FoQueryRootNode {
  readonly root: RootNode;
  readonly history: History;
  dispose(): void;
  getParentForElement(target: EventTarget | null): ParentNode | undefined;
  appendParent(child: FoQueryParentNode): void;
  appendLeaf(leaf: FoQueryLeafNode, element: HTMLElement): void;
  query(xpath: string): FoQueryXmlElement[];
  requestFocus(xpath: string, options?: RequestFocusOptions): Request;
  registerCheck(callback: CheckCallback): () => void;
}

export interface Request {
  readonly xpath: string;
  readonly promise: Promise<RequestStatus>;
  readonly diagnostics: RequestDiagnostics | undefined;
  status: RequestStatus;
  cancel(): void;
}

/** A request forwarded to another frame; `cancelReason` is the other frame's reason. */
export interface DelegatedRequest extends Request {
  readonly cancelReason?: CancelReason;
  /** Ask the child to stop, leaving the result pending until it answers. */
  withdraw?(): void;
}

export type RequestStatus = 1 | 2 | 3 | 4 | 5;

export type CancelReason = "superseded" | "user-click" | "focus-moved" | "api";

export interface RequestDiagnostics {
  startedAt: number;
  resolvedAt: number | undefined;
  cancelReason: CancelReason | undefined;
  xpath: string;
  matchedElements: FoQueryXmlElement[];
  candidates: FoQueryXmlElement[];
  winner: FoQueryXmlElement | undefined;
  events: DiagnosticEvent[];
}

export type DiagnosticEvent =
  | { type: "partial-match"; xpath: string; timestamp: number }
  | { type: "degraded"; xpath: string; timestamp: number }
  | { type: "lost-match"; timestamp: number }
  | { type: "matched-pending-checks"; leafNames: string[]; timestamp: number }
  | { type: "checks-passed"; leafNames: string[]; timestamp: number }
  | { type: "succeeded"; timestamp: number }
  | { type: "canceled"; reason: CancelReason; timestamp: number }
  | { type: "timed-out"; timestamp: number }
  | { type: "no-candidates"; timestamp: number };
