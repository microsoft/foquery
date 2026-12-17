/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import { useContext, useRef, useCallback, useLayoutEffect } from "react";
import { FoQueryLeafNode } from "foquery";
import { FoQueryContext } from "./foquery-context.js";

export function useFoQuery<T extends HTMLElement>(
  names: readonly string[],
  focus?: () => boolean,
): React.RefCallback<T> {
  const foQueryContextProps = useContext(FoQueryContext);
  const leafNodeRef = useRef<FoQueryLeafNode | null>(null);
  const elementRef = useRef<T | null>(null);
  const namesRef = useRef(names);
  const focusRef = useRef(focus);

  // Keep refs current without triggering re-renders or side effects during render
  namesRef.current = names;
  focusRef.current = focus;

  // Update mutable leaf properties in commit phase when names/focus change
  useLayoutEffect(() => {
    const leafNode = leafNodeRef.current;
    if (!leafNode) return;

    leafNode.leaf.focus = focus;

    // rename() is a no-op when the names are unchanged.
    leafNode.rename(names);
  }, [focus, names]);

  const refCallback = useCallback(
    (element: T | null) => {
      const current = leafNodeRef.current;
      if (
        current &&
        elementRef.current === element &&
        current.leaf.parent === foQueryContextProps?.node
      )
        return;

      // Both remove and append notify synchronously. A nested ref call takes precedence.
      elementRef.current = element;
      leafNodeRef.current = null;
      current?.remove();
      if (!element || !foQueryContextProps || elementRef.current !== element || leafNodeRef.current)
        return;

      const leaf = new FoQueryLeafNode(
        namesRef.current,
        foQueryContextProps.root,
        focusRef.current,
      );
      leafNodeRef.current = leaf;
      foQueryContextProps.appendLeaf(leaf, element);
    },
    [foQueryContextProps],
  );

  // React 18 StrictMode can re-run effects without re-running the ref callback.
  useLayoutEffect(() => {
    if (elementRef.current && !leafNodeRef.current) refCallback(elementRef.current);
    return () => {
      const current = leafNodeRef.current;
      leafNodeRef.current = null;
      current?.remove();
    };
  }, [refCallback]);

  return refCallback;
}
