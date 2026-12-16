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
  // Each imported snapshot has fresh refs, so a new snapshot permits another attempt.
  const exhausted = new WeakSet<Types.RemoteFrameRef>();

  function clear() {
    pending = undefined;
    target = undefined;
    clearTimeout(handoff);
    handoff = undefined;
  }

  return {
    isCandidate(remote: Types.RemoteFrameRef) {
      return !!remote.iframeElement.deref() && !exhausted.has(remote);
    },
    get waiting() {
      return pending?.status === RequestStatus.Waiting;
    },
    ownsFocus(element: EventTarget | null) {
      return !!element && target?.iframeElement.deref() === element;
    },
    supersede(timeoutMs: number) {
      handoff ??= setTimeout(() => resolve(RequestStatus.Canceled, "superseded"), timeoutMs);
    },
    dispose() {
      pending?.cancel();
      clear();
    },
    focus(remote: Types.RemoteFrameRef) {
      const delegate = remote.iframeParentNode.iframeDelegateFocus;
      if (!delegate) return;

      if (pending?.status === RequestStatus.Waiting) {
        // Different iframe nodes can announce the same frameId.
        if (
          target?.iframeParentNode === remote.iframeParentNode &&
          target.frameId === remote.frameId &&
          target.childXPath === remote.childXPath
        ) {
          return;
        }
        pending.cancel();
      }

      const request = delegate(remote.childXPath, options);
      pending = request;
      target = remote;
      request.promise.then((status) => {
        if (pending !== request) return;
        const superseded = handoff !== undefined;
        clear();
        if (status === RequestStatus.Succeeded) {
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
          if (status === RequestStatus.NoCandidates) exhausted.add(remote);
          rematch();
        }
      });
    },
  };
}
