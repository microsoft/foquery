/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import { describe, it, expect } from "vitest";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { RequestStatus } from "foquery";
import { FoQueryProvider } from "./foquery-provider";
import { FoQueryProvider as DevelopmentProvider } from "./foquery-provider.development";
import { FoQueryParent } from "./foquery-parent";
import { useFoQuery } from "./use-foquery";
import { FoQueryContext, FoQueryContextProps } from "./foquery-context";

describe("FoQueryProvider", () => {
  it.each([
    ["production", 0, FoQueryProvider],
    ["production", 2, FoQueryProvider],
    ["development", 0, DevelopmentProvider],
    ["development", 2, DevelopmentProvider],
  ] as const)(
    "%s provider applies historyLimit=%i before child autofocus",
    (_, limit, Provider) => {
      let context: FoQueryContextProps | undefined;
      function Input() {
        context = React.useContext(FoQueryContext);
        const ref = useFoQuery<HTMLInputElement>(["Editor"]);
        return <input ref={ref} autoFocus />;
      }
      const container = document.body.appendChild(document.createElement("div"));
      const root = createRoot(container);
      const render = (historyLimit: number, show: boolean) =>
        flushSync(() =>
          root.render(
            <Provider window={window} historyLimit={historyLimit}>
              {show && <Input />}
            </Provider>,
          ),
        );
      try {
        render(limit ? 0 : 2, false);
        render(limit, true);
        expect(document.activeElement).toBe(container.firstChild);
        if (!limit) render(2, true);
        expect(context!.history()).toEqual(limit ? [container.firstChild] : []);
      } finally {
        root.unmount();
        container.remove();
      }
    },
  );

  it("moves an existing subtree to the new root without remounting the DOM", () => {
    let context: FoQueryContextProps | undefined;
    function Child() {
      const ref = useFoQuery<HTMLButtonElement>(["Item"]);
      return <button ref={ref}>item</button>;
    }
    function Tree() {
      context = React.useContext(FoQueryContext);
      return (
        <FoQueryParent name="Panel">
          <Child />
        </FoQueryParent>
      );
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const render = (rootName: string) =>
      flushSync(() =>
        root.render(
          <FoQueryProvider window={window} rootName={rootName}>
            <Tree />
          </FoQueryProvider>,
        ),
      );
    try {
      render("First");
      const previous = context!;
      const pending = previous.requestFocus("//Missing", { timeout: 500 });
      const button = container.firstElementChild;
      render("Second");
      expect(pending.status).toBe(RequestStatus.Canceled);
      expect(context!.query("/Second/Panel/Item")[0]?.foQueryLeafNode?.element).toBe(button);
      expect(previous.query("./*")).toHaveLength(0);
      const current = context;
      render("Second");
      expect(context).toBe(current);
    } finally {
      root.unmount();
      container.remove();
    }
  });

  it("provides context to children", () => {
    let contextValue: FoQueryContextProps | undefined;

    function Consumer() {
      contextValue = React.useContext(FoQueryContext);
      return null;
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    flushSync(() => {
      root.render(
        <FoQueryProvider window={window}>
          <Consumer />
        </FoQueryProvider>,
      );
    });

    expect(contextValue).toBeDefined();
    expect(contextValue!.root).toBeDefined();
    expect(contextValue!.root.xmlDoc).toBeInstanceOf(Document);
    expect(contextValue!.node).toBeDefined();
    expect(contextValue!.node.name).toBe("Root");
    expect(typeof contextValue!.subscribe).toBe("function");
    expect(typeof contextValue!.notify).toBe("function");

    root.unmount();
    container.remove();
  });

  it("accepts custom root name", () => {
    let contextValue: FoQueryContextProps | undefined;

    function Consumer() {
      contextValue = React.useContext(FoQueryContext);
      return null;
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    flushSync(() => {
      root.render(
        <FoQueryProvider window={window} rootName="App">
          <Consumer />
        </FoQueryProvider>,
      );
    });

    expect(contextValue!.node.name).toBe("App");

    root.unmount();
    container.remove();
  });
});
