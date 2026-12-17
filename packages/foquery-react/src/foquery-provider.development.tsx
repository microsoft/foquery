/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import * as React from "react";
import { useEffect } from "react";
import { enableFoQueryDevtools } from "foquery/devtools";
import { FoQueryContext, useFoQueryRoot } from "./foquery-context.js";
import { HistorySettings, type FoQueryProviderProps } from "./foquery-provider.js";

export function FoQueryProvider({
  window: win,
  rootName,
  devtools,
  historyLimit,
  allowHistoryDuplicates,
  children,
}: FoQueryProviderProps) {
  const { rootNode, contextProps } = useFoQueryRoot(win, rootName, {
    historyLimit,
    allowHistoryDuplicates,
  });

  useEffect(() => {
    if (!devtools) return;
    return enableFoQueryDevtools(rootNode, devtools);
  }, [devtools, rootNode]);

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
