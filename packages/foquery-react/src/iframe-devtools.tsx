/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import * as React from "react";
import { useLayoutEffect } from "react";
import { connectFoQueryChildFrame } from "foquery/iframe";
import { FoQueryContext, useFoQueryRoot } from "./foquery-context.js";
import type { FoQueryFrameProviderProps } from "./iframe.js";

export function FoQueryDevtoolsFrameProvider({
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
