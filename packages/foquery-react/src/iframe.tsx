/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import * as React from "react";
import { useContext, useLayoutEffect, useMemo, useRef } from "react";
import type { Types } from "foquery";
import { FoQueryRootNode } from "foquery";
import {
  FoQueryIFrameParentNode,
  connectFoQueryChildFrame,
  type FoQueryChildFrameConnection,
} from "foquery/iframe";
import { FoQueryContext, FoQueryContextProps } from "./foquery-context";
import { updateMatchingOptions } from "./foquery-parent";

export interface FoQueryIFrameParentProps {
  name: string;
  iframeRef: React.RefObject<HTMLIFrameElement | null>;
  frameId?: string;
  /** Origin of the iframe's document. `"*"` accepts any origin. */
  targetOrigin: string;
  verifySource?: boolean;
  focus?: string;
  arbiter?: (candidates: Types.XmlElement[]) => Types.XmlElement;
  children?: React.ReactNode;
}

export function FoQueryIFrameParent({
  name,
  iframeRef,
  frameId,
  targetOrigin,
  verifySource,
  focus,
  arbiter,
  children,
}: FoQueryIFrameParentProps) {
  const parentContext = useContext(FoQueryContext);
  const coreNodeRef = useRef<FoQueryIFrameParentNode | null>(null);
  // Mutable props are applied in place below; recreating the node would drop the imported
  // child snapshot until the child answers again and cancel requests delegated to it.
  const mutablePropsRef = useRef({ name, focus, arbiter });

  useLayoutEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe || !parentContext || coreNodeRef.current) return;

    const { name, focus, arbiter } = mutablePropsRef.current;
    const coreNode = new FoQueryIFrameParentNode(name, parentContext.root, iframe, {
      frameId,
      targetOrigin,
      verifySource,
      focus,
      arbiter,
    });
    coreNodeRef.current = coreNode;
    parentContext.appendParent(coreNode);

    return () => {
      coreNode.remove();
      coreNodeRef.current = null;
    };
  }, [frameId, iframeRef, parentContext, targetOrigin, verifySource]);

  useLayoutEffect(() => {
    mutablePropsRef.current = { name, focus, arbiter };
    const coreNode = coreNodeRef.current;
    if (!coreNode) return;
    coreNode.rename(name);
    updateMatchingOptions(coreNode.node, focus, arbiter, parentContext);
  }, [arbiter, focus, name, parentContext]);

  return <>{children}</>;
}

export interface FoQueryFrameProviderProps {
  window: Window & typeof globalThis;
  rootName?: string;
  frameId?: string;
  /** Origin of the parent document. `"*"` accepts any origin. */
  parentOrigin: string;
  verifySource?: boolean;
  children: React.ReactNode;
}

export function FoQueryFrameProvider({
  window: win,
  rootName,
  frameId,
  parentOrigin,
  verifySource,
  children,
}: FoQueryFrameProviderProps) {
  const rootNodeRef = useRef<FoQueryRootNode | null>(null);
  const connectionRef = useRef<FoQueryChildFrameConnection | null>(null);

  if (!rootNodeRef.current) {
    rootNodeRef.current = new FoQueryRootNode(win, rootName);
  }

  const rootNode = rootNodeRef.current;
  const root = rootNode.root;

  useLayoutEffect(() => {
    const connection = connectFoQueryChildFrame(rootNode, { frameId, parentOrigin, verifySource });
    connectionRef.current = connection;

    return () => {
      connection.dispose();
      connectionRef.current = null;
    };
  }, [frameId, parentOrigin, rootNode, verifySource]);

  const contextProps = useMemo<FoQueryContextProps>(
    () => ({
      root,
      node: root,
      appendParent: (child) => rootNode.appendParent(child),
      appendLeaf: (leaf, element) => rootNode.appendLeaf(leaf, element),
      query: (xpath) => rootNode.query(xpath),
      requestFocus: (xpath, options) =>
        connectionRef.current?.requestFocus(xpath, options) ??
        rootNode.requestFocus(xpath, options),
      subscribe: root.subscribe,
      notify: root.notify,
    }),
    [root, rootNode],
  );

  return <FoQueryContext.Provider value={contextProps}>{children}</FoQueryContext.Provider>;
}
