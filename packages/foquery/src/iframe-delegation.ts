/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import { RequestStatus } from "./consts.js";
import type * as Types from "./types.js";

// One delegation per focus request, shared across all matching frames and rematches.
export function createFrameDelegation(
  options: Types.RequestFocusOptions | undefined,
  resolve: (status: Types.RequestStatus, reason?: Types.CancelReason) => void,
  rematch: () => void,
) {
  let pending: Types.DelegatedRequest | undefined;
  let target: Types.RemoteFrameRef | undefined;
  let handoff: ReturnType<typeof setTimeout> | undefined;
  let observer: MutationObserver | undefined;
  // Each imported snapshot has fresh refs, so a new snapshot permits another attempt.
  const exhausted = new WeakSet<Types.RemoteFrameRef>();

  function clear() {
    observer?.disconnect();
    observer = undefined;
    pending = undefined;
    target = undefined;
    clearTimeout(handoff);
    handoff = undefined;
  }

  function isCandidate(remote: Types.RemoteFrameRef) {
    const frame = remote.iframeElement.deref();
    return (
      !!frame?.isConnected &&
      !!frame.contentWindow &&
      !!remote.iframeParentNode.iframeDelegateFocus &&
      !remote.unavailable &&
      !exhausted.has(remote)
    );
  }

  function reconcile(remote: Types.RemoteFrameRef | undefined) {
    if (!pending || handoff !== undefined) return;
    // Snapshots replace refs, but don't restart a handoff to the same endpoint.
    // Different iframe nodes can announce the same frameId.
    if (
      remote &&
      target?.iframeParentNode === remote.iframeParentNode &&
      target.frameId === remote.frameId &&
      target.nodeId === remote.nodeId &&
      target.childXPath === remote.childXPath
    ) {
      target = remote;
      return;
    }
    pending.cancel();
    clear();
  }

  return {
    isCandidate,
    reconcile,
    get waiting() {
      return pending?.status === RequestStatus.Waiting;
    },
    get superseded() {
      return handoff !== undefined;
    },
    ownsFocus(element: EventTarget | null) {
      return !!element && target?.iframeElement.deref() === element;
    },
    supersede(timeoutMs: number) {
      // Revoke permission now, not when the next request is already starting.
      // A result already in flight can still confirm successful focus.
      handoff ??= setTimeout(() => resolve(RequestStatus.Canceled, "superseded"), timeoutMs);
      pending?.withdraw?.();
    },
    dispose() {
      pending?.cancel();
      clear();
    },
    focus(remote: Types.RemoteFrameRef) {
      const delegate = remote.iframeParentNode.iframeDelegateFocus;
      const frame = remote.iframeElement.deref();
      // An ancestor check can remove the frame after arbitration.
      if (!delegate || !frame || !isCandidate(remote)) {
        rematch();
        return;
      }
      reconcile(remote);
      if (pending) return;

      const childWindow = frame.contentWindow;
      const request = delegate(remote.childXPath, options, remote.nodeId);
      pending = request;
      target = remote;
      // A detached frame can't answer, and DOM removal doesn't change the logical tree.
      observer = new MutationObserver(() => {
        if (pending !== request || !target) return;
        if (frame.contentWindow !== childWindow) exhausted.add(target);
        if (isCandidate(target)) return;
        reconcile(undefined);
        rematch();
      });
      let root = frame.getRootNode();
      while (true) {
        observer.observe(root, { childList: true, subtree: true });
        if (root.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) break;
        root = (root as ShadowRoot).host.getRootNode();
      }
      request.promise.then((status) => {
        if (pending !== request || !target) return;
        const current = target;
        const superseded = handoff !== undefined;
        clear();
        if (frame.contentWindow !== childWindow) exhausted.add(current);
        if (status === RequestStatus.Succeeded && isCandidate(current)) {
          resolve(status);
        } else if (superseded) {
          resolve(RequestStatus.Canceled, "superseded");
        } else if (
          status === RequestStatus.Canceled &&
          (request.cancelReason === "user-click" || request.cancelReason === "focus-moved")
        ) {
          // The user acted inside the frame; re-delegating would take focus back from them.
          resolve(status, request.cancelReason);
        } else {
          if (status === RequestStatus.NoCandidates) exhausted.add(current);
          rematch();
        }
      });
    },
  };
}
