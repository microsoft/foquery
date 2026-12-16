/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import * as React from "react";
import type { Types } from "foquery";
import { FoQueryContext, useFoQueryRoot } from "./foquery-context.js";

export interface FoQueryProviderProps extends Types.HistoryOptions {
  window: Window & typeof globalThis;
  rootName?: string;
  devtools?: boolean | string;
  children: React.ReactNode;
}

export function FoQueryProvider({
  window: win,
  rootName,
  children,
  historyLimit,
  allowHistoryDuplicates,
}: FoQueryProviderProps) {
  const { contextProps } = useFoQueryRoot(win, rootName, { historyLimit, allowHistoryDuplicates });

  return <FoQueryContext.Provider value={contextProps}>{children}</FoQueryContext.Provider>;
}
