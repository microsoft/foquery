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

  return (
    <FoQueryContext.Provider value={contextProps}>
      <HistorySettings
        root={contextProps.root}
        historyLimit={historyLimit}
        allowHistoryDuplicates={allowHistoryDuplicates}
      />
      {children}
    </FoQueryContext.Provider>
  );
}

// The first sibling's layout effect precedes descendant autofocus and ref attachment,
// including in React 17 where useInsertionEffect is unavailable.
export function HistorySettings({
  root,
  historyLimit,
  allowHistoryDuplicates,
}: Types.HistoryOptions & { root: Types.RootNode }) {
  React.useLayoutEffect(() => {
    root.historyLimit = historyLimit;
    root.allowHistoryDuplicates = allowHistoryDuplicates;
  }, [root, historyLimit, allowHistoryDuplicates]);
  return null;
}
