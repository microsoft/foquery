/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import * as Types from "./types.js";
import { FoQueryRootNode } from "./foquery-root-node.js";
import { FoQueryRequest } from "./foquery-request.js";

export type FoQueryDevtoolsOption = boolean | string;

const devtoolsRoots = new WeakSet<Types.RootNode>();
let requestPatchInstalled = false;

export function enableFoQueryDevtools(
  rootNode: FoQueryRootNode,
  devtools: FoQueryDevtoolsOption,
): () => void {
  installFoQueryRequestDevtools();

  const globalName = typeof devtools === "string" ? devtools : "__FOQUERY_ROOT__";
  Object.defineProperty(rootNode, "__FOQUERY_DEVTOOLS_VERSION__", { value: 2 });
  devtoolsRoots.add(rootNode.root);
  (rootNode.root.window as unknown as Record<string, unknown>)[globalName] = rootNode;

  return () => {
    devtoolsRoots.delete(rootNode.root);
    const win = rootNode.root.window as unknown as Record<string, unknown>;
    // Another root may have been enabled under the same name since.
    if (win[globalName] === rootNode) delete win[globalName];
    const active = win.__FOQUERY_ACTIVE_REQUEST__ as { _root?: Types.RootNode } | undefined;
    if (active?._root === rootNode.root) {
      // Don't keep the disposed root's request (and through it, the root's tree) reachable.
      delete win.__FOQUERY_ACTIVE_REQUEST__;
    }
  };
}

function installFoQueryRequestDevtools(): void {
  if (requestPatchInstalled) return;
  requestPatchInstalled = true;

  const originalStart = FoQueryRequest.prototype.start;
  FoQueryRequest.prototype.start = function startWithDevtoolsActiveRequest(this: FoQueryRequest) {
    const root = (this as unknown as { _root?: Types.RootNode })._root;
    if (root && devtoolsRoots.has(root)) {
      (root.window as unknown as Record<string, unknown>).__FOQUERY_ACTIVE_REQUEST__ = this;
    }
    return originalStart.call(this);
  };
}
