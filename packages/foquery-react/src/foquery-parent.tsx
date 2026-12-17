/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import * as React from "react";
import { useCallback, useContext, useMemo, useLayoutEffect, useRef } from "react";
import type { Types } from "foquery";
import { FoQueryParentNode } from "foquery";
import {
  deferNotifications,
  FoQueryContext,
  FoQueryContextProps,
  publishNotifications,
} from "./foquery-context.js";

// Older React versions warn on Fragment refs. Keep their markup unchanged.
const [major, minor] = React.version.split(".").map(Number);
const supportsFragmentRefs = major > 19 || (major === 19 && minor >= 3);

export interface FoQueryParentProps extends Types.HistoryOptions {
  name: string;
  elementRef?: React.RefObject<Element | null>;
  focus?: string;
  arbiter?: (candidates: Types.FoQueryXmlElement[]) => Types.FoQueryXmlElement;
  children?: React.ReactNode;
}

export function FoQueryParent({
  name,
  elementRef,
  focus,
  arbiter,
  children,
  historyLimit,
  allowHistoryDuplicates,
}: FoQueryParentProps) {
  const parentContext = useContext(FoQueryContext);

  // A node belongs to one XML document. Mutable props are updated in place below.
  const root = parentContext?.root;
  const coreNode = useMemo(
    () =>
      root &&
      new FoQueryParentNode(name, root, { focus, arbiter, historyLimit, allowHistoryDuplicates }),
    [root],
  );

  const fragmentRef = useRef<React.FragmentInstance>(null);
  useLayoutEffect(() => {
    if (!coreNode) return;
    if (elementRef) return coreNode.bindRegion((target) => !!elementRef.current?.contains(target));
    // React DOM implements compareDocumentPosition before its type declarations do.
    const fragment = fragmentRef.current as Pick<Node, "compareDocumentPosition"> | null;
    if (fragment) {
      return coreNode.bindRegion(
        (target) =>
          !!(fragment.compareDocumentPosition(target) & target.DOCUMENT_POSITION_CONTAINED_BY),
      );
    }
  }, [coreNode, elementRef]);

  // Attach before ancestor layout effects run.
  useLayoutEffect(() => {
    if (!coreNode || !parentContext) return;

    parentContext.appendParent(coreNode);

    return () => {
      coreNode.remove();
    };
  }, [coreNode, parentContext]);

  useLayoutEffect(() => {
    if (root && coreNode) publishNotifications(root, coreNode.node);
  });

  const contextProps = useMemo<FoQueryContextProps | undefined>(() => {
    if (!coreNode || !parentContext) return undefined;

    return {
      root: parentContext.root,
      node: coreNode.node,
      history: coreNode.history,
      getParentForElement: parentContext.getParentForElement,
      appendParent: (child) => coreNode.appendParent(child),
      appendLeaf: (leaf, element) => coreNode.appendLeaf(leaf, element),
      query: (xpath) => coreNode.query(xpath),
      requestFocus: (xpath, options) => coreNode.requestFocus(xpath, options),
      subscribe: parentContext.subscribe,
      notify: parentContext.notify,
    };
  }, [coreNode, parentContext]);

  return (
    <FoQueryContext.Provider value={contextProps}>
      {coreNode && (
        <MatchingOptions
          coreNode={coreNode}
          context={parentContext}
          name={name}
          focus={focus}
          arbiter={arbiter}
          historyLimit={historyLimit}
          allowHistoryDuplicates={allowHistoryDuplicates}
        />
      )}
      {supportsFragmentRefs ? (
        <React.Fragment ref={coreNode && !elementRef ? fragmentRef : undefined}>
          {children}
        </React.Fragment>
      ) : (
        React.Children.map(children, (child) =>
          React.isValidElement<React.RefAttributes<Element>>(child) &&
          typeof child.type === "string" ? (
            <NativeChild child={child} parent={elementRef ? undefined : coreNode} />
          ) : (
            child
          ),
        )
      )}
    </FoQueryContext.Provider>
  );
}

// Install before the following siblings attach their refs, including on React 17.
// Defer notifications until both the new options and descendant aliases are ready.
function MatchingOptions({
  coreNode,
  context,
  name,
  focus,
  arbiter,
  historyLimit,
  allowHistoryDuplicates,
}: FoQueryParentProps & { coreNode: FoQueryParentNode; context?: FoQueryContextProps }) {
  useLayoutEffect(() => {
    const { node } = coreNode;
    node.historyLimit = historyLimit;
    node.allowHistoryDuplicates = allowHistoryDuplicates;
    if (context && (node.name !== name || node.focus !== focus || node.arbiter !== arbiter)) {
      deferNotifications(context.root, node);
    }
    updateMatchingOptions(coreNode, name, focus, arbiter, context);
  }, [coreNode, name, focus, arbiter, context, historyLimit, allowHistoryDuplicates]);
  return null;
}

// On older React, only direct host children expose a DOM ref. Keep each merged
// ref stable so re-rendering a parent doesn't detach the application's own ref.
function NativeChild({
  child,
  parent,
}: {
  child: React.ReactElement<React.RefAttributes<Element>>;
  parent?: FoQueryParentNode;
}) {
  const original = major >= 19 ? child.props.ref : (child as { ref?: React.Ref<Element> }).ref;
  const element = useRef<Element | null>(null);
  const ref = useCallback(
    (node: Element | null) => {
      element.current = node;
      if (typeof original === "function") return original(node);
      if (original) original.current = node;
    },
    [original],
  );
  useLayoutEffect(() => {
    if (parent && element.current) return parent.bindRegion(element.current);
  }, [parent, child.type]);
  return parent ? React.cloneElement(child, { ref }) : child;
}

/**
 * @internal A rename notifies synchronously. Install the new options first so pending
 * requests never see the new name with the old focus path or arbiter.
 */
export function updateMatchingOptions(
  coreNode: FoQueryParentNode,
  name: string,
  focus: string | undefined,
  arbiter: ((candidates: Types.FoQueryXmlElement[]) => Types.FoQueryXmlElement) | undefined,
  context: FoQueryContextProps | undefined,
): void {
  const { node } = coreNode;
  const focusChanged = node.focus !== focus;
  node.arbiter = arbiter;
  node.focus = focus;
  if (node.name !== name) coreNode.rename(name);
  else if (focusChanged) context?.notify(node);
}
