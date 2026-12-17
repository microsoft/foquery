/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import { describe, it, expect } from "vitest";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { createPortal, flushSync } from "react-dom";
import { FoQueryProvider } from "./foquery-provider";
import { FoQueryParent } from "./foquery-parent";
import { FoQueryContext, FoQueryContextProps } from "./foquery-context";
import { useFoQuery } from "./use-foquery";
import { RequestStatus } from "foquery";

describe("FoQueryParent", () => {
  it.each([
    ["none", true],
    ["onFocus", false],
    ["onFocus", true],
    ["layout", false],
    ["layout", true],
  ] as const)(
    "preserves direct history across nested autofocus and replacement refs (read: %s, StrictMode: %s)",
    (phase, strict) => {
      const container = document.body.appendChild(document.createElement("div"));
      const root = createRoot(container);
      const ref = React.createRef<HTMLDivElement>();
      let chat: FoQueryContextProps | undefined;
      let reads = 0;
      function read() {
        reads++;
        chat!.history();
      }
      function Message() {
        React.useLayoutEffect(() => {
          if (phase === "layout") read();
        }, []);
        return <input autoFocus onFocus={phase === "onFocus" ? read : undefined} />;
      }
      function Contents({ version }: { version: number }) {
        chat = React.useContext(FoQueryContext);
        return (
          <>
            <button>Composer</button>
            {version > 0 && (
              <FoQueryParent name="Messages" elementRef={ref}>
                <div key={version} ref={ref}>
                  <Message />
                </div>
              </FoQueryParent>
            )}
          </>
        );
      }
      const Mode = strict ? React.StrictMode : React.Fragment;
      const render = (version: number) =>
        flushSync(() =>
          root.render(
            <Mode>
              <FoQueryProvider window={window}>
                <FoQueryParent name="Chat" historyLimit={1}>
                  <Contents version={version} />
                </FoQueryParent>
              </FoQueryProvider>
            </Mode>,
          ),
        );
      try {
        render(0);
        const editor = container.querySelector("button")!;
        editor.focus();
        for (const version of [1, 2]) {
          reads = 0;
          render(version);
          if (phase !== "none") expect(reads).toBeGreaterThan(0);
          expect(chat!.history()).toEqual([editor]);
          expect(chat!.history("./Messages")).toEqual([ref.current!.firstChild]);
        }
      } finally {
        root.unmount();
        container.remove();
      }
    },
  );

  it("preserves existing refs across renders and tracks initial focus", () => {
    const ref = React.createRef<HTMLDivElement>();
    const calls: (HTMLButtonElement | null)[] = [];
    const onRef = (element: HTMLButtonElement | null) => {
      calls.push(element);
    };
    let context: FoQueryContextProps | undefined;
    function App() {
      context = React.useContext(FoQueryContext);
      return (
        <FoQueryParent name="panel">
          <div ref={ref}>
            <input autoFocus />
          </div>
          <button ref={onRef} />
        </FoQueryParent>
      );
    }
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const render = () =>
      flushSync(() =>
        root.render(
          <FoQueryProvider window={window}>
            <App />
          </FoQueryProvider>,
        ),
      );
    try {
      render();
      const panel = context!.query("//panel")[0].foQueryParentNode!;
      expect(panel.lastFocusedElement?.deref()).toBe(ref.current!.firstElementChild);
      render();
      const button = container.querySelector("button")!;
      expect(calls).toEqual([button]);
      expect(context!.getParentForElement(button)).toBe(panel);
      flushSync(() => root.render(null));
      expect(ref.current).toBeNull();
      expect(calls).toEqual([button, null]);
    } finally {
      root.unmount();
      container.remove();
    }
  });

  it("tracks focus across direct children and nested parents without wrappers or leaves", () => {
    let context: FoQueryContextProps | undefined;
    function App({ expanded }: { expanded: boolean }) {
      context = React.useContext(FoQueryContext);
      return (
        <FoQueryParent name="chat">
          <button>outside</button>
          <FoQueryParent name="compose">
            <input />
            {expanded && (
              <section>
                <button>inside</button>
              </section>
            )}
          </FoQueryParent>
        </FoQueryParent>
      );
    }

    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const render = (expanded: boolean) =>
      flushSync(() =>
        root.render(
          <React.StrictMode>
            <FoQueryProvider window={window}>
              <App expanded={expanded} />
            </FoQueryProvider>
          </React.StrictMode>,
        ),
      );
    try {
      render(false);
      const compose = context!.query("//compose")[0].foQueryParentNode!;
      const input = container.querySelector("input")!;
      input.focus();
      expect(context!.getParentForElement(document.activeElement)).toBe(compose);
      expect(context!.query("//chat[@lastFocused]/compose[@lastFocused]")).toHaveLength(1);
      expect(compose.lastFocusedElement?.deref()).toBe(input);
      render(true);
      expect(container.childNodes).toHaveLength(3);
      const inside = container.querySelector("section button") as HTMLButtonElement;
      inside.focus();
      expect(context!.getParentForElement(document.activeElement)).toBe(compose);
      expect(compose.parent!.lastFocusedElement?.deref()).toBe(inside);
      const outside = container.querySelector("button")!;
      outside.focus();
      expect(context!.getParentForElement(document.activeElement)).toBe(compose.parent);
      expect(compose.parent!.lastFocusedElement?.deref()).toBe(outside);
      expect(compose.lastFocusedElement?.deref()).toBe(inside);
      expect(compose.parent!.history()).toEqual([outside]);
      expect(context!.history("//chat", true)).toEqual([outside, inside, input]);
      expect(context!.query("//*[@type='leaf']")).toHaveLength(0);
      render(false);
      expect(context!.query("history(//compose)")).toEqual([input]);
      expect(context!.getParentForElement(inside)).toBeUndefined();
      expect(context!.getParentForElement(container)).toBeUndefined();
      flushSync(() => root.render(null));
      expect(context!.query("//compose")).toHaveLength(0);
      expect(context!.getParentForElement(input)).toBeUndefined();
    } finally {
      root.unmount();
      container.remove();
    }
  });

  it("uses only the explicit container and follows replacements inside a custom child", () => {
    const elementRef = React.createRef<HTMLDivElement>();
    let context: FoQueryContextProps | undefined;
    let setKey: React.Dispatch<React.SetStateAction<number>>;
    function Content() {
      const [key, update] = React.useState(0);
      setKey = update;
      return key < 0 ? null : (
        <div key={key} ref={elementRef}>
          <input />
        </div>
      );
    }
    function App() {
      context = React.useContext(FoQueryContext);
      return (
        <FoQueryParent name="outer">
          <section>
            <FoQueryParent name="inner" elementRef={elementRef}>
              <Content />
              <button>Sibling</button>
            </FoQueryParent>
          </section>
        </FoQueryParent>
      );
    }
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      flushSync(() =>
        root.render(
          <FoQueryProvider window={window}>
            <App />
          </FoQueryProvider>,
        ),
      );
      const inner = context!.query("//inner")[0].foQueryParentNode!;
      const sibling = container.querySelector("button")!;
      sibling.focus();
      expect(context!.getParentForElement(sibling)).toBe(inner.parent);
      expect(inner.lastFocused).toBeUndefined();
      const first = elementRef.current!;
      expect(context!.getParentForElement(first)).toBe(inner);
      flushSync(() => setKey(1));
      expect(context!.getParentForElement(first)).toBeUndefined();
      const input = elementRef.current!.querySelector("input")!;
      input.focus();
      expect(context!.getParentForElement(input)).toBe(inner);
      expect(inner.lastFocusedElement?.deref()).toBe(input);
      flushSync(() => setKey(-1));
      expect(context!.getParentForElement(input)).toBeUndefined();
      expect(context!.getParentForElement(sibling)).toBe(inner.parent);
    } finally {
      root.unmount();
      container.remove();
    }
  });

  it("resolves event targets through a portaled leaf and its logical ancestors", () => {
    const container = document.body.appendChild(document.createElement("div"));
    const portal = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    let context: FoQueryContextProps | undefined;
    function Editor() {
      context = React.useContext(FoQueryContext);
      const ref = useFoQuery<HTMLDivElement>(["Editor"]);
      return createPortal(
        <div ref={ref}>
          <input />
        </div>,
        portal,
      );
    }
    try {
      flushSync(() =>
        root.render(
          <FoQueryProvider window={window} historyLimit={1}>
            <FoQueryParent name="chat">
              <FoQueryParent name="compose" historyLimit={2} allowHistoryDuplicates>
                <Editor />
              </FoQueryParent>
            </FoQueryParent>
          </FoQueryProvider>,
        ),
      );
      const input = portal.querySelector("input")!;
      let owner: string | undefined;
      portal.addEventListener("focusin", (event) => {
        owner = context!.getParentForElement(event.target)?.parent?.name;
      });
      input.focus();
      expect(owner).toBe("chat");
      expect(context!.getParentForElement(document.activeElement)).toBe(context!.node);
      expect(context!.getParentForElement(null)).toBeUndefined();
      input.blur();
      input.focus();
      expect(context!.history()).toEqual([input, input]);
      expect(context!.node.parent!.history()).toEqual([]);
    } finally {
      root.unmount();
      container.remove();
      portal.remove();
    }
  });

  it("registers itself as a child of the root node", () => {
    let innerContext: FoQueryContextProps | undefined;
    let rootContext: FoQueryContextProps | undefined;

    function RootInspector() {
      rootContext = React.useContext(FoQueryContext);
      return (
        <FoQueryParent name="header">
          <Inspector />
        </FoQueryParent>
      );
    }

    function Inspector() {
      innerContext = React.useContext(FoQueryContext);
      return null;
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    flushSync(() => {
      root.render(
        <FoQueryProvider window={window}>
          <RootInspector />
        </FoQueryProvider>,
      );
    });

    expect(innerContext).toBeDefined();
    expect(innerContext!.node.name).toBe("header");

    expect(rootContext!.node.children.size).toBe(1);
    const child = [...rootContext!.node.children][0];
    expect(child.name).toBe("header");

    root.unmount();
    container.remove();
  });

  it("builds nested parent structure in the XML tree", () => {
    let rootContext: FoQueryContextProps | undefined;

    function RootCapture() {
      rootContext = React.useContext(FoQueryContext);
      return (
        <FoQueryParent name="header">
          <FoQueryParent name="nav">
            <div />
          </FoQueryParent>
        </FoQueryParent>
      );
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    flushSync(() => {
      root.render(
        <FoQueryProvider window={window}>
          <RootCapture />
        </FoQueryProvider>,
      );
    });

    expect(rootContext!.query("//header/nav").length).toBe(1);

    root.unmount();
    container.remove();
  });

  it("builds sibling parents in the XML tree", () => {
    let rootContext: FoQueryContextProps | undefined;

    function RootCapture() {
      rootContext = React.useContext(FoQueryContext);
      return (
        <>
          <FoQueryParent name="header">
            <div />
          </FoQueryParent>
          <FoQueryParent name="main">
            <div />
          </FoQueryParent>
          <FoQueryParent name="footer">
            <div />
          </FoQueryParent>
        </>
      );
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    flushSync(() => {
      root.render(
        <FoQueryProvider window={window}>
          <RootCapture />
        </FoQueryProvider>,
      );
    });

    expect(rootContext!.node.children.size).toBe(3);
    expect(rootContext!.query("/Root/*[@type='parent']").length).toBe(3);

    root.unmount();
    container.remove();
  });

  it("cleans up XML tree on unmount", () => {
    let rootContext: FoQueryContextProps | undefined;

    function RootCapture({ show }: { show: boolean }) {
      rootContext = React.useContext(FoQueryContext);
      return show ? (
        <FoQueryParent name="header">
          <div />
        </FoQueryParent>
      ) : null;
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    flushSync(() => {
      root.render(
        <FoQueryProvider window={window}>
          <RootCapture show={true} />
        </FoQueryProvider>,
      );
    });

    expect(rootContext!.node.children.size).toBe(1);

    flushSync(() => {
      root.render(
        <FoQueryProvider window={window}>
          <RootCapture show={false} />
        </FoQueryProvider>,
      );
    });

    expect(rootContext!.node.children.size).toBe(0);
    expect(rootContext!.query("//header").length).toBe(0);

    root.unmount();
    container.remove();
  });

  it("updates XML tree when name prop changes", () => {
    let rootContext: FoQueryContextProps | undefined;

    function RootCapture({ name }: { name: string }) {
      rootContext = React.useContext(FoQueryContext);
      return (
        <FoQueryParent name={name}>
          <div />
        </FoQueryParent>
      );
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    flushSync(() => {
      root.render(
        <FoQueryProvider window={window}>
          <RootCapture name="header" />
        </FoQueryProvider>,
      );
    });

    expect(rootContext!.query("//header").length).toBe(1);
    expect(rootContext!.query("//sidebar").length).toBe(0);

    flushSync(() => {
      root.render(
        <FoQueryProvider window={window}>
          <RootCapture name="sidebar" />
        </FoQueryProvider>,
      );
    });

    expect(rootContext!.query("//header").length).toBe(0);
    expect(rootContext!.query("//sidebar").length).toBe(1);

    root.unmount();
    container.remove();
  });

  it("works correctly under StrictMode (double render)", () => {
    let rootContext: FoQueryContextProps | undefined;

    function RootCapture() {
      rootContext = React.useContext(FoQueryContext);
      return (
        <FoQueryParent name="header">
          <FoQueryParent name="nav">
            <div />
          </FoQueryParent>
        </FoQueryParent>
      );
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    flushSync(() => {
      root.render(
        <React.StrictMode>
          <FoQueryProvider window={window}>
            <RootCapture />
          </FoQueryProvider>
        </React.StrictMode>,
      );
    });

    // Despite double-render in StrictMode, tree should have exactly one header with one nav
    expect(rootContext!.node.children.size).toBe(1);
    const header = [...rootContext!.node.children][0];
    expect(header.name).toBe("header");
    expect(header.children.size).toBe(1);
    expect([...header.children][0].name).toBe("nav");

    expect(rootContext!.query("//header").length).toBe(1);
    expect(rootContext!.query("//header/nav").length).toBe(1);

    root.unmount();
    container.remove();
  });

  it("works under StrictMode with conditional rendering", () => {
    let rootContext: FoQueryContextProps | undefined;

    function RootCapture({ show }: { show: boolean }) {
      rootContext = React.useContext(FoQueryContext);
      return show ? (
        <FoQueryParent name="header">
          <div />
        </FoQueryParent>
      ) : null;
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    flushSync(() => {
      root.render(
        <React.StrictMode>
          <FoQueryProvider window={window}>
            <RootCapture show={true} />
          </FoQueryProvider>
        </React.StrictMode>,
      );
    });

    expect(rootContext!.query("//header").length).toBe(1);

    flushSync(() => {
      root.render(
        <React.StrictMode>
          <FoQueryProvider window={window}>
            <RootCapture show={false} />
          </FoQueryProvider>
        </React.StrictMode>,
      );
    });

    expect(rootContext!.query("//header").length).toBe(0);

    // Re-add
    flushSync(() => {
      root.render(
        <React.StrictMode>
          <FoQueryProvider window={window}>
            <RootCapture show={true} />
          </FoQueryProvider>
        </React.StrictMode>,
      );
    });

    expect(rootContext!.query("//header").length).toBe(1);

    root.unmount();
    container.remove();
  });

  it("passes focus and arbiter props to the core node", () => {
    let rootContext: FoQueryContextProps | undefined;

    function RootCapture() {
      rootContext = React.useContext(FoQueryContext);
      return (
        <FoQueryParent name="main" focus="./SelectedItem" arbiter={(c) => c[0]}>
          <div />
        </FoQueryParent>
      );
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    flushSync(() => {
      root.render(
        <FoQueryProvider window={window}>
          <RootCapture />
        </FoQueryProvider>,
      );
    });

    const mainNode = [...rootContext!.node.children][0];
    expect(mainNode.focus).toBe("./SelectedItem");
    expect(typeof mainNode.arbiter).toBe("function");

    root.unmount();
    container.remove();
  });

  it("uses the new focus path when a pending request matches a renamed parent", async () => {
    let context: FoQueryContextProps | undefined;
    function App({ name, focus }: { name: string; focus: string }) {
      context = React.useContext(FoQueryContext);
      return (
        <FoQueryParent name={name} focus={focus}>
          <Items />
        </FoQueryParent>
      );
    }
    function Items() {
      const first = useFoQuery<HTMLButtonElement>(["First"]);
      const second = useFoQuery<HTMLButtonElement>(["Second"]);
      return (
        <>
          <button ref={first}>first</button>
          <button ref={second}>second</button>
        </>
      );
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const render = (name: string, focus: string) =>
      flushSync(() =>
        root.render(
          <FoQueryProvider window={window}>
            <App name={name} focus={focus} />
          </FoQueryProvider>,
        ),
      );
    try {
      render("Old", "./First");
      const request = context!.requestFocus("//New", { timeout: 1000 });
      render("New", "./Second");
      await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
      expect(document.activeElement).toBe(container.lastElementChild);
    } finally {
      root.unmount();
      container.remove();
    }
  });

  it("waits for existing leaves to transfer an alias when the focus prop changes", async () => {
    let context: FoQueryContextProps | undefined;
    function Item({ name, selected }: { name: string; selected: boolean }) {
      const ref = useFoQuery<HTMLButtonElement>(selected ? [name, "Selected"] : [name]);
      return <button ref={ref}>{name}</button>;
    }
    function App({ ready }: { ready: boolean }) {
      context = React.useContext(FoQueryContext);
      return (
        <FoQueryParent name="Panel" focus={ready ? "./Selected" : "./Loading"}>
          <Item name="B" selected={ready} />
          <Item name="A" selected={!ready} />
        </FoQueryParent>
      );
    }
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const render = (ready: boolean) =>
      flushSync(() =>
        root.render(
          <FoQueryProvider window={window}>
            <App ready={ready} />
          </FoQueryProvider>,
        ),
      );
    try {
      render(false);
      const request = context!.requestFocus("//Panel", { timeout: 1000 });
      expect(request.status).toBe(RequestStatus.Waiting);
      render(true);
      await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
      expect(context!.query("//Panel/Selected")[0].foQueryLeafNode!.element).toBe(
        container.firstChild,
      );
      expect(document.activeElement).toBe(container.firstChild);
    } finally {
      root.unmount();
      container.remove();
    }
  });

  it("re-matches pending requests when the focus prop changes", async () => {
    let rootContext: FoQueryContextProps | undefined;

    function Leaf({ name }: { name: string }) {
      const ref = useFoQuery<HTMLButtonElement>([name]);
      return <button ref={ref}>{name}</button>;
    }

    function App({ focus }: { focus: string }) {
      rootContext = React.useContext(FoQueryContext);
      return (
        <FoQueryParent name="main" focus={focus}>
          <Leaf name="Second" />
          {focus === "./Second" && <Leaf name="First" />}
        </FoQueryParent>
      );
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = (focus: string) =>
      flushSync(() => {
        root.render(
          <FoQueryProvider window={window}>
            <App focus={focus} />
          </FoQueryProvider>,
        );
      });

    render("./First");
    const request = rootContext!.requestFocus("//main", { timeout: 1000 });

    try {
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(request.status).toBe(RequestStatus.Waiting);

      render("./Second");

      await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
      expect(document.activeElement?.textContent).toBe("Second");
    } finally {
      request.cancel();
      root.unmount();
      container.remove();
    }
  });
});
