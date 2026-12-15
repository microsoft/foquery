/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import { describe, it, expect, vi } from "vitest";
import * as React from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { FoQueryParent } from "./foquery-parent";
import { useFoQuery } from "./use-foquery";
import { FoQueryProvider } from "./foquery-provider";
import { FoQueryContext, FoQueryContextProps } from "./foquery-context";
import { FoQueryFrameProvider, FoQueryIFrameParent } from "./iframe";
import { RequestStatus } from "foquery";
import { FOQUERY_FRAME_MESSAGE_SOURCE, FOQUERY_FRAME_MESSAGE_VERSION } from "foquery/iframe";

describe("foquery-react iframe support", () => {
  it("registers an iframe-backed parent in the React tree", () => {
    let rootContext: FoQueryContextProps | undefined;
    let countAtLayout = 0;

    function RootCapture() {
      const iframeRef = React.useRef<HTMLIFrameElement>(null);
      rootContext = React.useContext(FoQueryContext);
      React.useLayoutEffect(() => {
        countAtLayout = rootContext!.query("//message/CardInIframe").length;
      }, []);

      return (
        <FoQueryParent name="message">
          <FoQueryIFrameParent
            targetOrigin="*"
            name="CardInIframe"
            iframeRef={iframeRef}
            frameId="card-frame"
          >
            <iframe ref={iframeRef} />
          </FoQueryIFrameParent>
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

    root.unmount();
    container.remove();
    expect(countAtLayout).toBe(1);
  });

  it("connects a child frame provider and posts tree state upward", async () => {
    const postMessageSpy = vi.spyOn(window.parent, "postMessage");

    function Leaf() {
      const ref = useFoQuery<HTMLButtonElement>(["DefaultFocusable"]);
      return <button ref={ref}>Focusable</button>;
    }

    function ChildFrame() {
      return (
        <FoQueryFrameProvider
          parentOrigin="*"
          window={window}
          rootName="FrameRoot"
          frameId="child-frame"
        >
          <FoQueryParent name="Card">
            <Leaf />
          </FoQueryParent>
        </FoQueryFrameProvider>
      );
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const messages: unknown[] = [];
    const onMessage = (event: MessageEvent) => messages.push(event.data);
    window.addEventListener("message", onMessage);

    flushSync(() => {
      root.render(<ChildFrame />);
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(postMessageSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "tree-state",
        frameId: "child-frame",
        snapshot: expect.objectContaining({ name: "FrameRoot" }),
      }),
      "*",
    );

    root.unmount();
    container.remove();
  });

  it("imports real iframe child trees and resolves the exact example focus queries", async () => {
    const CARD_FRAME_ID = "react-real-card-frame";
    const SECONDARY_FRAME_ID = "react-real-secondary-frame";
    const NESTED_FRAME_ID = "react-real-nested-frame";
    const LEVEL_THREE_FRAME_ID = "react-real-level-three-frame";
    const FOCUS_QUERIES = [
      "//content/messages/message/CardInIframe//Card/DefaultFocusable",
      "//content/messages/message/SecondaryCardInIframe//Card/SecondaryFocusable",
      "//content/messages/message/CardInIframe//NestedArea/NestedCardInIframe//NestedCard/DeepFocusable",
      "//content/messages/message/CardInIframe//NestedArea/NestedCardInIframe//NestedCard/LevelThreeFrame//LevelThreeCard/DeepestFocusable",
    ];
    let rootContext: FoQueryContextProps | undefined;

    function FrameLeaf({ name, children }: { name: string; children: string }) {
      const ref = useFoQuery<HTMLButtonElement>([name]);
      return <button ref={ref}>{children}</button>;
    }

    function EmbeddedFrame({
      name,
      frameId,
      children,
    }: {
      name: string;
      frameId: string;
      children: (frameWindow: Window & typeof globalThis) => React.ReactNode;
    }) {
      const iframeRef = React.useRef<HTMLIFrameElement>(null);
      const iframeRootRef = React.useRef<Root | null>(null);

      React.useEffect(() => {
        const iframe = iframeRef.current;
        const frameWindow = iframe?.contentWindow as (Window & typeof globalThis) | null;
        const frameDocument = iframe?.contentDocument;
        if (!iframe || !frameWindow || !frameDocument) return;

        frameDocument.open();
        frameDocument.write("<!doctype html><html><body><div id='root'></div></body></html>");
        frameDocument.close();

        const mount = frameDocument.getElementById("root");
        if (!mount) return;

        const iframeRoot = createRoot(mount);
        iframeRootRef.current = iframeRoot;
        iframeRoot.render(children(frameWindow));

        return () => {
          setTimeout(() => iframeRoot.unmount(), 0);
          iframeRootRef.current = null;
        };
      }, [children]);

      return (
        <FoQueryIFrameParent
          targetOrigin="*"
          name={name}
          iframeRef={iframeRef}
          frameId={frameId}
          verifySource={false}
        >
          <iframe ref={iframeRef} />
        </FoQueryIFrameParent>
      );
    }

    function LevelThreeCardContent() {
      return (
        <FoQueryParent name="LevelThreeCard">
          <FrameLeaf name="DeepestFocusable">Deepest target</FrameLeaf>
        </FoQueryParent>
      );
    }

    function NestedCardContent() {
      return (
        <FoQueryParent name="NestedCard">
          <FrameLeaf name="DeepFocusable">Deep target</FrameLeaf>
          <EmbeddedFrame name="LevelThreeFrame" frameId={LEVEL_THREE_FRAME_ID}>
            {(frameWindow) => (
              <FoQueryFrameProvider
                parentOrigin="*"
                window={frameWindow}
                rootName="LevelThreeRoot"
                frameId={LEVEL_THREE_FRAME_ID}
                verifySource={false}
              >
                <LevelThreeCardContent />
              </FoQueryFrameProvider>
            )}
          </EmbeddedFrame>
        </FoQueryParent>
      );
    }

    function CardContent({ includeNested }: { includeNested?: boolean }) {
      return (
        <FoQueryParent name="Card">
          <FrameLeaf name="DefaultFocusable">Default target</FrameLeaf>
          <FrameLeaf name="SecondaryFocusable">Secondary target</FrameLeaf>
          {includeNested && (
            <FoQueryParent name="NestedArea">
              <EmbeddedFrame name="NestedCardInIframe" frameId={NESTED_FRAME_ID}>
                {(frameWindow) => (
                  <FoQueryFrameProvider
                    parentOrigin="*"
                    window={frameWindow}
                    rootName="NestedFrameRoot"
                    frameId={NESTED_FRAME_ID}
                    verifySource={false}
                  >
                    <NestedCardContent />
                  </FoQueryFrameProvider>
                )}
              </EmbeddedFrame>
            </FoQueryParent>
          )}
        </FoQueryParent>
      );
    }

    function RootCapture() {
      rootContext = React.useContext(FoQueryContext);
      return (
        <FoQueryParent name="content">
          <FoQueryParent name="messages">
            <FoQueryParent name="message">
              <EmbeddedFrame name="CardInIframe" frameId={CARD_FRAME_ID}>
                {(frameWindow) => (
                  <FoQueryFrameProvider
                    parentOrigin="*"
                    window={frameWindow}
                    rootName="FrameRoot"
                    frameId={CARD_FRAME_ID}
                    verifySource={false}
                  >
                    <CardContent includeNested />
                  </FoQueryFrameProvider>
                )}
              </EmbeddedFrame>
              <EmbeddedFrame name="SecondaryCardInIframe" frameId={SECONDARY_FRAME_ID}>
                {(frameWindow) => (
                  <FoQueryFrameProvider
                    parentOrigin="*"
                    window={frameWindow}
                    rootName="SecondaryFrameRoot"
                    frameId={SECONDARY_FRAME_ID}
                    verifySource={false}
                  >
                    <CardContent />
                  </FoQueryFrameProvider>
                )}
              </EmbeddedFrame>
            </FoQueryParent>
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

    await new Promise((resolve) => setTimeout(resolve, 300));

    for (const query of FOCUS_QUERIES) {
      expect(rootContext!.query(query)).toHaveLength(1);

      const request = rootContext!.requestFocus(query, { timeout: 1000 });
      await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
    }

    root.unmount();
    container.remove();
  });

  it("keeps the iframe node and its imported snapshot when name, focus, or inline arbiter change", () => {
    let rootContext: FoQueryContextProps | undefined;
    let iframe: HTMLIFrameElement | null = null;

    function RootCapture({ name, focus }: { name: string; focus?: string }) {
      const iframeRef = React.useRef<HTMLIFrameElement>(null);
      rootContext = React.useContext(FoQueryContext);

      return (
        <FoQueryIFrameParent
          targetOrigin="*"
          name={name}
          focus={focus}
          iframeRef={iframeRef}
          frameId="stable-frame"
          arbiter={(candidates) => candidates[0]}
        >
          <iframe
            ref={(element) => {
              iframeRef.current = element;
              iframe = element;
            }}
          />
        </FoQueryIFrameParent>
      );
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = (name: string, focus?: string) =>
      flushSync(() => {
        root.render(
          <FoQueryProvider window={window}>
            <RootCapture name={name} focus={focus} />
          </FoQueryProvider>,
        );
      });

    try {
      render("First");
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            source: FOQUERY_FRAME_MESSAGE_SOURCE,
            version: FOQUERY_FRAME_MESSAGE_VERSION,
            type: "tree-state",
            frameId: "stable-frame",
            snapshot: {
              type: "parent",
              name: "FrameRoot",
              children: [{ type: "leaf", name: "DefaultFocusable" }],
            },
          },
          origin: window.location.origin,
          source: iframe!.contentWindow,
        }),
      );
      const [frameElement] = rootContext!.query("//First");
      const frameNode = frameElement.foQueryIFrameParentNode;
      expect(rootContext!.query("//First/DefaultFocusable")).toHaveLength(1);

      render("First");
      render("Second", "DefaultFocusable");

      expect(rootContext!.query("//First")).toHaveLength(0);
      expect(rootContext!.query("//Second/DefaultFocusable")).toHaveLength(1);
      const [renamedElement] = rootContext!.query("//Second");
      expect(renamedElement.foQueryIFrameParentNode).toBe(frameNode);
      expect(frameNode?.focus).toBe("DefaultFocusable");
    } finally {
      root.unmount();
      container.remove();
    }
  });

  it("follows the iframe element when it mounts later, is replaced, or unmounts", () => {
    let rootContext: FoQueryContextProps | undefined;
    let iframe: HTMLIFrameElement | null = null;

    function RootCapture({ frameKey }: { frameKey?: string }) {
      const iframeRef = React.useRef<HTMLIFrameElement>(null);
      rootContext = React.useContext(FoQueryContext);

      return (
        <FoQueryIFrameParent targetOrigin="*" name="Frame" iframeRef={iframeRef}>
          {frameKey && (
            <iframe
              key={frameKey}
              ref={(element) => {
                iframeRef.current = element;
                if (element) iframe = element;
              }}
            />
          )}
        </FoQueryIFrameParent>
      );
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = (frameKey?: string) =>
      flushSync(() => {
        root.render(
          <FoQueryProvider window={window}>
            <RootCapture frameKey={frameKey} />
          </FoQueryProvider>,
        );
      });
    const postTreeState = (from: HTMLIFrameElement, frameId: string) =>
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            source: FOQUERY_FRAME_MESSAGE_SOURCE,
            version: FOQUERY_FRAME_MESSAGE_VERSION,
            type: "tree-state",
            frameId,
            snapshot: {
              type: "parent",
              name: "FrameRoot",
              children: [{ type: "leaf", name: frameId }],
            },
          },
          origin: window.location.origin,
          source: from.contentWindow,
        }),
      );

    try {
      render();
      expect(rootContext!.query("//Frame")).toHaveLength(0);

      render("first");
      const first = iframe!;
      expect(rootContext!.query("//Frame")).toHaveLength(1);
      postTreeState(first, "FirstDocument");
      expect(rootContext!.query("//Frame/FirstDocument")).toHaveLength(1);

      render("second");
      const second = iframe!;
      expect(second).not.toBe(first);
      postTreeState(second, "SecondDocument");
      expect(rootContext!.query("//Frame/SecondDocument")).toHaveLength(1);
      expect(rootContext!.query("//Frame/FirstDocument")).toHaveLength(0);

      render();
      expect(rootContext!.query("//Frame")).toHaveLength(0);
    } finally {
      root.unmount();
      container.remove();
    }
  });
});
