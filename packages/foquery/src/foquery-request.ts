/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import * as Types from "./types.js";
import { RequestStatus } from "./consts.js";
import { hasFocusWithin, recordLeafFocus } from "./foquery-leaf-node.js";
import { compareFocusRecency, getFocusOrder, recordFocus } from "./focus-history.js";
import { ownership } from "./dom-ownership.js";
import { generateXPathSimplifications } from "./xpath-utils.js";
import { evaluateXPath } from "./xpath-eval.js";
import { reportError } from "./report-error.js";

const DELEGATED_FOCUS_HANDOFF_TIMEOUT = 250;
const CHECK_INTERVAL = 50;

interface FoQueryRequestInternalOptions {
  skipAppCoordination?: boolean;
  root?: Types.RootNode;
}

class AppFocusCoordinator {
  private _activeRequest: FoQueryRequest | undefined;
  private _queuedRequest: FoQueryRequest | undefined;

  public enqueue(request: FoQueryRequest): void {
    if (!this._activeRequest) {
      this._start(request);
      return;
    }

    if (this._activeRequest === request) return;

    this._queuedRequest?.cancel("superseded");
    this._queuedRequest = request;

    if (this._activeRequest.isAwaitingDelegatedFocusResult()) {
      this._activeRequest.cancelAfterDelegatedFocusSettles(DELEGATED_FOCUS_HANDOFF_TIMEOUT);
      return;
    }

    this._activeRequest.cancel("superseded");
  }

  public complete(request: FoQueryRequest): void {
    if (this._queuedRequest === request) {
      this._queuedRequest = undefined;
      return;
    }

    if (this._activeRequest !== request) return;

    this._activeRequest = undefined;
    const nextRequest = this._queuedRequest;
    this._queuedRequest = undefined;
    if (nextRequest) {
      this._start(nextRequest);
    }
  }

  private _start(request: FoQueryRequest): void {
    // A queued request may have been canceled or timed out before its turn.
    if (request.status !== RequestStatus.Waiting) return;

    this._activeRequest = request;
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
  private _root: Types.RootNode;
  private _contextNode: Types.ParentNode;
  private _coordinator: AppFocusCoordinator | undefined;
  private _resolve:
    ((status: Types.RequestStatus, cancelReason?: Types.CancelReason) => void) | undefined;
  private _focusSources = new Map<
    Types.XmlElement,
    Types.LeafNode | Types.ParentNode | Types.RemoteFrameRef
  >();
  private _simplifications: string[][] | undefined;
  private _previousPartialDepth = -1;
  private _pendingProgressiveFlushTimerId: ReturnType<typeof setTimeout> | undefined;
  private _timeoutId: ReturnType<typeof setTimeout> | undefined;
  private _unsubscribe: (() => void) | undefined;
  private _cancelOnInteraction: (() => void) | undefined;
  private _markOwnFocus: (() => void) | undefined;
  private _clearOwnFocus: (() => void) | undefined;
  private _hasPendingStringFocus = false;
  private _pollTimerId: ReturnType<typeof setInterval> | undefined;
  private _pollFallbacks: Types.XmlElement[] | undefined;
  private _inCallback = false;
  private _rematchTimer: ReturnType<typeof setTimeout> | undefined;
  private _focusOptions: FocusOptions | undefined;
  private _requestFocusOptions: Types.RequestFocusOptions | undefined;
  private _delegatedRequest: Types.DelegatedRequest | undefined;
  // Remote targets whose frame found nothing to focus. Snapshot imports create new refs, so a
  // target is retried once its frame reports a new tree.
  private _exhaustedRemotes = new WeakSet<Types.RemoteFrameRef>();
  private _delegatedRemote:
    | Pick<Types.RemoteFrameRef, "iframeParentNode" | "iframeElement" | "frameId" | "childXPath">
    | undefined;
  private _delegatedFocusSupersedeRequested = false;
  private _delegatedFocusHandoffTimeoutId: ReturnType<typeof setTimeout> | undefined;
  private _started = false;
  private _reportedCallbackErrors = new WeakSet<object>();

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
    this._contextNode = node;
    this._root =
      internalOptions?.root ?? ("subscribe" in node ? (node as Types.RootNode) : findRoot(node));
    this._focusOptions = options?.focusOptions;
    this._requestFocusOptions = options;

    this.promise = new Promise((resolve) => {
      this._resolve = (status: Types.RequestStatus, cancelReason?: Types.CancelReason) => {
        delete this._resolve;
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
      this._cleanup();
    });

    if (options?.timeout) {
      this._timeoutId = setTimeout(() => {
        this._resolve?.(RequestStatus.TimedOut);
      }, options.timeout);
    }

    if (internalOptions?.skipAppCoordination) {
      this.start();
    } else {
      this._coordinator = getAppFocusCoordinator(this._root);
      this._coordinator.enqueue(this);
    }
  }

  public start(): void {
    if (this._started || !this._resolve) return;
    this._started = true;

    this._unsubscribe = this._root.subscribe(() => {
      this._matchPath();
    });

    // Cancel on user interaction (click or focus movement not caused by this request)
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
      if (e.type === "focusin" && this._isDelegatedFrameElement(path[0] ?? e.target)) {
        return;
      }
      this._resolve?.(RequestStatus.Canceled, e.type === "focusin" ? "focus-moved" : "user-click");
    };
    this._markOwnFocus = () => {
      ownFocus = true;
    };
    this._clearOwnFocus = () => {
      ownFocus = false;
    };
    doc.addEventListener("focusin", cancelHandler, true);
    doc.addEventListener("mousedown", cancelHandler, true);
    this._cancelOnInteraction = () => {
      doc.removeEventListener("focusin", cancelHandler, true);
      doc.removeEventListener("mousedown", cancelHandler, true);
    };

    this._matchPath();
  }

  public cancel(reason: Types.CancelReason = "api") {
    this._resolve?.(RequestStatus.Canceled, reason);
  }

  private _cleanup(): void {
    this._focusSources.clear();
    this._unsubscribe?.();
    this._unsubscribe = undefined;

    this._cancelOnInteraction?.();
    this._cancelOnInteraction = undefined;
    this._markOwnFocus = undefined;
    this._clearOwnFocus = undefined;
    this._delegatedFocusSupersedeRequested = false;
    this._delegatedRequest?.cancel();
    this._delegatedRequest = undefined;
    this._delegatedRemote = undefined;
    this._stopPolling();
    clearTimeout(this._rematchTimer);

    if (this._timeoutId !== undefined) {
      clearTimeout(this._timeoutId);
      this._timeoutId = undefined;
    }

    if (this._delegatedFocusHandoffTimeoutId !== undefined) {
      clearTimeout(this._delegatedFocusHandoffTimeoutId);
      this._delegatedFocusHandoffTimeoutId = undefined;
    }

    clearTimeout(this._pendingProgressiveFlushTimerId);

    this._coordinator?.complete(this);
  }

  private _query(xpath: string, contextNode: Types.ParentNode): Types.XmlElement[] {
    return evaluateXPath(this._root.xmlDoc, contextNode.xmlElement, xpath);
  }

  private _matchPath(): void {
    // Cleanup runs asynchronously after resolution; ignore tree changes in between.
    if (!this._resolve) return;

    // A callback can modify the tree synchronously. Invalidate the old candidates, but
    // don't re-enter the callback or spin on repeated mutations.
    if (this._inCallback) {
      this._rematchTimer ??= setTimeout(() => this._matchPath(), CHECK_INTERVAL);
      return;
    }
    clearTimeout(this._rematchTimer);
    this._rematchTimer = undefined;

    this._focusSources.clear();
    this._pollFallbacks = undefined;

    const matchedElements = this._query(this.xpath, this._contextNode);
    this._hasPendingStringFocus = false;
    const candidates = this._collectCandidates(matchedElements);

    this._sortByLastFocused(candidates);

    const winner = this._arbitrate(this._root, candidates);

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
      clearTimeout(this._pendingProgressiveFlushTimerId);
      this._pendingProgressiveFlushTimerId = undefined;
      if (!this._focusCandidate(winner)) this._startPolling();
      return;
    }

    this._stopPolling();

    // No full match, no timeout — resolve NoCandidates if we had matched elements
    // BUT only if no matched parent has a string focus that could produce candidates later
    if (
      matchedElements.length > 0 &&
      candidates.length === 0 &&
      !this._hasPendingStringFocus &&
      this._timeoutId === undefined
    ) {
      this._resolve?.(RequestStatus.NoCandidates);
      return;
    }

    // Only diagnostics need simplified paths. Evaluate them against the settled tree once
    // per burst, without delaying the full match that can actually move focus.
    this._pendingProgressiveFlushTimerId ??= setTimeout(() => {
      this._pendingProgressiveFlushTimerId = undefined;
      this._flushProgressiveMatch();
    }, 25);
  }

  private _flushProgressiveMatch(): void {
    if (!this._resolve || !this.diagnostics) return;

    this._simplifications ??= generateXPathSimplifications(this.xpath);
    let bestDepth = -1;
    let bestXpath = "";

    for (const chain of this._simplifications) {
      for (let depth = 0; depth < chain.length && (bestDepth < 0 || depth < bestDepth); depth++) {
        const xpath = chain[depth];
        const results =
          xpath === this.xpath
            ? this.diagnostics.matchedElements
            : this._query(xpath, this._contextNode);
        if (results.length) {
          bestDepth = depth;
          bestXpath = xpath;
          break;
        }
      }
    }

    const now = Date.now();

    if (bestDepth >= 0) {
      if (bestDepth > this._previousPartialDepth && this._previousPartialDepth >= 0) {
        this.diagnostics.events.push({
          type: "degraded",
          xpath: bestXpath,
          timestamp: now,
        });
      } else if (bestDepth !== this._previousPartialDepth) {
        this.diagnostics.events.push({
          type: "partial-match",
          xpath: bestXpath,
          timestamp: now,
        });
      }
      this._previousPartialDepth = bestDepth;
    } else if (this._previousPartialDepth >= 0) {
      this.diagnostics.events.push({
        type: "lost-match",
        timestamp: now,
      });
      this._previousPartialDepth = -1;
    }
  }

  private _sortByLastFocused(candidates: Types.XmlElement[]): void {
    // History already carries an explicit visit order, not the owners' recency.
    if (candidates.some((element) => element.ownerDocument !== this._root.xmlDoc)) return;
    candidates.sort((a, b) =>
      compareFocusRecency(this._focusSources.get(b)!, this._focusSources.get(a)!),
    );
  }

  private _collectCandidates(
    elements: Types.XmlElement[],
    fallbackParent?: Types.ParentNode,
    visitedParents: Set<Types.ParentNode> = new Set(),
  ): Types.XmlElement[] {
    const candidates: Types.XmlElement[] = [];

    for (const xmlElement of elements) {
      if (xmlElement.ownerDocument !== this._root.xmlDoc) {
        const owner = ownership(this._root).find(xmlElement);
        if (owner && typeof (xmlElement as HTMLElement).focus === "function") {
          this._focusSources.set(xmlElement, owner);
          candidates.push(xmlElement);
        }
        continue;
      }
      const target = xmlElement.foQueryLeafNode ?? xmlElement.foQueryRemoteFrameRef;
      if (target) {
        if ("iframeElement" in target) {
          if (!target.iframeElement.deref() || this._exhaustedRemotes.has(target)) continue;
        } else if (!target.element.deref()) continue;
        this._focusSources.set(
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

        const subCandidates = this._collectCandidates(
          this._query(parentNode.focus, parentNode),
          parentNode,
          visitedParents,
        );

        visitedParents.delete(parentNode);

        if (subCandidates.length === 0) {
          // String focus didn't match yet — children may mount later
          this._hasPendingStringFocus = true;
        } else {
          this._sortByLastFocused(subCandidates);

          if (subCandidates.length > 1 && parentNode.arbiter) {
            candidates.push(this._arbitrate(parentNode, subCandidates));
          } else {
            for (const c of subCandidates) {
              candidates.push(c);
            }
          }
        }
      }
    }

    return candidates;
  }

  /** Returns true when focus succeeded or was handed off to a frame. */
  private _focusCandidate(xmlElement: Types.XmlElement, polling = false): boolean {
    const remote = xmlElement.foQueryRemoteFrameRef;
    const leaf = xmlElement.foQueryLeafNode;
    let ready: boolean;
    if (xmlElement.ownerDocument !== this._root.xmlDoc) {
      ready = this._focusHistoryTarget(xmlElement as HTMLElement);
    } else if (remote) {
      const frame = remote.iframeElement.deref();
      if (!frame) return false;
      ready = this._passesAllChecks(remote.iframeParentNode, frame);
    } else if (leaf) {
      const el = leaf.element.deref();
      if (!el) return false;
      const previousFocus = getFocusOrder(leaf);
      ready = this._passesAllChecks(leaf, el) && this._tryFocusLeaf(leaf, el);
      // Background documents can update activeElement without delivering focusin.
      // Record only verified focus, without replaying events to application listeners.
      if (ready && leaf.parent && getFocusOrder(leaf) === previousFocus && hasFocusWithin(el)) {
        recordLeafFocus(leaf, this._root);
      }
    } else {
      return false;
    }

    if (!this._resolve || !this.diagnostics) return false;
    if (!ready) {
      if (this._rematchTimer === undefined) this._recordPendingCheck(xmlElement);
      return false;
    }
    if (remote && this._rematchTimer !== undefined) return false;

    this._stopPolling();
    if (polling) {
      this.diagnostics.winner = xmlElement;
      this.diagnostics.events.push({
        type: "checks-passed",
        leafNames: leaf?.names ?? [xmlElement.tagName],
        timestamp: Date.now(),
      });
    }
    if (remote) this._delegateRemoteFocus(remote);
    else this._resolve(RequestStatus.Succeeded);
    return true;
  }

  private _focusHistoryTarget(el: HTMLElement): boolean {
    const bindings = ownership(this._root);
    const owner = bindings.find(el);
    if (!el.isConnected || !owner || owner !== this._focusSources.get(el)) return false;
    // Honor registered checks and focus overrides, but restore a focused descendant itself.
    let leaf: Types.LeafNode | undefined;
    for (const candidate of owner.leafs) {
      const container = candidate.element.deref();
      if (container?.contains(el) && (!leaf || leaf.element.deref()?.contains(container))) {
        leaf = candidate;
      }
    }
    const previousFocus = getFocusOrder(owner);
    if (!this._passesAllChecks(leaf ?? owner, el)) return false;
    const exact = leaf?.element.deref() === el ? leaf : undefined;
    if (!this._tryFocusLeaf(exact, el)) return false;
    if (getFocusOrder(owner) === previousFocus && hasFocusWithin(el)) {
      if (exact) recordLeafFocus(exact, this._root);
      else {
        recordFocus(owner, el);
        bindings.remember(owner, el);
      }
    }
    return true;
  }

  private _passesAllChecks(node: Types.LeafNode | Types.ParentNode, el: HTMLElement): boolean {
    for (let current: typeof node | undefined = node; current; current = current.parent) {
      const checks = current.checkCallbacks;
      if (!checks.size) continue;
      // A check can unregister and register itself without extending this iteration.
      for (const cb of [...checks]) {
        if (checks.has(cb) && !this._runCheck(cb, el)) return false;
      }
    }
    return true;
  }

  private _runCheck(cb: Types.CheckCallback, el: HTMLElement): boolean {
    // A check that throws can't vouch for the element: it fails, and polling keeps retrying.
    return this._callUserCallback(cb, false, () => cb(el));
  }

  private _arbitrate(parent: Types.ParentNode, candidates: Types.XmlElement[]): Types.XmlElement {
    const arbiter = parent.arbiter;
    if (!arbiter || candidates.length < 2) return candidates[0];
    // Keep the original ranking for polling even if the arbiter sorts or splices its input.
    const choice = this._callUserCallback(arbiter, candidates[0], () =>
      arbiter.call(parent, candidates.slice()),
    );
    return candidates.includes(choice) ? choice : candidates[0];
  }

  /**
   * User callbacks run inside tree notifications, polling timers and requestFocus() itself.
   * A throw would leave the request half-evaluated (or, from the constructor, registered but
   * unreachable), so it is reported once per callback and the fallback is used instead.
   */
  private _callUserCallback<T>(callback: object, fallback: T, call: () => T): T {
    if (!this._resolve || this._rematchTimer !== undefined) return fallback;
    this._inCallback = true;
    try {
      return call();
    } catch (error) {
      if (!this._reportedCallbackErrors.has(callback)) {
        this._reportedCallbackErrors.add(callback);
        reportError(this._root.window, error);
      }
      return fallback;
    } finally {
      this._inCallback = false;
    }
  }

  /** Failed focus attempts are retried like failing checks. */
  private _tryFocusLeaf(leaf: Types.LeafNode | undefined, el: HTMLElement): boolean {
    if (!this._resolve) return false;
    try {
      if (leaf?.focus) {
        // Mark own focus before the callback so that any .focus() call inside
        // the callback (on a child element) is recognized as ours and doesn't
        // trigger a "focus-moved" cancellation.
        this._markOwnFocus?.();
        const focus = leaf.focus;
        if (this._callUserCallback(focus, false, () => focus.call(leaf))) return true;
        // A callback can cancel this request or start a superseding one.
        if (!this._resolve) return false;
      }
      this._markOwnFocus?.();
      return this._callUserCallback(el.focus, false, () => {
        el.focus(this._focusOptions);
        return hasFocusWithin(el);
      });
    } finally {
      // Focus events fire synchronously; a mark left without one would swallow the user's
      // next interaction.
      this._clearOwnFocus?.();
    }
  }

  private _delegateRemoteFocus(remoteRef: Types.RemoteFrameRef): void {
    const delegateFocus = remoteRef.iframeParentNode.iframeDelegateFocus;
    if (!delegateFocus || !this._resolve || this._rematchTimer !== undefined) return;

    if (this._delegatedRequest?.status === RequestStatus.Waiting) {
      // Compared by iframe node identity: two iframes may announce the same frameId.
      const delegated = this._delegatedRemote;
      if (
        delegated &&
        delegated.iframeParentNode === remoteRef.iframeParentNode &&
        delegated.frameId === remoteRef.frameId &&
        delegated.childXPath === remoteRef.childXPath
      ) {
        return;
      }
      this._delegatedRequest.cancel();
    }

    // Focus moves asynchronously in the child; the iframe's focusin is recognized by
    // _isDelegatedFrameElement() instead of the own-focus mark.
    if (this._previousPartialDepth < 0) {
      this._previousPartialDepth = 0;
    }
    const request = delegateFocus(remoteRef.childXPath, this._requestFocusOptions);
    this._delegatedRequest = request;
    this._delegatedRemote = {
      iframeParentNode: remoteRef.iframeParentNode,
      iframeElement: remoteRef.iframeElement,
      frameId: remoteRef.frameId,
      childXPath: remoteRef.childXPath,
    };

    request.promise.then((status) => {
      if (this._delegatedRequest !== request) {
        return;
      }
      this._delegatedRequest = undefined;
      this._delegatedRemote = undefined;
      if (this._delegatedFocusHandoffTimeoutId !== undefined) {
        clearTimeout(this._delegatedFocusHandoffTimeoutId);
        this._delegatedFocusHandoffTimeoutId = undefined;
      }
      if (this._resolve) {
        if (status === RequestStatus.Succeeded) {
          this._resolve(status);
        } else if (this._delegatedFocusSupersedeRequested) {
          this._resolve(RequestStatus.Canceled, "superseded");
        } else if (
          status === RequestStatus.Canceled &&
          (request.cancelReason === "user-click" || request.cancelReason === "focus-moved")
        ) {
          // The user acted inside the frame; re-delegating would take focus back from them.
          this._resolve(status, request.cancelReason);
        } else {
          if (status === RequestStatus.NoCandidates) {
            this._exhaustedRemotes.add(remoteRef);
          }
          this._matchPath();
        }
      }
    });
  }

  public isAwaitingDelegatedFocusResult(): boolean {
    return this._delegatedRequest?.status === RequestStatus.Waiting;
  }

  public cancelAfterDelegatedFocusSettles(timeoutMs: number): void {
    if (!this.isAwaitingDelegatedFocusResult()) {
      this.cancel("superseded");
      return;
    }

    this._delegatedFocusSupersedeRequested = true;
    if (this._delegatedFocusHandoffTimeoutId !== undefined) return;
    this._delegatedFocusHandoffTimeoutId = setTimeout(() => {
      this._delegatedFocusHandoffTimeoutId = undefined;
      this._resolve?.(RequestStatus.Canceled, "superseded");
    }, timeoutMs);
  }

  /** Focus entering another iframe (even a candidate's) is the user's, and cancels. */
  private _isDelegatedFrameElement(target: EventTarget | null): boolean {
    const iframeElement = this._delegatedRemote?.iframeElement.deref();
    return !!iframeElement && target === iframeElement;
  }

  private _startPolling(): void {
    // Rematches replace diagnostics in place. Keep the original deadline even under
    // continuous tree churn so a blocked winner can't starve the other candidates.
    if (!this._resolve || this._rematchTimer !== undefined || this._pollTimerId !== undefined)
      return;

    this._pollTimerId = setInterval(() => {
      if (!this._resolve || !this.diagnostics) {
        this._stopPolling();
        return;
      }

      // Poll all current candidates, the winner (the arbiter's choice) first.
      const { winner, candidates } = this.diagnostics;
      if (this._rematchTimer !== undefined || !winner) return;
      if (this._focusCandidate(winner, true) || candidates.length < 2) return;
      if (!this._resolve || this._rematchTimer !== undefined) return;
      // Preserve every XPath match in diagnostics, but try each endpoint only once per
      // tick. Aliases and converging parent focus paths can resolve to the same leaf.
      if (!this._pollFallbacks) {
        const seen = new Set([winner.foQueryLeafNode ?? winner]);
        this._pollFallbacks = candidates.filter((candidate) => {
          const endpoint = candidate.foQueryLeafNode ?? candidate;
          if (seen.has(endpoint)) return false;
          seen.add(endpoint);
          return true;
        });
      }
      for (const candidate of this._pollFallbacks) {
        if (!this._resolve || this._rematchTimer !== undefined) return;
        if (this._focusCandidate(candidate, true)) return;
      }
    }, CHECK_INTERVAL);
  }

  // Keyed by names so that leaves re-created by tree mutations aren't reported again.
  private _pendingCheckKeys = new Set<string>();

  private _recordPendingCheck(xmlEl: Types.XmlElement): void {
    const leaf = xmlEl.foQueryLeafNode;
    const remote = xmlEl.foQueryRemoteFrameRef;
    const key = remote
      ? `${remote.frameId}:${remote.childXPath}`
      : (leaf?.names.join(",") ?? xmlEl.tagName);
    if (this._pendingCheckKeys.has(key)) return;
    this._pendingCheckKeys.add(key);
    this.diagnostics!.events.push({
      type: "matched-pending-checks",
      leafNames: leaf?.names ?? [xmlEl.tagName],
      timestamp: Date.now(),
    });
  }

  private _stopPolling(): void {
    this._pollFallbacks = undefined;
    if (this._pollTimerId !== undefined) {
      clearInterval(this._pollTimerId);
      this._pollTimerId = undefined;
    }
  }
}

function findRoot(node: Types.ParentNode): Types.RootNode {
  let current = node;
  while (current.parent) {
    current = current.parent;
  }
  return current as Types.RootNode;
}
