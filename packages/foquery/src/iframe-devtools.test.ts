/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import { describe, expect, it, vi } from "vitest";
import { FoQueryRootNode } from "./foquery-root-node";
import { FoQueryParentNode } from "./foquery-parent-node";
import { FoQueryLeafNode } from "./foquery-leaf-node";
import type * as Types from "./types";
import {
  FOQUERY_FRAME_MESSAGE_SOURCE,
  FOQUERY_FRAME_MESSAGE_VERSION,
  FoQueryIFrameParentNode,
} from "./iframe";
import {
  FOQUERY_IFRAME_DEVTOOLS_METADATA_KEY,
  connectFoQueryChildFrameDevtools,
  installFoQueryIFrameDevtools,
} from "./iframe-devtools";

describe("FoQuery iframe devtools bridge", () => {
  function createButton(label: string): HTMLButtonElement {
    const button = document.createElement("button");
    button.textContent = label;
    document.body.appendChild(button);
    return button;
  }

  function dispatchFrameMessage(iframe: HTMLIFrameElement, data: unknown) {
    window.dispatchEvent(
      new MessageEvent("message", {
        data,
        origin: window.location.origin,
        source: iframe.contentWindow,
      }),
    );
  }

  it("requires an explicit parent origin", () => {
    const rootNode = new FoQueryRootNode(window);
    expect(() =>
      connectFoQueryChildFrameDevtools(rootNode, {} as { parentOrigin: string }),
    ).toThrow(/parentOrigin.*"\*"/);
    connectFoQueryChildFrameDevtools(rootNode, { parentOrigin: "*" }).dispose();
  });

  it("adds active-element metadata only to devtools tree-state messages", () => {
    const rootNode = new FoQueryRootNode(window);
    const card = new FoQueryParentNode("Card", rootNode.root);
    const button = createButton("Default target");
    rootNode.appendParent(card);
    card.appendLeaf(new FoQueryLeafNode(["DefaultFocusable"], rootNode.root), button);
    button.focus();

    const postMessageSpy = vi.spyOn(window.parent, "postMessage");
    postMessageSpy.mockClear();
    const connection = connectFoQueryChildFrameDevtools(rootNode, {
      parentOrigin: "*",
      frameId: "child-frame",
    });
    const treeStateCalls = postMessageSpy.mock.calls.filter(
      ([message]) =>
        typeof message === "object" &&
        message !== null &&
        (message as { type?: string }).type === "tree-state",
    );
    const treeStateMessages = treeStateCalls.map(([message]) => message as { snapshot?: unknown });
    const devtoolsTreeState = treeStateMessages.find((message) =>
      JSON.stringify(message.snapshot).includes("devtoolsActiveElement"),
    );

    expect(devtoolsTreeState).toBeDefined();
    expect(
      treeStateMessages.every((message) =>
        JSON.stringify(message.snapshot).includes("devtoolsActiveElement"),
      ),
    ).toBe(true);
    expect(devtoolsTreeState?.snapshot).toMatchObject({
      children: [
        {
          children: [
            {
              devtoolsActiveElement: {
                tag: "button",
                text: "Default target",
              },
            },
          ],
        },
      ],
    });

    connection.dispose();
    button.remove();
  });

  it("stores devtools active-element metadata on imported remote XML elements", () => {
    installFoQueryIFrameDevtools();

    const rootNode = new FoQueryRootNode(window);
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
      targetOrigin: "*",
      frameId: "card-frame",
    });
    rootNode.appendParent(frame);
    const notifications = vi.fn();
    const unsubscribe = rootNode.root.subscribe(notifications);

    dispatchFrameMessage(iframe, {
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "tree-state",
      frameId: "card-frame",
      snapshot: {
        type: "parent",
        name: "FrameRoot",
        children: [
          {
            type: "parent",
            name: "Card",
            children: [
              {
                type: "leaf",
                name: "DefaultFocusable",
                devtoolsActiveElement: { tag: "button", text: "Default target" },
              },
            ],
          },
        ],
      },
    });

    const remoteLeaf = rootNode.query(
      "//CardInIframe//Card/DefaultFocusable",
    )[0] as Types.FoQueryXmlElement & {
      [FOQUERY_IFRAME_DEVTOOLS_METADATA_KEY]?: { activeElement?: { tag?: string; text?: string } };
    };

    expect(remoteLeaf[FOQUERY_IFRAME_DEVTOOLS_METADATA_KEY]?.activeElement).toEqual({
      tag: "button",
      text: "Default target",
    });
    expect(notifications).toHaveBeenCalledTimes(1);
    notifications.mockClear();
    dispatchFrameMessage(iframe, {
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "tree-state",
      frameId: "card-frame",
      snapshot: { type: "parent", name: "FrameRoot", children: [null] },
    });
    expect(notifications).not.toHaveBeenCalled();
    unsubscribe();

    frame.remove();
    iframe.remove();
  });

  it("keeps availability and the inspector resolver in sync through disconnect and disposal", async () => {
    const root = new FoQueryRootNode(window);
    const button = createButton("Target");
    root.appendLeaf(new FoQueryLeafNode(["Target"], root.root), button);
    const postMessage = vi.spyOn(window.parent, "postMessage");
    postMessage.mockClear();
    const connection = connectFoQueryChildFrameDevtools(root, { parentOrigin: "*" });
    type TreeMessage = {
      type: string;
      snapshot: { children: { devtoolsFrameKey?: string; unavailable?: boolean }[] };
    };
    const latest = () =>
      postMessage.mock.calls
        .map(([message]) => message as TreeMessage)
        .filter(({ type }) => type === "tree-state")
        .at(-1)!.snapshot.children[0];
    const frames = (
      window as unknown as {
        __FOQUERY_DEVTOOLS_FRAMES_V2__: Map<
          string,
          (xpath: string) => Types.FoQueryXmlElement | undefined
        >;
      }
    ).__FOQUERY_DEVTOOLS_FRAMES_V2__;
    const key = latest().devtoolsFrameKey!;
    try {
      const resolve = frames.get(key)!;
      expect(resolve("//Target")?.foQueryLeafNode?.element).toBe(button);
      button.remove();
      await vi.waitFor(() => expect(latest().unavailable).toBe(true));
      expect(latest().devtoolsFrameKey).toBeUndefined();
      expect(resolve("//Target")).toBeUndefined();
      document.body.appendChild(button);
      await vi.waitFor(() => expect(latest().devtoolsFrameKey).toBe(key));
      expect(latest().unavailable).toBeFalsy();
    } finally {
      connection.dispose();
      button.remove();
    }
    expect(frames.has(key)).toBe(false);
  });

  it("does not propagate stale remote active-element metadata after focus leaves a nested iframe", () => {
    installFoQueryIFrameDevtools();

    const rootNode = new FoQueryRootNode(window);
    const nestedCard = new FoQueryParentNode("NestedCard", rootNode.root);
    const localButton = createButton("Deep target");
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const levelThreeFrame = new FoQueryIFrameParentNode("LevelThreeFrame", rootNode.root, iframe, {
      targetOrigin: "*",
      frameId: "level-three-frame",
    });
    rootNode.appendParent(nestedCard);
    nestedCard.appendLeaf(new FoQueryLeafNode(["DeepFocusable"], rootNode.root), localButton);
    nestedCard.appendParent(levelThreeFrame);

    dispatchFrameMessage(iframe, {
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "tree-state",
      frameId: "level-three-frame",
      snapshot: {
        type: "parent",
        name: "LevelThreeRoot",
        children: [
          {
            type: "parent",
            name: "LevelThreeCard",
            children: [
              {
                type: "leaf",
                name: "DeepestFocusable",
                devtoolsActiveElement: { tag: "button", text: "Deepest target" },
              },
            ],
          },
        ],
      },
    });

    localButton.focus();

    const postMessageSpy = vi.spyOn(window.parent, "postMessage");
    postMessageSpy.mockClear();
    const connection = connectFoQueryChildFrameDevtools(rootNode, {
      parentOrigin: "*",
      frameId: "nested-frame",
    });
    const treeStateMessage = postMessageSpy.mock.calls.find(
      ([message]) =>
        typeof message === "object" &&
        message !== null &&
        (message as { type?: string }).type === "tree-state",
    )?.[0] as { snapshot?: unknown } | undefined;
    const serializedSnapshot = JSON.stringify(treeStateMessage?.snapshot);

    expect(serializedSnapshot).toContain("Deep target");
    expect(serializedSnapshot).not.toContain("Deepest target");

    connection.dispose();
    levelThreeFrame.remove();
    localButton.remove();
    iframe.remove();
  });

  it("posts a devtools tree-state when focus changes without a structural tree update", async () => {
    const rootNode = new FoQueryRootNode(window);
    const card = new FoQueryParentNode("Card", rootNode.root);
    const button = createButton("Default target");
    rootNode.appendParent(card);
    card.appendLeaf(new FoQueryLeafNode(["DefaultFocusable"], rootNode.root), button);

    const postMessageSpy = vi.spyOn(window.parent, "postMessage");
    postMessageSpy.mockClear();
    const connection = connectFoQueryChildFrameDevtools(rootNode, {
      parentOrigin: "*",
      frameId: "child-frame",
    });
    postMessageSpy.mockClear();

    button.focus();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const focusTreeState = postMessageSpy.mock.calls
      .map(([message]) => message as { type?: string; snapshot?: unknown })
      .find(
        (message) =>
          message.type === "tree-state" &&
          JSON.stringify(message.snapshot).includes("Default target"),
      );

    expect(focusTreeState).toBeDefined();

    connection.dispose();
    button.remove();
  });

  it("supports cancel-focus and ignores spoofed message sources like the production bridge", async () => {
    const rootNode = new FoQueryRootNode(window);
    const card = new FoQueryParentNode("Card", rootNode.root);
    rootNode.appendParent(card);
    const button = createButton("Late target");
    const focusSpy = vi.spyOn(button, "focus");
    const postMessageSpy = vi.spyOn(window.parent, "postMessage");
    postMessageSpy.mockClear();
    const connection = connectFoQueryChildFrameDevtools(rootNode, {
      parentOrigin: "*",
      frameId: "child-frame",
    });
    const send = (data: Record<string, unknown>, source: MessageEventSource = window.parent) =>
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            source: FOQUERY_FRAME_MESSAGE_SOURCE,
            version: FOQUERY_FRAME_MESSAGE_VERSION,
            frameId: "child-frame",
            ...data,
          },
          origin: window.location.origin,
          source,
        }),
      );

    try {
      send({ type: "delegate-focus", requestId: "spoofed", xpath: "//Card/Late" }, window);
      send({ type: "delegate-focus", requestId: "late", xpath: "//Card/Late" });
      send({ type: "cancel-focus", requestId: "late" });
      await new Promise((resolve) => setTimeout(resolve, 0));
      card.appendLeaf(new FoQueryLeafNode(["Late"], rootNode.root), button);
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(focusSpy).not.toHaveBeenCalled();

      const request = rootNode.requestFocus("//Card/Other");
      const requestMessage = postMessageSpy.mock.calls
        .map(([message]) => message as { type?: string; requestId?: string })
        .find((message) => message?.type === "request-focus")!;
      request.cancel();

      expect(postMessageSpy).toHaveBeenCalledWith(
        expect.objectContaining({ type: "cancel-focus", requestId: requestMessage.requestId }),
        "*",
      );
    } finally {
      connection.dispose();
      button.remove();
    }
  });

  it("highlights without overwriting app styles and clears the highlight on disposal", () => {
    const root = new FoQueryRootNode(window);
    const button = createButton("Target");
    root.appendLeaf(new FoQueryLeafNode(["Target"], root.root), button);
    const connection = connectFoQueryChildFrameDevtools(root, {
      parentOrigin: "*",
      frameId: "child",
    });
    try {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: window.parent,
          data: {
            source: FOQUERY_FRAME_MESSAGE_SOURCE,
            version: FOQUERY_FRAME_MESSAGE_VERSION,
            type: "devtools-highlight",
            frameId: "child",
            xpath: "//Target",
          },
        }),
      );
      expect(getComputedStyle(button).outlineColor).toBe("rgb(56, 189, 248)");
      expect(button.hasAttribute("style")).toBe(false);
      button.style.outline = "1px solid red";
      connection.dispose();
      expect(getComputedStyle(button).outlineColor).toBe("rgb(255, 0, 0)");
    } finally {
      connection.dispose();
      button.remove();
    }
  });

  it("answers request-tree-state and coalesces synchronous tree changes", async () => {
    const postMessageSpy = vi.spyOn(window.parent, "postMessage");
    const rootNode = new FoQueryRootNode(window);
    const connection = connectFoQueryChildFrameDevtools(rootNode, {
      parentOrigin: "*",
      frameId: "child-frame",
    });
    const card = new FoQueryParentNode("Card", rootNode.root);
    const treeStates = () =>
      postMessageSpy.mock.calls
        .map(([message]) => message as { type?: string; frameId?: string })
        .filter((message) => message?.type === "tree-state");
    postMessageSpy.mockClear();

    try {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            source: FOQUERY_FRAME_MESSAGE_SOURCE,
            version: FOQUERY_FRAME_MESSAGE_VERSION,
            type: "request-tree-state",
            frameId: "unknown",
          },
          origin: window.location.origin,
          source: window.parent,
        }),
      );
      expect(treeStates()).toEqual([expect.objectContaining({ frameId: "child-frame" })]);

      postMessageSpy.mockClear();
      rootNode.appendParent(card);
      card.appendLeaf(new FoQueryLeafNode(["A"], rootNode.root), document.createElement("button"));
      card.appendLeaf(new FoQueryLeafNode(["B"], rootNode.root), document.createElement("button"));
      expect(treeStates()).toHaveLength(0);
      await Promise.resolve();
      expect(treeStates()).toHaveLength(1);
    } finally {
      connection.dispose();
      card.remove();
    }
  });
});
