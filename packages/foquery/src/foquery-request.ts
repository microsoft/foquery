/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import * as Types from "./types.js";
import { RequestStatus } from "./consts.js";
import { hasFocusWithin, recordLeafFocus } from "./foquery-leaf-node.js";
import { compareFocusRecency, getFocusOrder, recordFocus } from "./focus-history.js";
import { composedContains, ownership } from "./dom-ownership.js";
import { generateXPathSimplifications } from "./xpath-utils.js";
import { evaluateRequestXPath } from "./xpath-eval.js";
import { reportError } from "./report-error.js";
import type { createFrameDelegation } from "./iframe-delegation.js";

const DELEGATED_FOCUS_HANDOFF_TIMEOUT = 250;
const CHECK_INTERVAL = 50;

interface FoQueryRequestInternalOptions {
  skipAppCoordination?: boolean;
  root?: Types.RootNode;
  acceptMatch?: (element: Types.FoQueryXmlElement) => boolean;
  onOwnFocus?: (active: boolean) => void;
}

class AppFocusCoordinator {
  #activeRequest: FoQueryRequest | undefined;
  #queuedRequest: FoQueryRequest | undefined;

  public enqueue(request: FoQueryRequest): void {
    if (!this.#activeRequest) {
      this.#start(request);
      return;
    }

    if (this.#activeRequest === request) return;

    this.#queuedRequest?.cancel("superseded");
    this.#queuedRequest = request;

    this.#activeRequest.cancelAfterDelegatedFocusSettles(DELEGATED_FOCUS_HANDOFF_TIMEOUT);
  }

  public complete(request: FoQueryRequest): void {
    if (this.#queuedRequest === request) {
      this.#queuedRequest = undefined;
      return;
    }

    if (this.#activeRequest !== request) return;

    this.#activeRequest = undefined;
    const nextRequest = this.#queuedRequest;
    this.#queuedRequest = undefined;
    if (nextRequest) {
      this.#start(nextRequest);
    }
  }

  #start(request: FoQueryRequest): void {
    // A queued request may have been canceled or timed out before its turn.
    if (request.status !== RequestStatus.Waiting) return;

    this.#activeRequest = request;
    request.start();
  }
}

const _appFocusCoordinators = new WeakMap<Window & typeof globalThis, AppFocusCoordinator>();

// Coordination is per window, but a root owns its queued, active and delegated requests.
const pendingByRoot = new WeakMap<Types.RootNode, Set<Types.Request>>();

export function trackRootRequest(root: Types.RootNode, request: Types.Request): () => void {
  let pending = pendingByRoot.get(root);
  if (!pending) {
    pending = new Set();
    pendingByRoot.set(root, pending);
  }
  pending.add(request);
  return () => pending.delete(request);
}

export function cancelRootRequests(root: Types.RootNode): void {
  pendingByRoot.get(root)?.forEach((request) => request.cancel());
}

function getAppFocusCoordinator(root: Types.RootNode): AppFocusCoordinator {
  let coordinator = _appFocusCoordinators.get(root.window);
  if (!coordinator) {
    coordinator = new AppFocusCoordinator();
    _appFocusCoordinators.set(root.window, coordinator);
  }
  return coordinator;
}

export class FoQueryRequest implements Types.Request {
  // The DevTools bridge and extension read this property to identify the owning root.
  private readonly _root: Types.RootNode;
  #contextNode: Types.ParentNode;
  #coordinator: AppFocusCoordinator | undefined;
  #resolve: ((status: Types.RequestStatus, cancelReason?: Types.CancelReason) => void) | undefined;
  #focusSources = new Map<
    Types.FoQueryXmlElement,
    Types.LeafNode | Types.ParentNode | Types.RemoteFrameRef
  >();
  #simplifications: string[][] | undefined;
  #previousPartialDepth = -1;
  #previousPartialPath?: string;
  #acceptMatch?: FoQueryRequestInternalOptions["acceptMatch"];
  #pendingProgressiveFlushTimerId: ReturnType<typeof setTimeout> | undefined;
  #timeoutId: ReturnType<typeof setTimeout> | undefined;
  #unsubscribe: (() => void) | undefined;
  #cancelOnInteraction: (() => void) | undefined;
  #markOwnFocus: (() => void) | undefined;
  #clearOwnFocus: (() => void) | undefined;
  #hasPendingStringFocus = false;
  #waitingForConnection = false;
  #historyMatches = new WeakMap<
    Element,
    { owner: Types.ParentNode; context: Types.ParentNode; xpath: string }
  >();
  #arbiterFallbacks: Types.FoQueryXmlElement[] = [];
  #pollTimerId: ReturnType<typeof setInterval> | undefined;
  #pollFallbacks: Types.FoQueryXmlElement[] | undefined;
  #inCallback = false;
  #rematchTimer: ReturnType<typeof setTimeout> | undefined;
  #focusOptions: FocusOptions | undefined;
  #requestFocusOptions: Types.RequestFocusOptions | undefined;
  #delegation?: ReturnType<typeof createFrameDelegation>;
  #started = false;
  #reportedCallbackErrors = new WeakSet<object>();

  public readonly xpath: string;
  public readonly promise: Promise<Types.RequestStatus>;
  public status: Types.RequestStatus = RequestStatus.Waiting;
  public diagnostics: Types.RequestDiagnostics | undefined;

  constructor(
    xpath: string,
    node: Types.RootNode | Types.ParentNode,
    options?: Types.RequestFocusOptions,
    internalOptions?: FoQueryRequestInternalOptions,
  ) {
    this.xpath = xpath;
    this.#contextNode = node;
    this._root =
      internalOptions?.root ?? ("subscribe" in node ? (node as Types.RootNode) : findRoot(node));
    this.#focusOptions = options?.focusOptions;
    this.#requestFocusOptions = options;
    this.#acceptMatch = internalOptions?.acceptMatch;

    this.promise = new Promise((resolve) => {
      this.#resolve = (status: Types.RequestStatus, cancelReason?: Types.CancelReason) => {
        this.#resolve = undefined;
        this.status = status;
        const now = Date.now();
        if (this.diagnostics) {
          this.diagnostics.resolvedAt = now;
          if (cancelReason) {
            this.diagnostics.cancelReason = cancelReason;
          }
          if (status === RequestStatus.Canceled) {
            this.diagnostics.events.push({
              type: "canceled",
              reason: cancelReason ?? "api",
              timestamp: now,
            });
          } else {
            const type: Types.DiagnosticEvent["type"] =
              status === RequestStatus.Succeeded
                ? "succeeded"
                : status === RequestStatus.TimedOut
                  ? "timed-out"
                  : "no-candidates";
            this.diagnostics.events.push({ type, timestamp: now } as Types.DiagnosticEvent);
          }
        }
        resolve(status);
      };
    });

    const untrack = trackRootRequest(this._root, this);
    this.promise.finally(() => {
      untrack();
      this.#cleanup();
    });

    if (options?.timeout) {
      this.#timeoutId = setTimeout(() => {
        this.#resolve?.(RequestStatus.TimedOut);
      }, options.timeout);
    }

    // A replacement can wait for the previous transaction to finish.
    this.#listenForInteraction(internalOptions?.onOwnFocus);
    if (internalOptions?.skipAppCoordination) {
      this.start();
    } else {
      this.#coordinator = getAppFocusCoordinator(this._root);
      this.#coordinator.enqueue(this);
    }
  }

  public start(): void {
    if (this.#started || !this.#resolve) return;
    this.#started = true;

    this.#unsubscribe = this._root.subscribe(() => {
      this.#matchPath();
    });
    this.#matchPath();
  }

  #listenForInteraction(onOwnFocus?: (active: boolean) => void): void {
    const doc = this._root.window.document;
    let ownFocus = false;
    const cancelHandler = (e: Event) => {
      if (ownFocus) {
        ownFocus = false;
        return;
      }
      // At the document listener, target may be a shadow host rather than the control.
      const path = e.composedPath();
      if (path.some((target) => (target as Element).hasAttribute?.("data-foquery-ignore"))) {
        return;
      }
      if (e.type === "focusin" && this.#delegation?.ownsFocus(path[0] ?? e.target)) {
        return;
      }
      this.#resolve?.(RequestStatus.Canceled, e.type === "focusin" ? "focus-moved" : "user-click");
    };
    this.#markOwnFocus = () => {
      ownFocus = true;
      onOwnFocus?.(true);
    };
    this.#clearOwnFocus = () => {
      ownFocus = false;
      onOwnFocus?.(false);
    };
    doc.addEventListener("focusin", cancelHandler, true);
    doc.addEventListener("mousedown", cancelHandler, true);
    this.#cancelOnInteraction = () => {
      doc.removeEventListener("focusin", cancelHandler, true);
      doc.removeEventListener("mousedown", cancelHandler, true);
    };
  }

  public cancel(reason: Types.CancelReason = "api") {
    this.#resolve?.(RequestStatus.Canceled, reason);
  }

  #cleanup(): void {
    ownership(this._root).historyListeners.delete(this.#historyChanged);
    // The DevTools bridge can retain a completed request until the next request.
    const diagnostics = this.diagnostics;
    if (diagnostics && this.#usesHistory(diagnostics.candidates)) {
      const matches = weakResults(diagnostics.matchedElements);
      const candidates = weakResults(diagnostics.candidates);
      const winner = diagnostics.winner && new WeakRef(diagnostics.winner);
      Object.defineProperties(diagnostics, {
        matchedElements: { get: matches },
        candidates: { get: candidates },
        winner: { get: () => winner?.deref() },
      });
    }
    this.#focusSources.clear();
    this.#acceptMatch = undefined;
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;

    this.#cancelOnInteraction?.();
    this.#cancelOnInteraction = undefined;
    this.#markOwnFocus = undefined;
    this.#clearOwnFocus = undefined;
    this.#delegation?.dispose();
    this.#delegation = undefined;
    this.#stopPolling();
    clearTimeout(this.#rematchTimer);

    if (this.#timeoutId !== undefined) {
      clearTimeout(this.#timeoutId);
      this.#timeoutId = undefined;
    }

    clearTimeout(this.#pendingProgressiveFlushTimerId);

    this.#coordinator?.complete(this);
  }

  #query(xpath: string, contextNode: Types.ParentNode): Types.FoQueryXmlElement[] {
    if (/^\s*history\s*\(/.test(xpath)) {
      ownership(this._root).historyListeners.add(this.#historyChanged);
    }
    return evaluateRequestXPath(this._root.xmlDoc, contextNode.xmlElement, xpath, () => {
      this.#waitingForConnection = true;
    });
  }

  #historyChanged = () => this.#matchPath();

  #matchPath(polling = false): void {
    // Cleanup runs asynchronously after resolution; ignore tree changes in between.
    if (!this.#resolve || this.#delegation?.superseded) return;

    // A callback can modify the tree synchronously. Invalidate the old candidates, but
    // don't re-enter the callback or spin on repeated mutations.
    if (this.#inCallback) {
      this.#rematchTimer ??= setTimeout(() => this.#matchPath(), CHECK_INTERVAL);
      return;
    }
    clearTimeout(this.#rematchTimer);
    this.#rematchTimer = undefined;

    this.#focusSources.clear();
    this.#pollFallbacks = undefined;

    this.#waitingForConnection = false;
    const matches = this.#query(this.xpath, this.#contextNode);
    const matchedElements = this.#acceptMatch ? matches.filter(this.#acceptMatch) : matches;
    this.#hasPendingStringFocus = false;
    const candidates = this.#collectCandidates(matchedElements);

    const winner = this.#arbitrate(this._root, candidates);
    for (const fallback of this.#arbiterFallbacks) candidates.push(fallback);
    this.#arbiterFallbacks.length = 0;
    this.#delegation?.reconcile(winner?.foQueryRemoteFrameRef);

    if (!this.diagnostics) {
      this.diagnostics = {
        startedAt: Date.now(),
        resolvedAt: undefined,
        cancelReason: undefined,
        xpath: this.xpath,
        matchedElements,
        candidates,
        winner,
        events: [],
      };
    } else {
      this.diagnostics.matchedElements = matchedElements;
      this.diagnostics.candidates = candidates;
      this.diagnostics.winner = winner;
    }

    // Full match — resolve immediately
    if (winner) {
      clearTimeout(this.#pendingProgressiveFlushTimerId);
      this.#pendingProgressiveFlushTimerId = undefined;
      if (!polling && !this.#focusCandidate(winner)) this.#startPolling();
      return;
    }

    this.#stopPolling();
    if (this.#waitingForConnection) {
      // A registered element can reconnect without a tree notification.
      this.#rematchTimer ??= setTimeout(() => this.#matchPath(), CHECK_INTERVAL);
    }

    // No full match, no timeout — resolve NoCandidates if we had matched elements
    // BUT only if no matched parent has a string focus that could produce candidates later
    if (
      matchedElements.length > 0 &&
      candidates.length === 0 &&
      !this.#waitingForConnection &&
      !this.#hasPendingStringFocus &&
      this.#timeoutId === undefined
    ) {
      this.#resolve?.(RequestStatus.NoCandidates);
      return;
    }

    // Only diagnostics need simplified paths. Evaluate them against the settled tree once
    // per burst, without delaying the full match that can actually move focus.
    this.#pendingProgressiveFlushTimerId ??= setTimeout(() => {
      this.#pendingProgressiveFlushTimerId = undefined;
      this.#flushProgressiveMatch();
    }, 25);
  }

  #flushProgressiveMatch(): void {
    if (!this.#resolve || !this.diagnostics) return;

    this.#simplifications ??= generateXPathSimplifications(this.xpath);
    let bestDepth = -1;
    let bestXpath = "";

    for (const chain of this.#simplifications) {
      for (let depth = 0; depth < chain.length && (bestDepth < 0 || depth < bestDepth); depth++) {
        const xpath = chain[depth];
        const results =
          xpath === this.xpath
            ? this.diagnostics.matchedElements
            : evaluateRequestXPath(this._root.xmlDoc, this.#contextNode.xmlElement, xpath);
        if (results.length) {
          bestDepth = depth;
          bestXpath = xpath;
          break;
        }
      }
    }

    const now = Date.now();

    if (bestDepth >= 0) {
      if (bestDepth > this.#previousPartialDepth && this.#previousPartialDepth >= 0) {
        this.diagnostics.events.push({
          type: "degraded",
          xpath: bestXpath,
          timestamp: now,
        });
      } else if (
        bestDepth !== this.#previousPartialDepth ||
        bestXpath !== this.#previousPartialPath
      ) {
        this.diagnostics.events.push({
          type: "partial-match",
          xpath: bestXpath,
          timestamp: now,
        });
      }
      this.#previousPartialDepth = bestDepth;
      this.#previousPartialPath = bestXpath;
      // An unindexed partial can disappear without a tree or focus event.
      if (bestDepth > 0 && /^\s*history\s*\(/.test(bestXpath)) {
        this.#rematchTimer ??= setTimeout(() => this.#matchPath(), CHECK_INTERVAL);
      }
    } else if (this.#previousPartialDepth >= 0) {
      this.diagnostics.events.push({
        type: "lost-match",
        timestamp: now,
      });
      this.#previousPartialDepth = -1;
    }
  }

  #usesHistory(elements: Types.FoQueryXmlElement[]): boolean {
    return elements.some((element) => element.ownerDocument !== this._root.xmlDoc);
  }

  #sortByLastFocused(candidates: Types.FoQueryXmlElement[]): void {
    candidates.sort((a, b) =>
      compareFocusRecency(this.#focusSources.get(b)!, this.#focusSources.get(a)!),
    );
  }

  #collectCandidates(
    elements: Types.FoQueryXmlElement[],
    fallbackParent?: Types.ParentNode,
    visitedParents: Set<Types.ParentNode> = new Set(),
  ): Types.FoQueryXmlElement[] {
    const candidates: Types.FoQueryXmlElement[] = [];

    for (const xmlElement of elements) {
      if (xmlElement.ownerDocument !== this._root.xmlDoc) {
        const owner = ownership(this._root).find(xmlElement);
        if (owner && typeof (xmlElement as HTMLElement).focus === "function") {
          this.#historyMatches.set(xmlElement, {
            owner,
            context: fallbackParent ?? this.#contextNode,
            xpath: fallbackParent?.focus ?? this.xpath,
          });
          this.#focusSources.set(xmlElement, fallbackParent ?? owner);
          candidates.push(xmlElement);
        }
        continue;
      }
      const target = xmlElement.foQueryLeafNode ?? xmlElement.foQueryRemoteFrameRef;
      if (target) {
        if ("iframeElement" in target) {
          // A request can start before the first iframe is mounted.
          this.#delegation ??= target.iframeParentNode.createFrameDelegation?.(
            this.#requestFocusOptions,
            (status, reason) => this.#resolve?.(status, reason),
            () => this.#matchPath(),
          );
          if (!this.#delegation?.isCandidate(target)) continue;
        }
        this.#focusSources.set(
          xmlElement,
          target.lastFocused === undefined && fallbackParent ? fallbackParent : target,
        );
        candidates.push(xmlElement);
      } else if (xmlElement.foQueryParentNode) {
        const parentNode = xmlElement.foQueryParentNode;

        if (parentNode.focus === undefined) continue;

        // A focus xpath that (directly or transitively) selects the same parent
        // would otherwise recurse forever.
        if (visitedParents.has(parentNode)) continue;
        visitedParents.add(parentNode);

        const subCandidates = this.#collectCandidates(
          this.#query(parentNode.focus, parentNode),
          parentNode,
          visitedParents,
        );

        visitedParents.delete(parentNode);

        if (subCandidates.length === 0) {
          // String focus didn't match yet — children may mount later
          this.#hasPendingStringFocus = true;
        } else if (subCandidates.length > 1 && parentNode.arbiter) {
          candidates.push(this.#parentChoice(parentNode, subCandidates));
        } else {
          for (const c of subCandidates) candidates.push(c);
        }
      }
    }

    // Keep each history expression's explicit order, but rank sibling groups.
    if (!this.#usesHistory(elements)) this.#sortByLastFocused(candidates);
    return candidates;
  }

  // Only the preferred child competes in the outer arbitration. Keep the rest for polling.
  #parentChoice(parent: Types.ParentNode, candidates: Types.FoQueryXmlElement[]) {
    const preferred = this.#arbitrate(parent, candidates);
    for (const other of candidates) {
      if (other !== preferred) this.#arbiterFallbacks.push(other);
    }
    return preferred;
  }

  #focusRegisteredLeaf(leaf: Types.LeafNode): boolean {
    const el = leaf.element;
    if (!el?.isConnected || el.ownerDocument !== this._root.window.document) return false;
    const previousFocus = getFocusOrder(leaf);
    const alreadyFocused = hasFocusWithin(el);
    if (!this.#passesAllChecks(leaf, el) || !this.#tryFocusLeaf(leaf, el)) return false;
    // Background documents can change activeElement without a focusin event.
    if (
      !alreadyFocused &&
      leaf.parent &&
      getFocusOrder(leaf) === previousFocus &&
      hasFocusWithin(el)
    ) {
      recordLeafFocus(leaf, this._root);
    }
    return true;
  }

  /** Returns true when focus succeeded or was handed off to a frame. */
  #focusCandidate(xmlElement: Types.FoQueryXmlElement, polling = false): boolean {
    if (this.#delegation?.superseded) return false;
    const remote = xmlElement.foQueryRemoteFrameRef;
    const leaf = xmlElement.foQueryLeafNode;
    let ready: boolean;
    if (xmlElement.ownerDocument !== this._root.xmlDoc) {
      ready = this.#focusHistoryTarget(xmlElement as HTMLElement);
    } else if (remote) {
      const frame = remote.iframeElement.deref();
      ready = !!frame?.isConnected && this.#passesAllChecks(remote.iframeParentNode, frame);
      if (!ready || this.#rematchTimer !== undefined) this.#delegation?.reconcile(undefined);
    } else if (leaf) {
      ready = this.#focusRegisteredLeaf(leaf);
    } else {
      return false;
    }

    if (!this.#resolve || !this.diagnostics) return false;
    if (!ready) {
      if (this.#rematchTimer === undefined) this.#recordPendingCheck(xmlElement);
      return false;
    }
    if (remote && this.#rematchTimer !== undefined) return false;

    this.#stopPolling();
    if (polling) {
      this.diagnostics.winner = xmlElement;
      this.diagnostics.events.push({
        type: "checks-passed",
        leafNames: leaf?.names ?? [xmlElement.tagName],
        timestamp: Date.now(),
      });
    }
    if (remote) {
      if (this.#previousPartialDepth < 0) this.#previousPartialDepth = 0;
      this.#delegation!.focus(remote);
    } else {
      this.#resolve(RequestStatus.Succeeded);
    }
    return true;
  }

  #focusHistoryTarget(el: HTMLElement): boolean {
    const bindings = ownership(this._root);
    const match = this.#historyMatches.get(el);
    if (!match) return false;
    const { owner, context, xpath } = match;
    const current = () => bindings.find(el) === owner && this.#query(xpath, context).includes(el);
    if (!el.isConnected || !current()) return false;
    // Honor registered checks and focus overrides, but restore a focused descendant itself.
    let leaf: Types.LeafNode | undefined;
    for (const candidate of owner.leafs) {
      const container = candidate.element;
      if (
        container &&
        composedContains(container, el) &&
        (!leaf || composedContains(leaf.element, container))
      ) {
        leaf = candidate;
      }
    }
    const previousFocus = getFocusOrder(owner);
    if (!this.#passesAllChecks(leaf ?? owner, el, current)) return false;
    const exact = leaf?.element === el ? leaf : undefined;
    const alreadyFocused = hasFocusWithin(el);
    if (!this.#tryFocusLeaf(exact, el, current)) return false;
    if (!alreadyFocused && getFocusOrder(owner) === previousFocus && hasFocusWithin(el)) {
      if (exact) recordLeafFocus(exact, this._root);
      else {
        recordFocus(owner, el);
        bindings.remember(owner, el);
      }
    }
    return true;
  }

  #passesAllChecks(
    node: Types.LeafNode | Types.ParentNode,
    el: HTMLElement,
    currentMatch?: () => boolean,
  ): boolean {
    for (let current: typeof node | undefined = node; current; current = current.parent) {
      const checks = current.checkCallbacks;
      if (!checks.size) continue;
      // A check can unregister and register itself without extending this iteration.
      for (const cb of [...checks]) {
        if (!checks.has(cb)) continue;
        if (
          !this.#runCheck(cb, el) ||
          !el.isConnected ||
          el.ownerDocument !== this._root.window.document ||
          (currentMatch && !currentMatch())
        )
          return false;
      }
    }
    return true;
  }

  #runCheck(cb: Types.CheckCallback, el: HTMLElement): boolean {
    // A check that throws can't vouch for the element: it fails, and polling keeps retrying.
    return this.#callUserCallback(cb, false, () => cb(el));
  }

  #arbitrate(
    parent: Types.ParentNode,
    candidates: Types.FoQueryXmlElement[],
  ): Types.FoQueryXmlElement {
    const arbiter = parent.arbiter;
    if (!arbiter || candidates.length < 2) return candidates[0];
    // Keep the original ranking for polling even if the arbiter sorts or splices its input.
    const choice = this.#callUserCallback(arbiter, candidates[0], () =>
      arbiter.call(parent, candidates.slice()),
    );
    return candidates.includes(choice) ? choice : candidates[0];
  }

  /**
   * User callbacks run inside tree notifications, polling timers and requestFocus() itself.
   * A throw would leave the request half-evaluated (or, from the constructor, registered but
   * unreachable), so it is reported once per callback and the fallback is used instead.
   */
  #callUserCallback<T>(callback: object, fallback: T, call: () => T): T {
    if (!this.#resolve || this.#rematchTimer !== undefined) return fallback;
    this.#inCallback = true;
    try {
      return call();
    } catch (error) {
      if (!this.#reportedCallbackErrors.has(callback)) {
        this.#reportedCallbackErrors.add(callback);
        reportError(this._root.window, error);
      }
      return fallback;
    } finally {
      this.#inCallback = false;
    }
  }

  /** Failed focus attempts are retried like failing checks. */
  #tryFocusLeaf(
    leaf: Types.LeafNode | undefined,
    el: HTMLElement,
    currentMatch?: () => boolean,
  ): boolean {
    if (!this.#resolve || !el.isConnected || el.ownerDocument !== this._root.window.document)
      return false;
    try {
      if (leaf?.focus) {
        // Mark own focus before the callback so that any .focus() call inside
        // the callback (on a child element) is recognized as ours and doesn't
        // trigger a "focus-moved" cancellation.
        this.#markOwnFocus?.();
        const focus = leaf.focus;
        if (this.#callUserCallback(focus, false, () => focus.call(leaf))) return true;
        // A callback can cancel this request or start a superseding one.
        if (
          !this.#resolve ||
          !el.isConnected ||
          el.ownerDocument !== this._root.window.document ||
          (currentMatch && !currentMatch())
        )
          return false;
      }
      this.#markOwnFocus?.();
      return this.#callUserCallback(el.focus, false, () => {
        el.focus(this.#focusOptions);
        return hasFocusWithin(el);
      });
    } finally {
      // Focus events fire synchronously; a mark left without one would swallow the user's
      // next interaction.
      this.#clearOwnFocus?.();
    }
  }

  public isAwaitingDelegatedFocusResult(): boolean {
    return this.#delegation?.waiting ?? false;
  }

  public cancelAfterDelegatedFocusSettles(timeoutMs: number): void {
    if (this.#delegation?.waiting) this.#delegation.supersede(timeoutMs);
    else this.cancel("superseded");
  }

  #startPolling(): void {
    // Rematches replace diagnostics in place. Keep the original deadline even under
    // continuous tree churn so a blocked winner can't starve the other candidates.
    if (!this.#resolve || this.#rematchTimer !== undefined || this.#pollTimerId !== undefined)
      return;

    this.#pollTimerId = setInterval(() => {
      if (!this.#resolve || !this.diagnostics) {
        this.#stopPolling();
        return;
      }

      if (this.#rematchTimer !== undefined) return;
      // Even a still-connected visit can change position when an earlier visit disappears.
      if (
        this.#waitingForConnection ||
        ownership(this._root).historyListeners.has(this.#historyChanged)
      ) {
        this.#matchPath(true);
      }
      const { winner, candidates } = this.diagnostics;
      if (!winner || !this.#resolve || this.#rematchTimer !== undefined) return;
      if (this.#focusCandidate(winner, true)) return;
      if (!this.#resolve || this.#rematchTimer !== undefined) return;
      // Preserve every XPath match in diagnostics, but try each endpoint only once per
      // tick. Aliases and converging parent focus paths can resolve to the same leaf.
      if (!this.#pollFallbacks) {
        const seen = new Set([winner.foQueryLeafNode ?? winner]);
        this.#pollFallbacks = candidates.filter((candidate) => {
          const endpoint = candidate.foQueryLeafNode ?? candidate;
          if (seen.has(endpoint)) return false;
          seen.add(endpoint);
          return true;
        });
      }
      for (const candidate of this.#pollFallbacks) {
        if (!this.#resolve || this.#rematchTimer !== undefined) return;
        if (this.#focusCandidate(candidate, true)) return;
      }
    }, CHECK_INTERVAL);
  }

  // Keyed by names so that leaves re-created by tree mutations aren't reported again.
  #pendingCheckKeys = new Set<string>();

  #recordPendingCheck(xmlEl: Types.FoQueryXmlElement): void {
    const leaf = xmlEl.foQueryLeafNode;
    const remote = xmlEl.foQueryRemoteFrameRef;
    const key = remote
      ? `${remote.frameId}:${remote.childXPath}`
      : (leaf?.names.join(",") ?? xmlEl.tagName);
    if (this.#pendingCheckKeys.has(key)) return;
    this.#pendingCheckKeys.add(key);
    this.diagnostics!.events.push({
      type: "matched-pending-checks",
      leafNames: leaf?.names ?? [xmlEl.tagName],
      timestamp: Date.now(),
    });
  }

  #stopPolling(): void {
    this.#pollFallbacks = undefined;
    if (this.#pollTimerId !== undefined) {
      clearInterval(this.#pollTimerId);
      this.#pollTimerId = undefined;
    }
  }
}

function weakResults(elements: Types.FoQueryXmlElement[]) {
  const refs = elements.map((element) => new WeakRef(element));
  return () => refs.flatMap((ref) => ref.deref() ?? []);
}

function findRoot(node: Types.ParentNode): Types.RootNode {
  let current = node;
  while (current.parent) {
    current = current.parent;
  }
  return current as Types.RootNode;
}
