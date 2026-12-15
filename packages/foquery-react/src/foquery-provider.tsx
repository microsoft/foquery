/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import * as React from "react";
import { FoQueryContext, useFoQueryRoot } from "./foquery-context.js";

export interface FoQueryProviderProps {
  window: Window & typeof globalThis;
  rootName?: string;
  devtools?: boolean | string;
  children: React.ReactNode;
}

export function FoQueryProvider({ window: win, rootName, children }: FoQueryProviderProps) {
  const { contextProps } = useFoQueryRoot(win, rootName);

  return <FoQueryContext.Provider value={contextProps}>{children}</FoQueryContext.Provider>;
}
