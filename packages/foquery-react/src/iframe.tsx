/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import * as React from "react";
import { useContext, useLayoutEffect, useRef } from "react";
import type { Types } from "foquery";
import { FoQueryIFrameParentNode, connectFoQueryChildFrame } from "foquery/iframe";
import { FoQueryContext, useFoQueryRoot } from "./foquery-context.js";
import { updateMatchingOptions } from "./foquery-parent.js";

export interface FoQueryIFrameParentProps {
  name: string;
  iframeRef: React.RefObject<HTMLIFrameElement | null>;
  frameId?: string;
  /** Origin of the iframe's document. `"*"` accepts any origin. */
  targetOrigin: string;
  verifySource?: boolean;
  focus?: string;
  arbiter?: (candidates: Types.FoQueryXmlElement[]) => Types.FoQueryXmlElement;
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

  useLayoutEffect(() => {
    return () => {
      coreNodeRef.current?.remove();
      coreNodeRef.current = null;
    };
  }, [frameId, parentContext, targetOrigin, verifySource]);

  // Read the committed ref before ancestor layout effects run. Keep snapshots and pending
  // delegations when only mutable props changed.
  useLayoutEffect(() => {
    const iframe = iframeRef.current;
    const current = coreNodeRef.current;
    if (current && current.iframe === iframe) {
      updateMatchingOptions(current, name, focus, arbiter, parentContext);
      return;
    }
    current?.remove();
    coreNodeRef.current = null;
    if (!iframe || !parentContext) return;
    const coreNode = new FoQueryIFrameParentNode(name, parentContext.root, iframe, {
      frameId,
      targetOrigin,
      verifySource,
      focus,
      arbiter,
    });
    coreNodeRef.current = coreNode;
    parentContext.appendParent(coreNode);
  });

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
  const { rootNode, contextProps } = useFoQueryRoot(win, rootName);

  useLayoutEffect(() => {
    const connection = connectFoQueryChildFrame(rootNode, { frameId, parentOrigin, verifySource });
    return () => connection.dispose();
  }, [frameId, parentOrigin, rootNode, verifySource]);

  return <FoQueryContext.Provider value={contextProps}>{children}</FoQueryContext.Provider>;
}
