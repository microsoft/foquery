/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import * as React from "react";
import type { Types } from "foquery";
import { FoQueryRootNode, type FoQueryParentNode, type FoQueryLeafNode } from "foquery";

export interface FoQueryContextProps {
  root: Types.RootNode;
  node: Types.ParentNode;
  history: Types.History;
  getParentForElement: (target: EventTarget | null) => Types.ParentNode | undefined;
  appendParent: (child: FoQueryParentNode) => void;
  appendLeaf: (leaf: FoQueryLeafNode, element: HTMLElement) => void;
  query: (xpath: string) => Types.FoQueryXmlElement[];
  requestFocus: (xpath: string, options?: Types.RequestFocusOptions) => Types.Request;
  subscribe: (
    callback: (parentOrLeaf: Types.ParentNode | Types.LeafNode, removed?: boolean) => void,
  ) => () => void;
  notify: (parentOrLeaf: Types.ParentNode | Types.LeafNode, removed?: boolean) => void;
}

export const FoQueryContext = React.createContext<FoQueryContextProps | undefined>(undefined);

export function useFoQueryRoot(
  win: Window & typeof globalThis,
  rootName = "Root",
  options?: Types.HistoryOptions,
) {
  const provider = React.useMemo(() => {
    const rootNode = new FoQueryRootNode(win, rootName, options);
    const { root } = rootNode;
    const contextProps: FoQueryContextProps = {
      root,
      node: root,
      history: rootNode.history,
      getParentForElement: (target) => rootNode.getParentForElement(target),
      appendParent: (child) => rootNode.appendParent(child),
      appendLeaf: (leaf, element) => rootNode.appendLeaf(leaf, element),
      query: (xpath) => rootNode.query(xpath),
      // Child frame connections install their forwarding method after mount.
      requestFocus: (xpath, options) => rootNode.requestFocus(xpath, options),
      subscribe: root.subscribe,
      notify: root.notify,
    };
    return { rootNode, contextProps };
  }, [win, rootName]);
  React.useLayoutEffect(() => {
    provider.rootNode.root.historyLimit = options?.historyLimit;
    provider.rootNode.root.allowHistoryDuplicates = options?.allowHistoryDuplicates;
  }, [provider, options?.historyLimit, options?.allowHistoryDuplicates]);
  React.useLayoutEffect(() => () => provider.rootNode.dispose(), [provider]);
  return provider;
}
