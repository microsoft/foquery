/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import * as React from "react";
import { useContext, useMemo, useLayoutEffect } from "react";
import type { Types } from "foquery";
import { FoQueryParentNode } from "foquery";
import { FoQueryContext, FoQueryContextProps } from "./foquery-context.js";

export interface FoQueryParentProps {
  name: string;
  focus?: string;
  arbiter?: (candidates: Types.XmlElement[]) => Types.XmlElement;
  children?: React.ReactNode;
}

export function FoQueryParent({ name, focus, arbiter, children }: FoQueryParentProps) {
  const parentContext = useContext(FoQueryContext);

  // A node belongs to one XML document. Mutable props are updated in place below.
  const root = parentContext?.root;
  const coreNode = useMemo(
    () => root && new FoQueryParentNode(name, root, { focus, arbiter }),
    [root],
  );

  // Attach before ancestor layout effects run.
  useLayoutEffect(() => {
    if (!coreNode || !parentContext) return;

    parentContext.appendParent(coreNode);

    return () => {
      coreNode.remove();
    };
  }, [coreNode, parentContext]);

  // Update mutable properties in a layout effect (commit phase), not during render.
  useLayoutEffect(() => {
    if (!coreNode) return;

    updateMatchingOptions(coreNode, name, focus, arbiter, parentContext);
  }, [coreNode, name, focus, arbiter, parentContext]);

  const contextProps = useMemo<FoQueryContextProps | undefined>(() => {
    if (!coreNode || !parentContext) return undefined;

    return {
      root: parentContext.root,
      node: coreNode.node,
      appendParent: (child) => coreNode.appendParent(child),
      appendLeaf: (leaf, element) => coreNode.appendLeaf(leaf, element),
      query: (xpath) => coreNode.query(xpath),
      requestFocus: (xpath, options) => coreNode.requestFocus(xpath, options),
      subscribe: parentContext.subscribe,
      notify: parentContext.notify,
    };
  }, [coreNode, parentContext]);

  return <FoQueryContext.Provider value={contextProps}>{children}</FoQueryContext.Provider>;
}

/**
 * @internal A rename notifies synchronously. Install the new options first so pending
 * requests never see the new name with the old focus path or arbiter.
 */
export function updateMatchingOptions(
  coreNode: FoQueryParentNode,
  name: string,
  focus: string | undefined,
  arbiter: ((candidates: Types.XmlElement[]) => Types.XmlElement) | undefined,
  context: FoQueryContextProps | undefined,
): void {
  const { node } = coreNode;
  const focusChanged = node.focus !== focus;
  node.arbiter = arbiter;
  node.focus = focus;
  if (node.name !== name) coreNode.rename(name);
  else if (focusChanged) context?.notify(node);
}
