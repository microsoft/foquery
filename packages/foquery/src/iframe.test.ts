/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import { describe, it, expect, inject, vi } from "vitest";
import { FoQueryRootNode } from "./foquery-root-node";
import { FoQueryParentNode } from "./foquery-parent-node";
import { FoQueryLeafNode } from "./foquery-leaf-node";
import { RequestStatus } from "./consts";
import type * as Types from "./types";
import {
  FOQUERY_FRAME_MESSAGE_SOURCE,
  FOQUERY_FRAME_MESSAGE_VERSION,
  FoQueryIFrameParentNode,
  connectFoQueryChildFrame,
  serializeFoQueryTree,
  type SerializedFoQueryNode,
} from "./iframe";

interface CrossOriginTestServers {
  primaryOrigin: string;
  siblingOrigin: string;
  nestedOrigin: string;
  levelThreeOrigin: string;
}

declare module "vitest" {
  export interface ProvidedContext {
    trueCrossOriginServers: CrossOriginTestServers;
  }
}

describe("FoQuery iframe support", () => {
  function dispatchFrameMessage(
    iframe: HTMLIFrameElement,
    data: unknown,
    origin = window.location.origin,
  ) {
    window.dispatchEvent(
      new MessageEvent("message", {
        data,
        origin,
        source: iframe.contentWindow,
      }),
    );
  }

  function createTreeState(frameId: string) {
    return {
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "tree-state",
      frameId,
      snapshot: {
        type: "parent",
        name: "FrameRoot",
        children: [
          {
            type: "parent",
            name: "Card",
            children: [{ type: "leaf", name: "DefaultFocusable", lastFocused: 7 }],
          },
        ],
      },
    };
  }

  function createTreeStateWithoutFocusable(frameId: string) {
    return {
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "tree-state",
      frameId,
      snapshot: {
        type: "parent",
        name: "FrameRoot",
        children: [
          {
            type: "parent",
            name: "Card",
            children: [],
          },
        ],
      },
    };
  }

  function createButton(doc: Document, label: string): HTMLButtonElement {
    const button = doc.createElement("button");
    button.textContent = label;
    doc.body.appendChild(button);
    return button;
  }

  async function waitForCondition(callback: () => boolean, timeout = 3000): Promise<void> {
    const start = Date.now();
    while (!callback()) {
      if (Date.now() - start > timeout) {
        throw new Error("Timed out waiting for condition");
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  function createCrossOriginFrameDocument(script: string): string {
    return `<!doctype html><html><body><script type="module">${script.replace(
      /<\/script/gi,
      "<\\/script",
    )}</script></body></html>`;
  }

  function scriptStringLiteral(value: string): string {
    return JSON.stringify(value).replace(/<\/script/gi, "<\\/script");
  }

  function createActualCrossOriginLeafFrame(frameId: string): HTMLIFrameElement {
    const iframe = document.createElement("iframe");
    iframe.sandbox.add("allow-scripts");
    iframe.srcdoc = createCrossOriginFrameDocument(`
      const parentOrigin = ${JSON.stringify(window.location.origin)};
      const frameId = ${JSON.stringify(frameId)};
      const pendingRequests = new Map();
      const button = document.createElement("button");
      button.textContent = "Actual cross-origin focusable";
      document.body.appendChild(button);

      const send = (message) => window.parent.postMessage({
        source: "foquery",
        version: 1,
        frameId,
        ...message,
      }, parentOrigin);

      send({
        type: "tree-state",
        snapshot: {
          type: "parent",
          name: "FrameRoot",
          children: [
            {
              type: "parent",
              name: "Card",
              children: [{ type: "leaf", name: "DefaultFocusable" }],
            },
          ],
        },
      });

      window.addEventListener("message", (event) => {
        if (event.origin !== parentOrigin) return;
        const message = event.data;
        if (!message || typeof message !== "object") return;

        if (message.source === "foquery" && message.version === 1 && message.frameId === frameId) {
          if (message.type === "delegate-focus" && message.xpath === "/*/Card/DefaultFocusable") {
            button.focus();
            send({ type: "focus-result", requestId: message.requestId, status: 2 });
          } else if (message.type === "focus-result") {
            const testRequest = pendingRequests.get(message.requestId);
            if (!testRequest) return;
            pendingRequests.delete(message.requestId);
            window.parent.postMessage({
              source: "foquery-test",
              type: "request-result",
              frameId,
              status: message.status,
              testRequest,
            }, parentOrigin);
          }
          return;
        }

        if (message.source === "foquery-test" && message.type === "request-focus") {
          const requestId = "actual-cross-origin-child-request";
          pendingRequests.set(requestId, message.xpath);
          send({
            type: "request-focus",
            requestId,
            xpath: message.xpath,
            options: { timeout: 3000 },
          });
        }
      });
    `);
    document.body.appendChild(iframe);
    return iframe;
  }

  function createNestedActualCrossOriginFrameDocument(frameId: string): string {
    return createCrossOriginFrameDocument(`
      const frameId = ${JSON.stringify(frameId)};
      const button = document.createElement("button");
      button.textContent = "Actual nested cross-origin focusable";
      document.body.appendChild(button);

      const send = (message) => window.parent.postMessage({
        source: "foquery",
        version: 1,
        frameId,
        ...message,
      }, "*");

      send({
        type: "tree-state",
        snapshot: {
          type: "parent",
          name: "NestedFrameRoot",
          children: [
            {
              type: "parent",
              name: "NestedCard",
              children: [{ type: "leaf", name: "DeepFocusable" }],
            },
          ],
        },
      });

      window.addEventListener("message", (event) => {
        const message = event.data;
        if (!message || message.source !== "foquery" || message.version !== 1) return;
        if (message.frameId !== frameId || message.type !== "delegate-focus") return;
        if (message.xpath !== "/*/NestedCard/DeepFocusable") return;

        button.focus();
        send({ type: "focus-result", requestId: message.requestId, status: 2 });
      });
    `);
  }

  function createActualCrossOriginNestedFrame(
    frameId: string,
    nestedFrameId: string,
  ): HTMLIFrameElement {
    const iframe = document.createElement("iframe");
    iframe.sandbox.add("allow-scripts");
    iframe.srcdoc = createCrossOriginFrameDocument(`
      const parentOrigin = ${JSON.stringify(window.location.origin)};
      const frameId = ${JSON.stringify(frameId)};
      const nestedFrameId = ${JSON.stringify(nestedFrameId)};
      const nestedRequests = new Map();
      let nestedSnapshot = {
        type: "parent",
        name: "NestedFrameRoot",
        children: [],
      };

      const nestedIframe = document.createElement("iframe");
      nestedIframe.sandbox.add("allow-scripts");
      nestedIframe.srcdoc = ${scriptStringLiteral(
        createNestedActualCrossOriginFrameDocument(nestedFrameId),
      )};
      document.body.appendChild(nestedIframe);

      const send = (message) => window.parent.postMessage({
        source: "foquery",
        version: 1,
        frameId,
        ...message,
      }, parentOrigin);

      const postTreeState = () => {
        send({
          type: "tree-state",
          snapshot: {
            type: "parent",
            name: "FrameRoot",
            children: [
              {
                type: "parent",
                name: "Card",
                children: [
                  {
                    type: "parent",
                    name: "NestedArea",
                    children: [
                      {
                        type: "parent",
                        name: "NestedCardInIframe",
                        iframe: true,
                        children: nestedSnapshot.children || [],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        });
      };

      postTreeState();

      window.addEventListener("message", (event) => {
        const message = event.data;
        if (!message || message.source !== "foquery" || message.version !== 1) return;

        if (message.frameId === nestedFrameId && message.type === "tree-state") {
          nestedSnapshot = message.snapshot;
          postTreeState();
          return;
        }

        if (message.frameId === nestedFrameId && message.type === "focus-result") {
          const topRequestId = nestedRequests.get(message.requestId);
          if (!topRequestId) return;
          nestedRequests.delete(message.requestId);
          send({ type: "focus-result", requestId: topRequestId, status: message.status });
          return;
        }

        if (event.origin !== parentOrigin) return;
        if (message.frameId !== frameId || message.type !== "delegate-focus") return;
        if (!message.xpath.endsWith("NestedCardInIframe/NestedCard/DeepFocusable")) return;

        const nestedRequestId = "actual-nested-delegate-" + message.requestId;
        nestedRequests.set(nestedRequestId, message.requestId);
        nestedIframe.contentWindow.postMessage({
          source: "foquery",
          version: 1,
          type: "delegate-focus",
          frameId: nestedFrameId,
          requestId: nestedRequestId,
          xpath: "/*/NestedCard/DeepFocusable",
          options: message.options,
        }, "*");
      });
    `);
    document.body.appendChild(iframe);
    return iframe;
  }

  function createFrameUrl(origin: string, path: string, params: Record<string, string>): string {
    const url = new URL(path, origin);
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }
    return url.href;
  }

  function createServerBackedFrame(src: string): HTMLIFrameElement {
    const iframe = document.createElement("iframe");
    iframe.src = src;
    document.body.appendChild(iframe);
    return iframe;
  }

  function hasSucceededTestRequest(messages: unknown[], testRequest: string): boolean {
    return messages.some(
      (message) =>
        typeof message === "object" &&
        message !== null &&
        (message as { source?: string }).source === "foquery-test" &&
        (message as { type?: string }).type === "request-result" &&
        (message as { status?: Types.RequestStatus }).status === RequestStatus.Succeeded &&
        (message as { testRequest?: string }).testRequest === testRequest,
    );
  }

  async function expectRequestFocuses(
    request: Types.Request,
    doc: Document,
    button: HTMLButtonElement,
  ) {
    await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
    expect(doc.activeElement).toBe(button);
  }

  it("creates a parent node that is explicitly backed by an iframe element", () => {
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const rootNode = new FoQueryRootNode(window);
    const parent = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
      targetOrigin: "*",
    });

    rootNode.appendParent(parent);

    expect(parent.node.name).toBe("CardInIframe");
    expect(parent.iframe).toBe(iframe);
    expect(parent.xmlElement.getAttribute("type")).toBe("parent");
    expect(parent.xmlElement.getAttribute("foquery-iframe")).toBe("true");
    expect((parent.xmlElement as Types.FoQueryXmlElement).foQueryIFrameParentNode).toBe(
      parent.node,
    );

    parent.remove();
    iframe.remove();
  });

  it("publishes the iframe marker before notifying subscribers of a rename", () => {
    const root = new FoQueryRootNode(window);
    const parent = new FoQueryIFrameParentNode("Old", root.root, document.createElement("iframe"), {
      targetOrigin: "*",
    });
    root.appendParent(parent);
    let observed: Types.ParentNode | undefined;
    const unsubscribe = root.root.subscribe(() => {
      observed = root.query("//New[@foquery-iframe]")[0]?.foQueryIFrameParentNode;
    });
    try {
      parent.rename("New");
      expect(observed).toBe(parent.node);
    } finally {
      unsubscribe();
      parent.remove();
    }
  });

  it("imports child tree-state messages as remote queryable XML elements", () => {
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const rootNode = new FoQueryRootNode(window);
    const message = new FoQueryParentNode("message", rootNode.root);
    const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
      targetOrigin: "*",
      frameId: "card-frame",
    });

    rootNode.appendParent(message);
    message.appendParent(frame);
    dispatchFrameMessage(iframe, createTreeState("card-frame"));

    const results = rootNode.query("//message/CardInIframe//Card/DefaultFocusable");

    expect(results).toHaveLength(1);
    expect(results[0].tagName).toBe("DefaultFocusable");
    expect(results[0].getAttribute("type")).toBe("leaf");
    expect(results[0].foQueryRemoteFrameRef?.iframeParentNode).toBe(frame.node);
    expect(results[0].foQueryRemoteFrameRef?.childXPath).toBe("/*/Card/DefaultFocusable");

    frame.remove();
    iframe.remove();
  });

  it("keeps production tree snapshots free of devtools active-element data", () => {
    const rootNode = new FoQueryRootNode(window);
    const card = new FoQueryParentNode("Card", rootNode.root);
    const button = createButton(document, "Focusable");
    rootNode.appendParent(card);
    card.appendLeaf(new FoQueryLeafNode(["DefaultFocusable"], rootNode.root), button);
    button.focus();

    const snapshot = serializeFoQueryTree(rootNode.root.xmlElement);

    expect(JSON.stringify(snapshot)).not.toContain("activeElement");
    expect(JSON.stringify(snapshot)).not.toContain("devtoolsActiveElement");

    button.remove();
  });

  it("ignores non-FoQuery, wrong-version, and wrong-frame messages", () => {
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const rootNode = new FoQueryRootNode(window);
    const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
      targetOrigin: "*",
      frameId: "card-frame",
    });
    rootNode.appendParent(frame);

    dispatchFrameMessage(iframe, { type: "tree-state", frameId: "card-frame" });
    dispatchFrameMessage(iframe, {
      ...createTreeState("card-frame"),
      version: FOQUERY_FRAME_MESSAGE_VERSION + 1,
    });
    dispatchFrameMessage(iframe, createTreeState("other-frame"));

    expect(rootNode.query("//Card/DefaultFocusable")).toHaveLength(0);

    frame.remove();
    iframe.remove();
  });

  it("ignores cross-origin frame messages from untrusted origins", () => {
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const rootNode = new FoQueryRootNode(window);
    const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
      frameId: "card-frame",
      targetOrigin: "https://card.example",
    });
    rootNode.appendParent(frame);

    dispatchFrameMessage(iframe, createTreeState("card-frame"), "https://evil.example");

    expect(rootNode.query("//CardInIframe//Card/DefaultFocusable")).toHaveLength(0);

    dispatchFrameMessage(iframe, createTreeState("card-frame"), "https://card.example");

    expect(rootNode.query("//CardInIframe//Card/DefaultFocusable")).toHaveLength(1);

    frame.remove();
    iframe.remove();
  });

  it("focuses a real sandboxed cross-origin iframe over postMessage only", async () => {
    const rootNode = new FoQueryRootNode(window);
    const iframe = createActualCrossOriginLeafFrame("actual-cross-origin-frame");
    const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
      frameId: "actual-cross-origin-frame",
      targetOrigin: "*",
    });
    rootNode.appendParent(frame);

    try {
      await waitForCondition(
        () => rootNode.query("//CardInIframe//Card/DefaultFocusable").length === 1,
      );

      const request = rootNode.requestFocus("//CardInIframe//Card/DefaultFocusable", {
        timeout: 3000,
      });

      await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
    } finally {
      frame.remove();
      iframe.remove();
    }
  });

  it("routes child-originated requests from a real sandboxed cross-origin iframe", async () => {
    const testMessages: unknown[] = [];
    const onMessage = (event: MessageEvent) => {
      if (event.data?.source === "foquery-test") {
        testMessages.push(event.data);
      }
    };
    window.addEventListener("message", onMessage);

    const rootNode = new FoQueryRootNode(window);
    const header = new FoQueryParentNode("header", rootNode.root);
    const selected = createButton(document, "Header selected");
    const iframe = createActualCrossOriginLeafFrame("actual-cross-origin-frame");
    const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
      frameId: "actual-cross-origin-frame",
      targetOrigin: "*",
    });
    rootNode.appendParent(header);
    header.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), selected);
    rootNode.appendParent(frame);

    try {
      await waitForCondition(
        () => rootNode.query("//CardInIframe//Card/DefaultFocusable").length === 1,
      );

      iframe.contentWindow!.postMessage(
        {
          source: "foquery-test",
          type: "request-focus",
          xpath: "//header/SelectedItem",
        },
        "*",
      );

      await waitForCondition(() =>
        testMessages.some(
          (message) =>
            typeof message === "object" &&
            message !== null &&
            (message as { type?: string; status?: Types.RequestStatus }).type ===
              "request-result" &&
            (message as { type?: string; status?: Types.RequestStatus }).status ===
              RequestStatus.Succeeded,
        ),
      );
      expect(document.activeElement).toBe(selected);
    } finally {
      window.removeEventListener("message", onMessage);
      frame.remove();
      iframe.remove();
      selected.remove();
    }
  });

  it("focuses through nested real sandboxed cross-origin iframes", async () => {
    const rootNode = new FoQueryRootNode(window);
    const iframe = createActualCrossOriginNestedFrame(
      "actual-cross-origin-frame",
      "actual-nested-cross-origin-frame",
    );
    const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
      frameId: "actual-cross-origin-frame",
      targetOrigin: "*",
    });
    rootNode.appendParent(frame);

    try {
      await waitForCondition(
        () =>
          rootNode.query(
            "//CardInIframe//Card/NestedArea/NestedCardInIframe//NestedCard/DeepFocusable",
          ).length === 1,
      );

      const request = rootNode.requestFocus(
        "//CardInIframe//Card/NestedArea/NestedCardInIframe//NestedCard/DeepFocusable",
        { timeout: 3000 },
      );

      await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
    } finally {
      frame.remove();
      iframe.remove();
    }
  });

  it("routes focus across iframes loaded from several server-backed cross-origin ports", async () => {
    const servers = inject("trueCrossOriginServers");
    expect(new Set(Object.values(servers)).size).toBe(4);

    const testMessages: unknown[] = [];
    const onMessage = (event: MessageEvent) => {
      if (event.data?.source === "foquery-test") {
        testMessages.push(event.data);
      }
    };
    window.addEventListener("message", onMessage);

    const rootNode = new FoQueryRootNode(window);
    const parentOrigin = window.location.origin;
    const primaryFrameId = "server-primary-frame";
    const siblingFrameId = "server-sibling-frame";
    const nestedFrameId = "server-nested-frame";
    const levelThreeFrameId = "server-level-three-frame";

    const primaryIframe = createServerBackedFrame(
      createFrameUrl(servers.primaryOrigin, "/primary.html", {
        frameId: primaryFrameId,
        parentOrigin,
        nestedOrigin: servers.nestedOrigin,
        nestedFrameId,
        levelThreeOrigin: servers.levelThreeOrigin,
        levelThreeFrameId,
      }),
    );
    const siblingIframe = createServerBackedFrame(
      createFrameUrl(servers.siblingOrigin, "/leaf.html", {
        frameId: siblingFrameId,
        parentOrigin,
        label: "Sibling",
      }),
    );
    const primaryFrame = new FoQueryIFrameParentNode("PrimaryFrame", rootNode.root, primaryIframe, {
      frameId: primaryFrameId,
      targetOrigin: servers.primaryOrigin,
    });
    const siblingFrame = new FoQueryIFrameParentNode("SiblingFrame", rootNode.root, siblingIframe, {
      frameId: siblingFrameId,
      targetOrigin: servers.siblingOrigin,
    });

    rootNode.appendParent(primaryFrame);
    rootNode.appendParent(siblingFrame);

    try {
      await waitForCondition(
        () => rootNode.query("//PrimaryFrame//Card/DefaultFocusable").length === 1,
      );
      await waitForCondition(
        () => rootNode.query("//SiblingFrame//Card/DefaultFocusable").length === 1,
      );
      await waitForCondition(
        () =>
          rootNode.query(
            "//PrimaryFrame//Card/NestedArea/NestedCardInIframe//NestedCard/DeepFocusable",
          ).length === 1,
      );
      await waitForCondition(
        () =>
          rootNode.query(
            "//PrimaryFrame//Card/NestedArea/NestedCardInIframe//NestedCard/LevelThreeFrame//LevelThreeCard/DeepestFocusable",
          ).length === 1,
      );

      await expect(
        rootNode.requestFocus("//SiblingFrame//Card/DefaultFocusable", { timeout: 3000 }).promise,
      ).resolves.toBe(RequestStatus.Succeeded);
      expect(document.activeElement).toBe(siblingIframe);

      await expect(
        rootNode.requestFocus("//PrimaryFrame//Card/DefaultFocusable", { timeout: 3000 }).promise,
      ).resolves.toBe(RequestStatus.Succeeded);
      expect(document.activeElement).toBe(primaryIframe);

      await expect(
        rootNode.requestFocus(
          "//PrimaryFrame//Card/NestedArea/NestedCardInIframe//NestedCard/DeepFocusable",
          { timeout: 3000 },
        ).promise,
      ).resolves.toBe(RequestStatus.Succeeded);
      expect(document.activeElement).toBe(primaryIframe);

      await expect(
        rootNode.requestFocus(
          "//PrimaryFrame//Card/NestedArea/NestedCardInIframe//NestedCard/LevelThreeFrame//LevelThreeCard/DeepestFocusable",
          { timeout: 3000 },
        ).promise,
      ).resolves.toBe(RequestStatus.Succeeded);
      expect(document.activeElement).toBe(primaryIframe);

      primaryIframe.contentWindow!.postMessage(
        {
          source: "foquery-test",
          type: "request-focus",
          xpath: "//Card/DefaultFocusable",
          testRequest: "primary-local",
        },
        servers.primaryOrigin,
      );
      await waitForCondition(() => hasSucceededTestRequest(testMessages, "primary-local"));

      primaryIframe.contentWindow!.postMessage(
        {
          source: "foquery-test",
          type: "request-focus",
          xpath: "//SiblingFrame//Card/DefaultFocusable",
          testRequest: "primary-to-sibling",
        },
        servers.primaryOrigin,
      );
      await waitForCondition(() => hasSucceededTestRequest(testMessages, "primary-to-sibling"));

      primaryIframe.contentWindow!.postMessage(
        {
          source: "foquery-test",
          type: "nested-request-focus",
          xpath: "//SiblingFrame//Card/DefaultFocusable",
          testRequest: "nested-to-sibling",
        },
        servers.primaryOrigin,
      );
      await waitForCondition(() => hasSucceededTestRequest(testMessages, "nested-to-sibling"));
    } finally {
      window.removeEventListener("message", onMessage);
      primaryFrame.remove();
      siblingFrame.remove();
      primaryIframe.remove();
      siblingIframe.remove();
    }
  });

  it("progressively resolves deep focus through server-backed cross-origin iframes", async () => {
    const servers = inject("trueCrossOriginServers");
    const rootNode = new FoQueryRootNode(window);
    const parentOrigin = window.location.origin;
    const primaryFrameId = "server-progressive-primary-frame";
    const nestedFrameId = "server-progressive-nested-frame";
    const levelThreeFrameId = "server-progressive-level-three-frame";
    const primaryIframe = document.createElement("iframe");
    document.body.appendChild(primaryIframe);

    const primaryFrame = new FoQueryIFrameParentNode("PrimaryFrame", rootNode.root, primaryIframe, {
      frameId: primaryFrameId,
      targetOrigin: servers.primaryOrigin,
    });
    rootNode.appendParent(primaryFrame);

    const request = rootNode.requestFocus(
      "//PrimaryFrame//Card/NestedArea/NestedCardInIframe//NestedCard/LevelThreeFrame//LevelThreeCard/DeepestFocusable",
      { timeout: 5000 },
    );

    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(request.status).toBe(RequestStatus.Waiting);

      primaryIframe.src = createFrameUrl(servers.primaryOrigin, "/primary.html", {
        frameId: primaryFrameId,
        parentOrigin,
        nestedOrigin: servers.nestedOrigin,
        nestedFrameId,
        levelThreeOrigin: servers.levelThreeOrigin,
        levelThreeFrameId,
      });

      await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
      expect(document.activeElement).toBe(primaryIframe);
      expect(
        request.diagnostics?.events.some(
          (event) =>
            event.type === "canceled" || event.type === "degraded" || event.type === "lost-match",
        ),
      ).toBe(false);
    } finally {
      primaryFrame.remove();
      primaryIframe.remove();
    }
  });

  it("delegates requestFocus into an iframe with the child-local XPath", async () => {
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
    const rootNode = new FoQueryRootNode(window);
    const content = new FoQueryParentNode("content", rootNode.root);
    const messages = new FoQueryParentNode("messages", rootNode.root);
    const message = new FoQueryParentNode("message", rootNode.root);
    const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
      targetOrigin: "*",
      frameId: "card-frame",
    });

    rootNode.appendParent(content);
    content.appendParent(messages);
    messages.appendParent(message);
    message.appendParent(frame);
    postMessageSpy.mockClear();
    dispatchFrameMessage(iframe, createTreeState("card-frame"));

    const request = rootNode.requestFocus(
      "//content/messages/message/CardInIframe//Card/DefaultFocusable",
    );

    expect(postMessageSpy).toHaveBeenCalledTimes(1);
    const [messageData, targetOrigin] = postMessageSpy.mock.calls[0];
    expect(targetOrigin).toBe("*");
    expect(messageData).toMatchObject({
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "delegate-focus",
      frameId: "card-frame",
      xpath: "/*/Card/DefaultFocusable",
    });

    dispatchFrameMessage(iframe, {
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "focus-result",
      frameId: "card-frame",
      requestId: messageData.requestId,
      status: RequestStatus.Succeeded,
    });

    await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);

    frame.remove();
    iframe.remove();
  });

  it("runs ancestor check callbacks against the iframe element before delegated focus", async () => {
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
    const rootNode = new FoQueryRootNode(window);
    const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
      targetOrigin: "*",
      frameId: "card-frame",
    });
    rootNode.appendParent(frame);
    postMessageSpy.mockClear();
    dispatchFrameMessage(iframe, createTreeState("card-frame"));

    let checksPass = false;
    const rootCheck = vi.fn((element: HTMLElement) => element === iframe && checksPass);
    const frameCheck = vi.fn((element: HTMLElement) => element === iframe);
    rootNode.registerCheck(rootCheck);
    frame.registerCheck(frameCheck);

    const request = rootNode.requestFocus("//CardInIframe/Card/DefaultFocusable", {
      timeout: 5000,
    });

    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(postMessageSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "delegate-focus" }),
      expect.any(String),
    );
    expect(rootCheck).toHaveBeenCalledWith(iframe);
    expect(frameCheck).toHaveBeenCalledWith(iframe);

    checksPass = true;

    await new Promise((resolve) => setTimeout(resolve, 100));

    const [messageData] = postMessageSpy.mock.calls.find(
      ([data]) => data && typeof data === "object" && data.type === "delegate-focus",
    )!;
    expect(messageData).toMatchObject({
      type: "delegate-focus",
      xpath: "/*/Card/DefaultFocusable",
    });

    dispatchFrameMessage(iframe, {
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "focus-result",
      frameId: "card-frame",
      requestId: messageData.requestId,
      status: RequestStatus.Succeeded,
    });

    await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);

    frame.remove();
    iframe.remove();
  });

  it("runs child-local check callbacks when delegated focus reaches the iframe", async () => {
    const rootNode = new FoQueryRootNode(window);
    const card = new FoQueryParentNode("Card", rootNode.root);
    const button = document.createElement("button");
    const focusSpy = vi.spyOn(button, "focus");
    document.body.appendChild(button);
    rootNode.appendParent(card);
    const leaf = new FoQueryLeafNode(["DefaultFocusable"], rootNode.root);
    card.appendLeaf(leaf, button);

    let checksPass = false;
    const childCheck = vi.fn(() => checksPass);
    card.registerCheck(childCheck);
    const postMessageSpy = vi.spyOn(window.parent, "postMessage");
    const connection = connectFoQueryChildFrame(rootNode, {
      parentOrigin: "*",
      frameId: "child-frame",
    });

    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          source: FOQUERY_FRAME_MESSAGE_SOURCE,
          version: FOQUERY_FRAME_MESSAGE_VERSION,
          type: "delegate-focus",
          frameId: "child-frame",
          requestId: "request-1",
          xpath: "//Card/DefaultFocusable",
          options: { timeout: 5000 },
        },
        origin: window.location.origin,
        source: window.parent,
      }),
    );

    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(focusSpy).not.toHaveBeenCalled();
    expect(childCheck).toHaveBeenCalledWith(button);

    checksPass = true;

    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(focusSpy).toHaveBeenCalled();
    expect(postMessageSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "focus-result",
        frameId: "child-frame",
        requestId: "request-1",
        status: RequestStatus.Succeeded,
      }),
      "*",
    );

    connection.dispose();
    button.remove();
  });

  it("lets parent arbiters choose among remote iframe candidates", async () => {
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
    const rootNode = new FoQueryRootNode(window);
    const arbiter = vi.fn((candidates: Types.FoQueryXmlElement[]) => candidates[1]);
    const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
      targetOrigin: "*",
      frameId: "card-frame",
      focus: ".//DefaultFocusable",
      arbiter,
    });
    rootNode.appendParent(frame);
    postMessageSpy.mockClear();

    dispatchFrameMessage(iframe, {
      ...createTreeState("card-frame"),
      snapshot: {
        type: "parent",
        name: "FrameRoot",
        children: [
          {
            type: "parent",
            name: "CardA",
            children: [{ type: "leaf", name: "DefaultFocusable" }],
          },
          {
            type: "parent",
            name: "CardB",
            children: [{ type: "leaf", name: "DefaultFocusable" }],
          },
        ],
      },
    });

    const request = rootNode.requestFocus("//CardInIframe");

    expect(arbiter).toHaveBeenCalled();
    expect(arbiter.mock.calls[0][0].map((candidate) => candidate.parentElement?.tagName)).toEqual([
      "CardA",
      "CardB",
    ]);

    const [messageData] = postMessageSpy.mock.calls[0];
    expect(messageData).toMatchObject({
      type: "delegate-focus",
      xpath: "/*/CardB/DefaultFocusable",
    });

    dispatchFrameMessage(iframe, {
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "focus-result",
      frameId: "card-frame",
      requestId: messageData.requestId,
      status: RequestStatus.Succeeded,
    });

    await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);

    frame.remove();
    iframe.remove();
  });

  it("lets root arbiters choose among multiple sibling iframe candidates", async () => {
    const leftIframe = document.createElement("iframe");
    const rightIframe = document.createElement("iframe");
    document.body.append(leftIframe, rightIframe);
    const leftPostMessageSpy = vi.spyOn(leftIframe.contentWindow!, "postMessage");
    const rightPostMessageSpy = vi.spyOn(rightIframe.contentWindow!, "postMessage");
    const rootArbiter = vi.fn((candidates: Types.FoQueryXmlElement[]) => candidates[1]);
    const rootNode = new FoQueryRootNode(window, "Root", { arbiter: rootArbiter });
    const leftFrame = new FoQueryIFrameParentNode("LeftFrame", rootNode.root, leftIframe, {
      targetOrigin: "*",
      frameId: "left-frame",
    });
    const rightFrame = new FoQueryIFrameParentNode("RightFrame", rootNode.root, rightIframe, {
      targetOrigin: "*",
      frameId: "right-frame",
    });
    rootNode.appendParent(leftFrame);
    rootNode.appendParent(rightFrame);
    leftPostMessageSpy.mockClear();
    rightPostMessageSpy.mockClear();
    dispatchFrameMessage(leftIframe, createTreeState("left-frame"));
    dispatchFrameMessage(rightIframe, createTreeState("right-frame"));

    const request = rootNode.requestFocus("//DefaultFocusable");

    expect(rootArbiter).toHaveBeenCalled();
    expect(
      rootArbiter.mock.calls[0][0].map((candidate) => candidate.foQueryRemoteFrameRef?.frameId),
    ).toEqual(["left-frame", "right-frame"]);
    expect(leftPostMessageSpy).not.toHaveBeenCalled();
    const [messageData] = rightPostMessageSpy.mock.calls[0];
    expect(messageData).toMatchObject({
      type: "delegate-focus",
      xpath: "/*/Card/DefaultFocusable",
    });

    dispatchFrameMessage(rightIframe, {
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "focus-result",
      frameId: "right-frame",
      requestId: messageData.requestId,
      status: RequestStatus.Succeeded,
    });

    await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);

    leftFrame.remove();
    rightFrame.remove();
    leftIframe.remove();
    rightIframe.remove();
  });

  it("keeps nested iframe paths transparent to the owning parent", async () => {
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
    const rootNode = new FoQueryRootNode(window);
    const frame = new FoQueryIFrameParentNode("OuterFrame", rootNode.root, iframe, {
      targetOrigin: "*",
      frameId: "outer-frame",
    });

    rootNode.appendParent(frame);
    postMessageSpy.mockClear();
    dispatchFrameMessage(iframe, {
      ...createTreeState("outer-frame"),
      snapshot: {
        type: "parent",
        name: "FrameRoot",
        children: [
          {
            type: "parent",
            name: "NestedFrame",
            iframe: true,
            children: [{ type: "leaf", name: "DeepFocusable" }],
          },
        ],
      },
    });

    const request = rootNode.requestFocus("//OuterFrame//NestedFrame//DeepFocusable");

    const [messageData] = postMessageSpy.mock.calls[0];
    expect(messageData).toMatchObject({
      type: "delegate-focus",
      xpath: "/*/NestedFrame/DeepFocusable",
    });

    dispatchFrameMessage(iframe, {
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "focus-result",
      frameId: "outer-frame",
      requestId: messageData.requestId,
      status: RequestStatus.Succeeded,
    });

    await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);

    frame.remove();
    iframe.remove();
  });

  it("delegates a pending request when the first iframe mounts and sends its snapshot", async () => {
    const rootNode = new FoQueryRootNode(window);
    const request = rootNode.requestFocus("//CardInIframe//Card/DefaultFocusable", {
      timeout: 5000,
    });
    expect(request.isAwaitingDelegatedFocusResult()).toBe(false);

    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
    const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
      targetOrigin: "*",
      frameId: "card-frame",
    });
    rootNode.appendParent(frame);
    postMessageSpy.mockClear();

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(postMessageSpy).not.toHaveBeenCalled();
    expect(request.status).toBe(RequestStatus.Waiting);
    expect(request.diagnostics).toBeDefined();

    dispatchFrameMessage(iframe, createTreeState("card-frame"));
    expect(request.isAwaitingDelegatedFocusResult()).toBe(true);

    const [messageData] = postMessageSpy.mock.calls[0];
    expect(messageData).toMatchObject({
      type: "delegate-focus",
      xpath: "/*/Card/DefaultFocusable",
    });

    dispatchFrameMessage(iframe, {
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "focus-result",
      frameId: "card-frame",
      requestId: messageData.requestId,
      status: RequestStatus.Succeeded,
    });

    await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);

    frame.remove();
    iframe.remove();
  });

  it("progressively resolves when an existing iframe snapshot grows to the target", async () => {
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
    const rootNode = new FoQueryRootNode(window);
    const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
      targetOrigin: "*",
      frameId: "card-frame",
    });
    rootNode.appendParent(frame);
    postMessageSpy.mockClear();
    dispatchFrameMessage(iframe, {
      ...createTreeState("card-frame"),
      snapshot: {
        type: "parent",
        name: "FrameRoot",
        children: [{ type: "parent", name: "Card", children: [] }],
      },
    });

    const request = rootNode.requestFocus("//CardInIframe//Card/DefaultFocusable", {
      timeout: 5000,
    });

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(postMessageSpy).not.toHaveBeenCalled();
    expect(request.diagnostics?.events.some((event) => event.type === "partial-match")).toBe(true);

    dispatchFrameMessage(iframe, createTreeState("card-frame"));

    const [messageData] = postMessageSpy.mock.calls[0];
    expect(messageData).toMatchObject({
      type: "delegate-focus",
      xpath: "/*/Card/DefaultFocusable",
    });

    dispatchFrameMessage(iframe, {
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "focus-result",
      frameId: "card-frame",
      requestId: messageData.requestId,
      status: RequestStatus.Succeeded,
    });

    await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);

    frame.remove();
    iframe.remove();
  });

  it("recognizes delegated focus on an iframe inside a shadow root", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const iframe = document.createElement("iframe");
    host.attachShadow({ mode: "open" }).append(iframe);
    const root = new FoQueryRootNode(window);
    const frame = new FoQueryIFrameParentNode("CardInIframe", root.root, iframe, {
      targetOrigin: "*",
      frameId: "card-frame",
    });
    root.appendParent(frame);
    dispatchFrameMessage(iframe, createTreeState("card-frame"));
    const request = root.requestFocus("//CardInIframe//Card/DefaultFocusable");
    try {
      expect(request.isAwaitingDelegatedFocusResult()).toBe(true);
      iframe.dispatchEvent(new FocusEvent("focusin", { bubbles: true, composed: true }));
      expect(request.status).toBe(RequestStatus.Waiting);
    } finally {
      request.cancel();
      await request.promise;
      frame.remove();
      host.remove();
    }
  });

  it("does not cancel a delegated request when focus enters the remote iframe candidate", async () => {
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
    const rootNode = new FoQueryRootNode(window);
    const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
      targetOrigin: "*",
      frameId: "card-frame",
    });
    rootNode.appendParent(frame);
    postMessageSpy.mockClear();
    dispatchFrameMessage(iframe, createTreeState("card-frame"));

    const request = rootNode.requestFocus("//CardInIframe//Card/DefaultFocusable", {
      timeout: 5000,
    });

    await new Promise((resolve) => setTimeout(resolve, 50));

    const [messageData] = postMessageSpy.mock.calls[0];
    iframe.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));

    expect(request.status).toBe(RequestStatus.Waiting);
    expect(request.diagnostics?.cancelReason).toBeUndefined();

    dispatchFrameMessage(iframe, {
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "focus-result",
      frameId: "card-frame",
      requestId: messageData.requestId,
      status: RequestStatus.Succeeded,
    });

    await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
    expect(request.diagnostics?.events.some((event) => event.type === "canceled")).toBe(false);

    frame.remove();
    iframe.remove();
  });

  it("does not start duplicate remote delegation for repeated snapshots of the same target", async () => {
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
    const rootNode = new FoQueryRootNode(window);
    const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
      targetOrigin: "*",
      frameId: "card-frame",
    });
    rootNode.appendParent(frame);
    postMessageSpy.mockClear();
    dispatchFrameMessage(iframe, createTreeState("card-frame"));

    const request = rootNode.requestFocus("//CardInIframe//Card/DefaultFocusable", {
      timeout: 5000,
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    dispatchFrameMessage(iframe, createTreeState("card-frame"));
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(postMessageSpy).toHaveBeenCalledTimes(1);
    expect(request.status).toBe(RequestStatus.Waiting);

    const [messageData] = postMessageSpy.mock.calls[0];
    dispatchFrameMessage(iframe, {
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "focus-result",
      frameId: "card-frame",
      requestId: messageData.requestId,
      status: RequestStatus.Succeeded,
    });

    await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);

    frame.remove();
    iframe.remove();
  });

  it("treats child-originated focus requests as app-wide transactions that supersede parent requests", async () => {
    const testMessages: unknown[] = [];
    const onMessage = (event: MessageEvent) => {
      if (event.data?.source === "foquery-test") {
        testMessages.push(event.data);
      }
    };
    window.addEventListener("message", onMessage);
    const rootNode = new FoQueryRootNode(window);
    const iframe = createActualCrossOriginLeafFrame("actual-cross-origin-frame");
    const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
      frameId: "actual-cross-origin-frame",
      targetOrigin: "*",
    });
    rootNode.appendParent(frame);
    try {
      await waitForCondition(
        () => rootNode.query("//CardInIframe//Card/DefaultFocusable").length === 1,
      );

      const parentRequest = rootNode.requestFocus("//Missing", {
        timeout: 5000,
      });
      iframe.contentWindow!.postMessage(
        {
          source: "foquery-test",
          type: "request-focus",
          xpath: "//Card/DefaultFocusable",
        },
        "*",
      );

      await expect(parentRequest.promise).resolves.toBe(RequestStatus.Canceled);
      expect(parentRequest.diagnostics?.cancelReason).toBe("superseded");
      await waitForCondition(() =>
        testMessages.some(
          (message) =>
            typeof message === "object" &&
            message !== null &&
            (message as { type?: string; status?: Types.RequestStatus }).type ===
              "request-result" &&
            (message as { type?: string; status?: Types.RequestStatus }).status ===
              RequestStatus.Succeeded,
        ),
      );
    } finally {
      window.removeEventListener("message", onMessage);
      frame.remove();
      iframe.remove();
    }
  });

  it("scopes active request coordination to the FoQuery root window, not window.top", async () => {
    const parentRoot = new FoQueryRootNode(window);
    const parentRequest = parentRoot.requestFocus("//Missing", { timeout: 5000 });
    const appIframe = document.createElement("iframe");
    document.body.appendChild(appIframe);

    const appWindow = appIframe.contentWindow as Window & typeof globalThis;
    const appDocument = appIframe.contentDocument!;
    const appRoot = new FoQueryRootNode(appWindow);
    const app = new FoQueryParentNode("App", appRoot.root);
    const button = appDocument.createElement("button");
    const appFocus = vi.fn(() => true);
    appDocument.body.appendChild(button);
    appRoot.appendParent(app);
    app.appendLeaf(new FoQueryLeafNode(["Focusable"], appRoot.root, appFocus), button);

    try {
      const appRequest = appRoot.requestFocus("//App/Focusable", { timeout: 5000 });

      await expect(appRequest.promise).resolves.toBe(RequestStatus.Succeeded);
      expect(appFocus).toHaveBeenCalled();
      expect(parentRequest.status).toBe(RequestStatus.Waiting);
      parentRequest.cancel();
      await expect(parentRequest.promise).resolves.toBe(RequestStatus.Canceled);
    } finally {
      appIframe.remove();
    }
  });

  it("waits for a pending delegated focus result before starting the next app-wide request", async () => {
    const iframe = document.createElement("iframe");
    const localButton = document.createElement("button");
    document.body.append(iframe, localButton);
    const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
    const rootNode = new FoQueryRootNode(window);
    const local = new FoQueryParentNode("Local", rootNode.root);
    const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
      targetOrigin: "*",
      frameId: "card-frame",
    });
    rootNode.appendParent(frame);
    postMessageSpy.mockClear();
    rootNode.appendParent(local);
    local.appendLeaf(new FoQueryLeafNode(["LocalFocusable"], rootNode.root), localButton);
    dispatchFrameMessage(iframe, createTreeState("card-frame"));

    const remoteRequest = rootNode.requestFocus("//CardInIframe//Card/DefaultFocusable", {
      timeout: 5000,
    });
    const [messageData] = postMessageSpy.mock.calls[0];

    const localRequest = rootNode.requestFocus("//Local/LocalFocusable", { timeout: 5000 });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(remoteRequest.status).toBe(RequestStatus.Waiting);
    expect(localRequest.status).toBe(RequestStatus.Waiting);
    expect(document.activeElement).not.toBe(localButton);

    dispatchFrameMessage(iframe, {
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "focus-result",
      frameId: "card-frame",
      requestId: messageData.requestId,
      status: RequestStatus.Succeeded,
    });

    await expect(remoteRequest.promise).resolves.toBe(RequestStatus.Succeeded);
    await expect(localRequest.promise).resolves.toBe(RequestStatus.Succeeded);
    expect(document.activeElement).toBe(localButton);

    frame.remove();
    iframe.remove();
    localButton.remove();
  });

  it("cancels a pending delegated focus request after a short handoff timeout before starting the next request", async () => {
    const iframe = document.createElement("iframe");
    const localButton = document.createElement("button");
    document.body.append(iframe, localButton);
    const rootNode = new FoQueryRootNode(window);
    const local = new FoQueryParentNode("Local", rootNode.root);
    const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
      targetOrigin: "*",
      frameId: "card-frame",
    });
    rootNode.appendParent(frame);
    rootNode.appendParent(local);
    local.appendLeaf(new FoQueryLeafNode(["LocalFocusable"], rootNode.root), localButton);
    dispatchFrameMessage(iframe, createTreeState("card-frame"));

    const remoteRequest = rootNode.requestFocus("//CardInIframe//Card/DefaultFocusable", {
      timeout: 5000,
    });
    const localRequest = rootNode.requestFocus("//Local/LocalFocusable", { timeout: 5000 });

    await expect(remoteRequest.promise).resolves.toBe(RequestStatus.Canceled);
    expect(remoteRequest.diagnostics?.cancelReason).toBe("superseded");
    await expect(localRequest.promise).resolves.toBe(RequestStatus.Succeeded);
    expect(document.activeElement).toBe(localButton);

    frame.remove();
    iframe.remove();
    localButton.remove();
  });

  it("cancels a pending delegated focus request after a failed delegated result when another request is waiting", async () => {
    const iframe = document.createElement("iframe");
    const localButton = document.createElement("button");
    document.body.append(iframe, localButton);
    const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
    const rootNode = new FoQueryRootNode(window);
    const local = new FoQueryParentNode("Local", rootNode.root);
    const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
      targetOrigin: "*",
      frameId: "card-frame",
    });
    rootNode.appendParent(frame);
    postMessageSpy.mockClear();
    rootNode.appendParent(local);
    local.appendLeaf(new FoQueryLeafNode(["LocalFocusable"], rootNode.root), localButton);
    dispatchFrameMessage(iframe, createTreeState("card-frame"));

    const remoteRequest = rootNode.requestFocus("//CardInIframe//Card/DefaultFocusable", {
      timeout: 5000,
    });
    const [messageData] = postMessageSpy.mock.calls[0];
    const localRequest = rootNode.requestFocus("//Local/LocalFocusable", { timeout: 5000 });

    dispatchFrameMessage(iframe, {
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "focus-result",
      frameId: "card-frame",
      requestId: messageData.requestId,
      status: RequestStatus.Canceled,
    });

    await expect(remoteRequest.promise).resolves.toBe(RequestStatus.Canceled);
    expect(remoteRequest.diagnostics?.cancelReason).toBe("superseded");
    await expect(localRequest.promise).resolves.toBe(RequestStatus.Succeeded);
    expect(document.activeElement).toBe(localButton);

    frame.remove();
    iframe.remove();
    localButton.remove();
  });

  it("reports degradation and continues when a delegated iframe target disappears before focus result", async () => {
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
    const rootNode = new FoQueryRootNode(window);
    const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
      targetOrigin: "*",
      frameId: "card-frame",
    });
    try {
      rootNode.appendParent(frame);
      postMessageSpy.mockClear();
      dispatchFrameMessage(iframe, createTreeState("card-frame"));

      const request = rootNode.requestFocus("//CardInIframe//Card/DefaultFocusable", {
        timeout: 5000,
      });
      const [firstMessageData] = postMessageSpy.mock.calls[0];

      dispatchFrameMessage(iframe, createTreeStateWithoutFocusable("card-frame"));
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(request.status).toBe(RequestStatus.Waiting);
      expect(postMessageSpy.mock.calls[1][0]).toMatchObject({
        type: "cancel-focus",
        requestId: firstMessageData.requestId,
      });
      expect(request.diagnostics?.events.some((event) => event.type === "degraded")).toBe(true);

      dispatchFrameMessage(iframe, {
        source: FOQUERY_FRAME_MESSAGE_SOURCE,
        version: FOQUERY_FRAME_MESSAGE_VERSION,
        type: "focus-result",
        frameId: "card-frame",
        requestId: firstMessageData.requestId,
        status: RequestStatus.Succeeded,
      });
      await Promise.resolve();
      expect(request.status).toBe(RequestStatus.Waiting);
      dispatchFrameMessage(iframe, createTreeState("card-frame"));

      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(postMessageSpy).toHaveBeenCalledTimes(3);
      const [secondMessageData] = postMessageSpy.mock.calls[2];
      dispatchFrameMessage(iframe, {
        source: FOQUERY_FRAME_MESSAGE_SOURCE,
        version: FOQUERY_FRAME_MESSAGE_VERSION,
        type: "focus-result",
        frameId: "card-frame",
        requestId: secondMessageData.requestId,
        status: RequestStatus.Succeeded,
      });

      await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
    } finally {
      frame.remove();
      iframe.remove();
    }
  });

  it("times out a progressive cross-frame request when the iframe target never appears", async () => {
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
    const rootNode = new FoQueryRootNode(window);
    const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
      targetOrigin: "*",
      frameId: "card-frame",
    });
    rootNode.appendParent(frame);
    postMessageSpy.mockClear();

    const request = rootNode.requestFocus("//CardInIframe//MissingFocusable", {
      timeout: 100,
    });

    const status = await request.promise;

    expect(status).toBe(RequestStatus.TimedOut);
    expect(postMessageSpy).not.toHaveBeenCalled();

    frame.remove();
    iframe.remove();
  });

  it("times out after delegating when a child frame does not return a focus result", async () => {
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
    const rootNode = new FoQueryRootNode(window);
    const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
      targetOrigin: "*",
      frameId: "card-frame",
    });
    rootNode.appendParent(frame);
    postMessageSpy.mockClear();
    dispatchFrameMessage(iframe, createTreeState("card-frame"));

    const request = rootNode.requestFocus("//CardInIframe//Card/DefaultFocusable", {
      timeout: 100,
    });

    const status = await request.promise;

    expect(status).toBe(RequestStatus.TimedOut);
    expect(postMessageSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: "delegate-focus" }),
      "*",
    );

    frame.remove();
    iframe.remove();
  });

  it("routes requests to the matching iframe among multiple sibling iframes", async () => {
    const leftIframe = document.createElement("iframe");
    const rightIframe = document.createElement("iframe");
    document.body.append(leftIframe, rightIframe);
    const leftPostMessageSpy = vi.spyOn(leftIframe.contentWindow!, "postMessage");
    const rightPostMessageSpy = vi.spyOn(rightIframe.contentWindow!, "postMessage");
    const rootNode = new FoQueryRootNode(window);
    const leftFrame = new FoQueryIFrameParentNode("LeftFrame", rootNode.root, leftIframe, {
      targetOrigin: "*",
      frameId: "left-frame",
    });
    const rightFrame = new FoQueryIFrameParentNode("RightFrame", rootNode.root, rightIframe, {
      targetOrigin: "*",
      frameId: "right-frame",
    });
    rootNode.appendParent(leftFrame);
    rootNode.appendParent(rightFrame);
    leftPostMessageSpy.mockClear();
    rightPostMessageSpy.mockClear();
    dispatchFrameMessage(leftIframe, createTreeState("left-frame"));
    dispatchFrameMessage(rightIframe, createTreeState("right-frame"));

    const request = rootNode.requestFocus("//RightFrame//Card/DefaultFocusable");

    expect(leftPostMessageSpy).not.toHaveBeenCalled();
    const [messageData] = rightPostMessageSpy.mock.calls[0];
    expect(messageData).toMatchObject({
      type: "delegate-focus",
      xpath: "/*/Card/DefaultFocusable",
    });

    dispatchFrameMessage(rightIframe, {
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "focus-result",
      frameId: "right-frame",
      requestId: messageData.requestId,
      status: RequestStatus.Succeeded,
    });

    await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);

    leftFrame.remove();
    rightFrame.remove();
    leftIframe.remove();
    rightIframe.remove();
  });

  it("focuses local leaves when a child frame receives delegate-focus", async () => {
    const rootNode = new FoQueryRootNode(window);
    const card = new FoQueryParentNode("Card", rootNode.root);
    const button = document.createElement("button");
    const focusSpy = vi.spyOn(button, "focus");
    document.body.appendChild(button);
    rootNode.appendParent(card);
    card.appendLeaf(new FoQueryLeafNode(["DefaultFocusable"], rootNode.root), button);

    const postMessageSpy = vi.spyOn(window.parent, "postMessage");
    const connection = connectFoQueryChildFrame(rootNode, {
      parentOrigin: "*",
      frameId: "child-frame",
    });

    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          source: FOQUERY_FRAME_MESSAGE_SOURCE,
          version: FOQUERY_FRAME_MESSAGE_VERSION,
          type: "delegate-focus",
          frameId: "child-frame",
          requestId: "request-1",
          xpath: "//Card/DefaultFocusable",
        },
        origin: window.location.origin,
        source: window.parent,
      }),
    );

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(focusSpy).toHaveBeenCalled();
    expect(postMessageSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        source: FOQUERY_FRAME_MESSAGE_SOURCE,
        version: FOQUERY_FRAME_MESSAGE_VERSION,
        type: "focus-result",
        frameId: "child-frame",
        requestId: "request-1",
        status: RequestStatus.Succeeded,
      }),
      "*",
    );

    connection.dispose();
    button.remove();
  });

  it("posts child-originated requestFocus calls upward", async () => {
    const rootNode = new FoQueryRootNode(window);
    const postMessageSpy = vi.spyOn(window.parent, "postMessage");
    const connection = connectFoQueryChildFrame(rootNode, {
      parentOrigin: "*",
      frameId: "child-frame",
    });

    const request = rootNode.requestFocus("//Card/DefaultFocusable");

    expect(postMessageSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        source: FOQUERY_FRAME_MESSAGE_SOURCE,
        version: FOQUERY_FRAME_MESSAGE_VERSION,
        type: "request-focus",
        frameId: "child-frame",
        xpath: "//Card/DefaultFocusable",
      }),
      "*",
    );

    const [messageData] = postMessageSpy.mock.calls.find(
      ([data]) => data && typeof data === "object" && data.type === "request-focus",
    )!;

    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          source: FOQUERY_FRAME_MESSAGE_SOURCE,
          version: FOQUERY_FRAME_MESSAGE_VERSION,
          type: "focus-result",
          frameId: "child-frame",
          requestId: messageData.requestId,
          status: RequestStatus.Succeeded,
        },
        origin: window.location.origin,
        source: window.parent,
      }),
    );

    await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);

    connection.dispose();
  });

  it("rejects duplicate child-frame connections on the same root", () => {
    const rootNode = new FoQueryRootNode(window);
    const firstConnection = connectFoQueryChildFrame(rootNode, {
      parentOrigin: "*",
      frameId: "child-frame",
    });

    expect(() =>
      connectFoQueryChildFrame(rootNode, { parentOrigin: "*", frameId: "duplicate-child-frame" }),
    ).toThrow("FoQuery child frame root is already connected");

    firstConnection.dispose();

    const secondConnection = connectFoQueryChildFrame(rootNode, {
      parentOrigin: "*",
      frameId: "replacement-child-frame",
    });
    secondConnection.dispose();
  });

  it("forwards nested child iframe requestFocus calls upward with a transparent iframe path", () => {
    const rootNode = new FoQueryRootNode(window);
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const nestedFrame = new FoQueryIFrameParentNode("NestedFrame", rootNode.root, iframe, {
      targetOrigin: "*",
      frameId: "nested-frame",
    });
    rootNode.appendParent(nestedFrame);
    const postMessageSpy = vi.spyOn(window.parent, "postMessage");
    const connection = connectFoQueryChildFrame(rootNode, {
      parentOrigin: "*",
      frameId: "child-frame",
    });

    dispatchFrameMessage(iframe, {
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "request-focus",
      frameId: "nested-frame",
      requestId: "nested-request",
      xpath: "//DeepFocusable",
    });

    expect(postMessageSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        source: FOQUERY_FRAME_MESSAGE_SOURCE,
        version: FOQUERY_FRAME_MESSAGE_VERSION,
        type: "request-focus",
        frameId: "child-frame",
        xpath: "/Root/NestedFrame//DeepFocusable",
      }),
      "*",
    );

    connection.dispose();
    nestedFrame.remove();
    iframe.remove();
  });

  it("forwards multi-level nested child iframe requestFocus calls with the full local iframe chain", () => {
    const rootNode = new FoQueryRootNode(window);
    const levelOne = new FoQueryParentNode("LevelOne", rootNode.root);
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const levelTwoFrame = new FoQueryIFrameParentNode("LevelTwoFrame", rootNode.root, iframe, {
      targetOrigin: "*",
      frameId: "level-two-frame",
    });
    rootNode.appendParent(levelOne);
    levelOne.appendParent(levelTwoFrame);
    const postMessageSpy = vi.spyOn(window.parent, "postMessage");
    const connection = connectFoQueryChildFrame(rootNode, {
      parentOrigin: "*",
      frameId: "child-frame",
    });

    dispatchFrameMessage(iframe, {
      source: FOQUERY_FRAME_MESSAGE_SOURCE,
      version: FOQUERY_FRAME_MESSAGE_VERSION,
      type: "request-focus",
      frameId: "level-two-frame",
      requestId: "nested-request",
      xpath: "//LevelThreeFrame//DeepFocusable",
    });

    expect(postMessageSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        source: FOQUERY_FRAME_MESSAGE_SOURCE,
        version: FOQUERY_FRAME_MESSAGE_VERSION,
        type: "request-focus",
        frameId: "child-frame",
        xpath: "/Root/LevelOne/LevelTwoFrame//LevelThreeFrame//DeepFocusable",
      }),
      "*",
    );

    connection.dispose();
    levelTwoFrame.remove();
    iframe.remove();
  });

  it("covers root-routed focus moves across parent, sibling, and nested cross-origin iframes", async () => {
    const rootNode = new FoQueryRootNode(window);
    const header = new FoQueryParentNode("header", rootNode.root);
    const selected = createButton(document, "Header selected");
    const primaryIframe = createActualCrossOriginLeafFrame("actual-primary-frame");
    const siblingIframe = createActualCrossOriginLeafFrame("actual-sibling-frame");
    const nestedIframe = createActualCrossOriginNestedFrame(
      "actual-nested-primary-frame",
      "actual-nested-child-frame",
    );
    const primaryFrame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, primaryIframe, {
      frameId: "actual-primary-frame",
      targetOrigin: "*",
    });
    const siblingFrame = new FoQueryIFrameParentNode(
      "SecondaryCardInIframe",
      rootNode.root,
      siblingIframe,
      { frameId: "actual-sibling-frame", targetOrigin: "*" },
    );
    const nestedFrame = new FoQueryIFrameParentNode(
      "NestedCardInIframe",
      rootNode.root,
      nestedIframe,
      { frameId: "actual-nested-primary-frame", targetOrigin: "*" },
    );
    rootNode.appendParent(header);
    header.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), selected);
    rootNode.appendParent(primaryFrame);
    rootNode.appendParent(siblingFrame);
    rootNode.appendParent(nestedFrame);

    try {
      await waitForCondition(
        () => rootNode.query("//CardInIframe//Card/DefaultFocusable").length === 1,
      );
      await waitForCondition(
        () => rootNode.query("//SecondaryCardInIframe//Card/DefaultFocusable").length === 1,
      );
      await waitForCondition(
        () =>
          rootNode.query(
            "//NestedCardInIframe//Card/NestedArea/NestedCardInIframe//NestedCard/DeepFocusable",
          ).length === 1,
      );

      await expectRequestFocuses(
        rootNode.requestFocus("//header/SelectedItem", { timeout: 3000 }),
        document,
        selected,
      );
      await expect(
        rootNode.requestFocus("//CardInIframe//Card/DefaultFocusable", { timeout: 3000 }).promise,
      ).resolves.toBe(RequestStatus.Succeeded);
      await expect(
        rootNode.requestFocus("//SecondaryCardInIframe//Card/DefaultFocusable", { timeout: 3000 })
          .promise,
      ).resolves.toBe(RequestStatus.Succeeded);
      await expect(
        rootNode.requestFocus(
          "//NestedCardInIframe//Card/NestedArea/NestedCardInIframe//NestedCard/DeepFocusable",
          { timeout: 3000 },
        ).promise,
      ).resolves.toBe(RequestStatus.Succeeded);
    } finally {
      primaryFrame.remove();
      siblingFrame.remove();
      nestedFrame.remove();
      primaryIframe.remove();
      siblingIframe.remove();
      nestedIframe.remove();
      selected.remove();
    }
  });

  describe("corner cases", () => {
    function setUpDelegation() {
      const iframe = document.createElement("iframe");
      document.body.appendChild(iframe);
      const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
      const rootNode = new FoQueryRootNode(window);
      const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
        targetOrigin: "*",
        frameId: "card-frame",
      });
      rootNode.appendParent(frame);
      dispatchFrameMessage(iframe, createTreeState("card-frame"));
      postMessageSpy.mockClear();
      const delegations = () =>
        postMessageSpy.mock.calls
          .map(([data]) => data as { type: string; requestId: string })
          .filter((data) => data.type === "delegate-focus");
      const answer = (requestId: string, status: number, cancelReason?: string) =>
        dispatchFrameMessage(iframe, {
          source: FOQUERY_FRAME_MESSAGE_SOURCE,
          version: FOQUERY_FRAME_MESSAGE_VERSION,
          type: "focus-result",
          frameId: "card-frame",
          requestId,
          status,
          ...(cancelReason ? { cancelReason } : {}),
        });
      const requests: { cancel(): void }[] = [];
      const requestFocus = (xpath: string) => {
        const request = rootNode.requestFocus(xpath);
        requests.push(request);
        return request;
      };
      const dispose = () => {
        requests.forEach((request) => request.cancel());
        frame.remove();
        iframe.remove();
      };
      return { rootNode, iframe, frame, requestFocus, delegations, answer, dispose };
    }

    it("exhausts the replacement snapshot when the same pending target reports no candidates", async () => {
      const { iframe, requestFocus, delegations, answer, dispose } = setUpDelegation();
      try {
        const request = requestFocus("//CardInIframe//Card");
        dispatchFrameMessage(iframe, createTreeState("card-frame"));
        answer(delegations()[0].requestId, RequestStatus.NoCandidates);
        await Promise.resolve();
        expect(delegations()).toHaveLength(1);
        await expect(request.promise).resolves.toBe(RequestStatus.NoCandidates);
      } finally {
        dispose();
      }
    });

    it.each(["before request", "in check", "while waiting"])(
      "tries a live backup when the iframe disconnects %s",
      async (when) => {
        const { rootNode, iframe, frame, delegations, dispose } = setUpDelegation();
        const backup = createButton(document, "Backup");
        rootNode.appendLeaf(new FoQueryLeafNode(["Backup"], rootNode.root), backup);
        try {
          if (when === "before request") iframe.remove();
          if (when === "in check")
            frame.registerCheck(() => {
              iframe.remove();
              return true;
            });
          const request = rootNode.requestFocus("//DefaultFocusable | //Backup", { timeout: 500 });
          if (when === "while waiting") {
            expect(delegations()).toHaveLength(1);
            iframe.remove();
          } else {
            expect(delegations()).toHaveLength(0);
          }
          await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
          expect(document.activeElement).toBe(backup);
        } finally {
          dispose();
          backup.remove();
        }
      },
    );

    function connectedFrame() {
      const iframe = document.createElement("iframe");
      document.body.append(iframe);
      const parent = new FoQueryRootNode(window);
      const frame = new FoQueryIFrameParentNode("Frame", parent.root, iframe, {
        frameId: "connected",
        targetOrigin: "*",
        verifySource: false,
      });
      parent.appendParent(frame);
      const child = new FoQueryRootNode(iframe.contentWindow as Window & typeof globalThis);
      const row = new FoQueryParentNode("Row", child.root);
      child.appendParent(row);
      const item = createButton(iframe.contentDocument!, "Item");
      const leaf = new FoQueryLeafNode(["Item"], child.root);
      row.appendLeaf(leaf, item);
      const connection = connectFoQueryChildFrame(child, {
        frameId: "connected",
        parentOrigin: "*",
        verifySource: false,
      });
      function dispose() {
        connection.dispose();
        frame.remove();
        child.dispose();
        parent.dispose();
        iframe.remove();
      }
      return { parent, frame, child, row, item, leaf, dispose };
    }

    it.each(["//Frame/Row/Item", "//Item", "history(//Row)[1]"])(
      "withdraws a blocked %s before handing focus to the next local request",
      async (xpath) => {
        const { parent, child, item, leaf, dispose } = connectedFrame();
        const local = createButton(document, "Local");
        parent.appendLeaf(new FoQueryLeafNode(["Local"], parent.root), local);
        const check = vi.fn(() => false);
        leaf.registerCheck(check);
        try {
          item.focus();
          item.blur();
          const focus = vi.spyOn(item, "focus");
          const origin = xpath.startsWith("//Frame") ? parent : child;
          const request = origin.requestFocus(xpath, { timeout: 2000 });
          await waitForCondition(() => check.mock.calls.length > 0);
          const next = parent.requestFocus("//Local", { timeout: 1000 });
          await expect(next.promise).resolves.toBe(RequestStatus.Succeeded);
          // Release in the same turn as handoff, before another postMessage can arrive.
          check.mockReturnValue(true);
          child.root.notify(leaf.leaf);
          await expect(request.promise).resolves.toBe(RequestStatus.Canceled);
          expect(focus).not.toHaveBeenCalled();
          expect(document.activeElement).toBe(local);
        } finally {
          local.remove();
          dispose();
        }
      },
    );

    it("stops a delegated child request synchronously when its caller cancels", async () => {
      const { child, item, leaf, dispose } = connectedFrame();
      const check = vi.fn(() => false);
      leaf.registerCheck(check);
      const focus = vi.spyOn(item, "focus");
      try {
        const request = child.requestFocus("//Item", { timeout: 1000 });
        await waitForCondition(() => check.mock.calls.length > 0);
        request.cancel();
        check.mockReturnValue(true);
        child.root.notify(leaf.leaf);
        await expect(request.promise).resolves.toBe(RequestStatus.Canceled);
        expect(focus).not.toHaveBeenCalled();
      } finally {
        dispose();
      }
    });

    it.each(["//Item", "history(//Row)[1]"])(
      "rejects the return delegation of a synchronously canceled %s",
      async (xpath) => {
        const { parent, child, item, dispose } = connectedFrame();
        const coordinated = vi.spyOn(parent, "requestFocus");
        try {
          item.focus();
          item.blur();
          const focus = vi.spyOn(item, "focus");
          const request = child.requestFocus(xpath, { timeout: 1000 });
          request.cancel();
          await expect(request.promise).resolves.toBe(RequestStatus.Canceled);
          await waitForCondition(() => coordinated.mock.results.length > 0);
          await expect(coordinated.mock.results[0].value.promise).resolves.toBe(
            RequestStatus.Canceled,
          );
          expect(focus).not.toHaveBeenCalled();
        } finally {
          dispose();
        }
      },
    );

    it("does not let a stale positional delegation select a different row", async () => {
      const { parent, child, row, item, leaf, dispose } = connectedFrame();
      const enabled = new FoQueryParentNode("Enabled", child.root);
      row.appendParent(enabled);
      const other = new FoQueryParentNode("Row", child.root);
      child.appendParent(other);
      const next = createButton(item.ownerDocument, "Other");
      other.appendLeaf(new FoQueryLeafNode(["Item"], child.root), next);
      const focus = vi.spyOn(next, "focus");
      const check = vi.fn(() => false);
      leaf.registerCheck(check);
      try {
        const request = parent.requestFocus("//Frame/Row[Enabled]/Item", { timeout: 2000 });
        await waitForCondition(() => check.mock.calls.length > 0);
        row.remove();
        await waitForCondition(() => !request.diagnostics?.winner);
        expect(focus).not.toHaveBeenCalled();
        expect(request.status).toBe(RequestStatus.Waiting);
        other.appendParent(new FoQueryParentNode("Enabled", child.root));
        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        expect(focus).toHaveBeenCalledTimes(1);
      } finally {
        dispose();
      }
    });

    it("requires fresh approval for a replacement at the same path before delegation arrives", async () => {
      const { parent, frame, child, row, item, leaf, dispose } = connectedFrame();
      const next = createButton(item.ownerDocument, "Replacement");
      const focus = vi.spyOn(next, "focus");
      const check = vi.fn(() => false).mockReturnValueOnce(true);
      frame.registerCheck(check);
      try {
        await waitForCondition(() => parent.query("//Frame/Row/Item").length === 1);
        const request = parent.requestFocus("//Frame/Row/Item", { timeout: 2000 });
        leaf.remove();
        row.appendLeaf(new FoQueryLeafNode(["Item"], child.root), next);
        await waitForCondition(() => check.mock.calls.length > 1);
        expect(focus).not.toHaveBeenCalled();
        check.mockReturnValue(true);
        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        expect(focus).toHaveBeenCalledTimes(1);
      } finally {
        dispose();
      }
    });

    it("keeps a pending history restore scoped to its frame after sibling removal", async () => {
      const { parent, frame, child, item, leaf, dispose } = connectedFrame();
      const first = new FoQueryIFrameParentNode(
        "Frame",
        parent.root,
        document.createElement("iframe"),
        {
          targetOrigin: "*",
        },
      );
      frame.remove();
      parent.appendParent(first);
      parent.appendParent(frame);
      const check = vi.fn(() => false);
      leaf.registerCheck(check);
      try {
        item.focus();
        item.blur();
        await waitForCondition(() => parent.query("//Frame[2]/Row/Item").length === 1);
        const request = child.requestFocus("history(//Row)[1]", { timeout: 1500 });
        await waitForCondition(() => check.mock.calls.length > 0);
        first.remove();
        check.mockReturnValue(true);
        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        expect(item.ownerDocument.activeElement).toBe(item);
      } finally {
        first.remove();
        dispose();
      }
    });

    it("withdraws a delegated winner when its ancestor check closes", async () => {
      const { parent, frame, child, item, leaf, dispose } = connectedFrame();
      const ancestor = vi.fn(() => true);
      frame.registerCheck(ancestor);
      const check = vi.fn(() => false);
      leaf.registerCheck(check);
      const focus = vi.spyOn(item, "focus");
      try {
        const request = parent.requestFocus("//Frame/Row/Item", { timeout: 2000 });
        await waitForCondition(() => check.mock.calls.length > 0);
        ancestor.mockReturnValue(false);
        child.root.notify(leaf.leaf);
        await waitForCondition(() => ancestor.mock.results.some(({ value }) => !value));
        check.mockReturnValue(true);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(focus).not.toHaveBeenCalled();
        expect(request.status).toBe(RequestStatus.Waiting);
        ancestor.mockReturnValue(true);
        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        expect(focus).toHaveBeenCalledTimes(1);
      } finally {
        dispose();
      }
    });

    it.each(["mousedown", "focusin"])(
      "observes %s in the requesting document before delegation",
      async (interaction) => {
        const { child, item, frame, dispose } = connectedFrame();
        const visit = createButton(item.ownerDocument, "Visit");
        child.appendLeaf(new FoQueryLeafNode(["Visit"], child.root), visit);
        const check = vi.fn(() => false);
        frame.registerCheck(check);
        try {
          visit.focus();
          visit.blur();
          const focus = vi.spyOn(visit, "focus");
          const request = child.requestFocus("history(.)[1]", { timeout: 1000 });
          await waitForCondition(() => check.mock.calls.length > 0);
          if (interaction === "mousedown")
            item.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
          else item.focus();
          check.mockReturnValue(true);
          await expect(request.promise).resolves.toBe(RequestStatus.Canceled);
          await new Promise((resolve) => setTimeout(resolve, 100));
          expect(focus).not.toHaveBeenCalled();
        } finally {
          dispose();
        }
      },
    );

    it("discovers a detached registration inserted into an unobserved shadow root", async () => {
      const { parent, child, row, item, dispose } = connectedFrame();
      const doc = item.ownerDocument;
      const shadow = doc.body.appendChild(doc.createElement("div")).attachShadow({ mode: "open" });
      const late = doc.createElement("button");
      row.appendLeaf(new FoQueryLeafNode(["Late"], child.root), late);
      try {
        await waitForCondition(() => parent.query("//Frame/Row/Item").length === 1);
        await new Promise((resolve) => setTimeout(resolve, 350));
        expect(parent.query("//Frame/Row/Late")).toHaveLength(0);
        const request = parent.requestFocus("//Frame/Row/Late", { timeout: 1000 });
        shadow.append(late);
        expect(child.query("//Row/Late")).toHaveLength(1);
        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        expect(shadow.activeElement).toBe(late);
      } finally {
        dispose();
      }
    });

    it("coordinates child history in the app but restores the child's actual visit", async () => {
      const { parent, frame, child, row, item, dispose } = connectedFrame();
      const region = item.ownerDocument.createElement("section");
      item.ownerDocument.body.append(region);
      const visit = createButton(item.ownerDocument, "Unregistered");
      region.append(visit);
      const unbind = row.bindRegion(region);
      const check = vi.fn(() => true);
      frame.registerCheck(check);
      try {
        visit.focus();
        visit.blur();
        const xpath = "history(//Row)[1]";
        expect(child.query(xpath)).toEqual([visit]);
        const active = parent.requestFocus("//Missing", { timeout: 2000 });
        const request = child.requestFocus(xpath, { timeout: 1000 });
        await expect(active.promise).resolves.toBe(RequestStatus.Canceled);
        expect(active.diagnostics?.cancelReason).toBe("superseded");
        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        expect(check).toHaveBeenCalledWith(frame.iframe);
        expect(item.ownerDocument.activeElement).toBe(visit);
      } finally {
        unbind();
        dispose();
      }
    });

    it("routes nested history back through each requesting frame", async () => {
      const { parent, child, item, dispose } = connectedFrame();
      const iframe = item.ownerDocument.createElement("iframe");
      item.ownerDocument.body.append(iframe);
      const nested = new FoQueryIFrameParentNode("Nested", child.root, iframe, {
        frameId: "nested",
        targetOrigin: "*",
        verifySource: false,
      });
      child.appendParent(nested);
      const nestedRoot = new FoQueryRootNode(iframe.contentWindow as Window & typeof globalThis);
      const button = createButton(iframe.contentDocument!, "Nested item");
      nestedRoot.appendLeaf(new FoQueryLeafNode(["Item"], nestedRoot.root), button);
      const connection = connectFoQueryChildFrame(nestedRoot, {
        frameId: "nested",
        parentOrigin: "*",
        verifySource: false,
      });
      try {
        button.focus();
        button.blur();
        await waitForCondition(() => parent.query("//Frame/Nested/Item").length === 1);
        const active = parent.requestFocus("//Missing", { timeout: 2000 });
        const request = nestedRoot.requestFocus("history(.)[1]", { timeout: 1000 });
        await expect(active.promise).resolves.toBe(RequestStatus.Canceled);
        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        expect(button.ownerDocument.activeElement).toBe(button);
      } finally {
        connection.dispose();
        nested.remove();
        nestedRoot.dispose();
        dispose();
      }
    });

    it("cancels a blocked child request when only the outer predicate stops matching", async () => {
      const { parent, child, row, item, leaf, dispose } = connectedFrame();
      const enabled = new FoQueryParentNode("Enabled", child.root);
      row.appendParent(enabled);
      const check = vi.fn(() => false);
      leaf.registerCheck(check);
      const spy = vi.spyOn(item, "focus");
      try {
        const request = parent.requestFocus("//Frame/Row[Enabled]/Item", { timeout: 2000 });
        await waitForCondition(() => check.mock.calls.length > 0);
        enabled.remove();
        await waitForCondition(() => !request.diagnostics?.winner);
        check.mockReturnValue(true);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(spy).not.toHaveBeenCalled();
        expect(request.status).toBe(RequestStatus.Waiting);
        row.appendParent(enabled);
        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
      } finally {
        dispose();
      }
    });

    it.each(["light", "shadow"])(
      "publishes %s DOM disconnects and reconnects without changing sibling positions",
      async (mode) => {
        const { parent, child, row, item, dispose } = connectedFrame();
        const doc = item.ownerDocument;
        const container =
          mode === "shadow"
            ? doc.body.appendChild(doc.createElement("div")).attachShadow({ mode: "open" })
            : doc.body;
        container.append(item);
        const backup = createButton(item.ownerDocument, "Backup");
        row.appendLeaf(new FoQueryLeafNode(["Item"], child.root), backup);
        try {
          await waitForCondition(() => parent.query("//Frame/Row/Item").length === 2);
          const request = parent.requestFocus("//Frame/Row/Item[1]", { timeout: 1000 });
          await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
          // Wait past the initial snapshot retries; only DOM attachment changes below.
          await new Promise((resolve) => setTimeout(resolve, 350));
          item.remove();
          await waitForCondition(() => parent.query("//Frame/Row/Item").length === 1);
          expect(parent.query("//Frame/Row/Item[1]")).toHaveLength(0);
          expect(parent.query("//Frame/Row/Item[2]")[0].foQueryRemoteFrameRef?.childXPath).toBe(
            "/*/Row/Item[2]",
          );
          await expect(
            parent.requestFocus("//Frame/Row/Item", { timeout: 1000 }).promise,
          ).resolves.toBe(RequestStatus.Succeeded);
          expect(backup.ownerDocument.activeElement).toBe(backup);
          container.append(item);
          await waitForCondition(() => parent.query("//Frame/Row/Item").length === 2);
        } finally {
          dispose();
        }
      },
    );

    it("does not re-delegate to a frame target that has no focus candidates", async () => {
      const { requestFocus, delegations, answer, dispose } = setUpDelegation();
      try {
        // A remote parent: only the child knows whether it has a focus xpath.
        const request = requestFocus("//CardInIframe//Card");
        expect(delegations()).toHaveLength(1);

        for (let i = 0; i < 5 && request.status === RequestStatus.Waiting; i++) {
          const all = delegations();
          const last = all[all.length - 1];
          answer(last.requestId, RequestStatus.NoCandidates);
          await new Promise((resolve) => setTimeout(resolve, 0));
        }

        expect(delegations()).toHaveLength(1);
        await expect(request.promise).resolves.toBe(RequestStatus.NoCandidates);
      } finally {
        dispose();
      }
    });

    it("cancels when the user interacts inside the iframe instead of re-delegating", async () => {
      const { requestFocus, delegations, answer, dispose } = setUpDelegation();
      try {
        const request = requestFocus("//CardInIframe//Card/DefaultFocusable");
        answer(delegations()[0].requestId, RequestStatus.Canceled, "user-click");

        await expect(request.promise).resolves.toBe(RequestStatus.Canceled);
        expect(request.diagnostics!.cancelReason).toBe("user-click");
        expect(delegations()).toHaveLength(1);
      } finally {
        dispose();
      }
    });

    it("cancels a delegated request when the user focuses another candidate iframe", async () => {
      const iframeA = document.createElement("iframe");
      const iframeB = document.createElement("iframe");
      document.body.append(iframeA, iframeB);
      const postMessageSpy = vi.spyOn(iframeA.contentWindow!, "postMessage");
      const rootNode = new FoQueryRootNode(window);
      const frameA = new FoQueryIFrameParentNode("A", rootNode.root, iframeA, {
        targetOrigin: "*",
        frameId: "frame-a",
      });
      const frameB = new FoQueryIFrameParentNode("B", rootNode.root, iframeB, {
        targetOrigin: "*",
        frameId: "frame-b",
      });
      rootNode.appendParent(frameA);
      rootNode.appendParent(frameB);
      dispatchFrameMessage(iframeA, createTreeState("frame-a"));
      dispatchFrameMessage(iframeB, createTreeState("frame-b"));
      const request = rootNode.requestFocus("//Card/DefaultFocusable", { timeout: 5000 });

      try {
        expect(findMessage(postMessageSpy, "delegate-focus")).toHaveLength(1);

        iframeB.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));

        await expect(request.promise).resolves.toBe(RequestStatus.Canceled);
        expect(request.diagnostics!.cancelReason).toBe("focus-moved");
        expect(findMessage(postMessageSpy, "cancel-focus")).toHaveLength(1);
      } finally {
        request.cancel();
        frameA.remove();
        frameB.remove();
        iframeA.remove();
        iframeB.remove();
      }
    });

    it("does not send a reloaded child the results of its predecessor's requests", async () => {
      const iframe = document.createElement("iframe");
      document.body.appendChild(iframe);
      const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
      const rootNode = new FoQueryRootNode(window);
      const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
        targetOrigin: "*",
        frameId: "card-frame",
      });
      rootNode.appendParent(frame);
      const childRequestFocus = (requestId: string) =>
        dispatchFrameMessage(
          iframe,
          frameMessage({
            type: "request-focus",
            frameId: "card-frame",
            requestId,
            xpath: "//Missing",
            options: { timeout: 1000 },
          }),
        );

      try {
        childRequestFocus("request-1");
        dispatchFrameMessage(iframe, frameMessage({ type: "child-ready", frameId: "card-frame" }));
        // The reloaded document may reuse the id. Its request supersedes the previous one,
        // whose result must not answer it.
        childRequestFocus("request-1");
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(findMessage(postMessageSpy, "focus-result")).toHaveLength(0);
      } finally {
        dispatchFrameMessage(
          iframe,
          frameMessage({ type: "cancel-focus", frameId: "card-frame", requestId: "request-1" }),
        );
        frame.remove();
        iframe.remove();
      }
    });

    it("ignores protocol messages with malformed fields", () => {
      const iframe = document.createElement("iframe");
      document.body.appendChild(iframe);
      const rootNode = new FoQueryRootNode(window);
      const requestFocusSpy = vi.fn();
      rootNode.root.requestFocus = requestFocusSpy;
      const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
        targetOrigin: "*",
        frameId: "card-frame",
      });
      rootNode.appendParent(frame);
      const errors: unknown[] = [];
      const onError = (event: ErrorEvent) => {
        errors.push(event.error);
        event.preventDefault();
      };
      window.addEventListener("error", onError);

      try {
        dispatchFrameMessage(
          iframe,
          frameMessage({ type: "request-focus", frameId: "card-frame", requestId: "r", xpath: 42 }),
        );
        dispatchFrameMessage(
          iframe,
          frameMessage({ type: "request-focus", frameId: "card-frame", xpath: "//Card" }),
        );
        for (const options of [42, { timeout: "later" }, { focusOptions: false }]) {
          dispatchFrameMessage(
            iframe,
            frameMessage({
              type: "request-focus",
              frameId: "card-frame",
              requestId: "r",
              xpath: "//Card",
              options,
            }),
          );
        }

        expect(errors).toEqual([]);
        expect(requestFocusSpy).not.toHaveBeenCalled();
      } finally {
        window.removeEventListener("error", onError);
        frame.remove();
        iframe.remove();
      }
    });

    it("requires explicit origins", () => {
      const rootNode = new FoQueryRootNode(window);
      const iframe = document.createElement("iframe");
      const missing = {} as { targetOrigin: string; parentOrigin: string };

      expect(() => new FoQueryIFrameParentNode("Frame", rootNode.root, iframe, missing)).toThrow(
        /targetOrigin.*"\*"/,
      );
      expect(
        () =>
          new FoQueryIFrameParentNode(
            "Frame",
            rootNode.root,
            iframe,
            undefined as unknown as { targetOrigin: string },
          ),
      ).toThrow(TypeError);
      expect(() => connectFoQueryChildFrame(rootNode, missing)).toThrow(/parentOrigin.*"\*"/);
      expect(() => connectFoQueryChildFrame(rootNode, { parentOrigin: "" })).toThrow(TypeError);

      // A rejected call must not leave the root marked as connected.
      connectFoQueryChildFrame(rootNode, { parentOrigin: "*" }).dispose();
    });

    function frameMessage(data: Record<string, unknown>) {
      return {
        source: FOQUERY_FRAME_MESSAGE_SOURCE,
        version: FOQUERY_FRAME_MESSAGE_VERSION,
        ...data,
      };
    }

    function dispatchFromParent(data: unknown, source: MessageEventSource | null = window.parent) {
      window.dispatchEvent(
        new MessageEvent("message", { data, origin: window.location.origin, source }),
      );
    }

    function findMessage(spy: { mock: { calls: unknown[][] } }, type: string) {
      return spy.mock.calls
        .map(([data]) => data as { type?: string; requestId?: string })
        .filter((data) => data?.type === type);
    }

    it("tells the child to cancel a delegated request when the parent request is canceled", async () => {
      const iframe = document.createElement("iframe");
      document.body.appendChild(iframe);
      const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
      postMessageSpy.mockClear();
      const rootNode = new FoQueryRootNode(window);
      const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
        targetOrigin: "*",
        frameId: "card-frame",
      });
      rootNode.appendParent(frame);
      dispatchFrameMessage(iframe, createTreeState("card-frame"));

      try {
        const request = rootNode.requestFocus("//CardInIframe//Card/DefaultFocusable");
        const [delegateMessage] = findMessage(postMessageSpy, "delegate-focus");
        expect(delegateMessage).toBeDefined();

        request.cancel();
        await request.promise;
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(findMessage(postMessageSpy, "cancel-focus")).toEqual([
          expect.objectContaining({
            frameId: "card-frame",
            requestId: delegateMessage.requestId,
          }),
        ]);
      } finally {
        frame.remove();
        iframe.remove();
      }
    });

    it("does not send cancel-focus after the child already reported a focus result", async () => {
      const iframe = document.createElement("iframe");
      document.body.appendChild(iframe);
      const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
      postMessageSpy.mockClear();
      const rootNode = new FoQueryRootNode(window);
      const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
        targetOrigin: "*",
        frameId: "card-frame",
      });
      rootNode.appendParent(frame);
      dispatchFrameMessage(iframe, createTreeState("card-frame"));

      try {
        const request = rootNode.requestFocus("//CardInIframe//Card/DefaultFocusable");
        const [delegateMessage] = findMessage(postMessageSpy, "delegate-focus");
        dispatchFrameMessage(
          iframe,
          frameMessage({
            type: "focus-result",
            frameId: "card-frame",
            requestId: delegateMessage.requestId,
            status: RequestStatus.Succeeded,
          }),
        );

        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        frame.dispose();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(findMessage(postMessageSpy, "cancel-focus")).toHaveLength(0);
      } finally {
        frame.remove();
        iframe.remove();
      }
    });

    it("reports why a delegated request was canceled in the child", async () => {
      const rootNode = new FoQueryRootNode(window);
      const postMessageSpy = vi.spyOn(window.parent, "postMessage");
      postMessageSpy.mockClear();
      const connection = connectFoQueryChildFrame(rootNode, {
        parentOrigin: "*",
        frameId: "child-frame",
      });

      try {
        dispatchFromParent(
          frameMessage({
            type: "delegate-focus",
            frameId: "child-frame",
            requestId: "clicked-request",
            xpath: "//Missing",
          }),
        );
        document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(postMessageSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "focus-result",
            requestId: "clicked-request",
            status: RequestStatus.Canceled,
            cancelReason: "user-click",
          }),
          "*",
        );
      } finally {
        connection.dispose();
      }
    });

    it("stops a child's delegated request on cancel-focus so it cannot steal focus later", async () => {
      const rootNode = new FoQueryRootNode(window);
      const card = new FoQueryParentNode("Card", rootNode.root);
      rootNode.appendParent(card);
      const postMessageSpy = vi.spyOn(window.parent, "postMessage");
      postMessageSpy.mockClear();
      const connection = connectFoQueryChildFrame(rootNode, {
        parentOrigin: "*",
        frameId: "child-frame",
      });
      const button = createButton(document, "Late");
      const focusSpy = vi.spyOn(button, "focus");

      try {
        dispatchFromParent(
          frameMessage({
            type: "delegate-focus",
            frameId: "child-frame",
            requestId: "late-request",
            xpath: "//Card/LateFocusable",
          }),
        );
        dispatchFromParent(
          frameMessage({
            type: "cancel-focus",
            frameId: "child-frame",
            requestId: "late-request",
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 0));

        card.appendLeaf(new FoQueryLeafNode(["LateFocusable"], rootNode.root), button);
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(focusSpy).not.toHaveBeenCalled();
        expect(postMessageSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "focus-result",
            requestId: "late-request",
            status: RequestStatus.Canceled,
          }),
          "*",
        );
      } finally {
        connection.dispose();
        button.remove();
      }
    });

    it("cancels a child's pending delegated requests when the child connection is disposed", async () => {
      const rootNode = new FoQueryRootNode(window);
      const card = new FoQueryParentNode("Card", rootNode.root);
      rootNode.appendParent(card);
      const connection = connectFoQueryChildFrame(rootNode, {
        parentOrigin: "*",
        frameId: "child-frame",
      });
      const button = createButton(document, "Late");
      const focusSpy = vi.spyOn(button, "focus");

      try {
        dispatchFromParent(
          frameMessage({
            type: "delegate-focus",
            frameId: "child-frame",
            requestId: "late-request",
            xpath: "//Card/LateFocusable",
          }),
        );
        connection.dispose();

        card.appendLeaf(new FoQueryLeafNode(["LateFocusable"], rootNode.root), button);
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(focusSpy).not.toHaveBeenCalled();
      } finally {
        connection.dispose();
        button.remove();
      }
    });

    it("times out a child-originated request when the parent never answers", async () => {
      const rootNode = new FoQueryRootNode(window);
      const postMessageSpy = vi.spyOn(window.parent, "postMessage");
      postMessageSpy.mockClear();
      const connection = connectFoQueryChildFrame(rootNode, {
        parentOrigin: "*",
        frameId: "child-frame",
      });

      try {
        const request = rootNode.requestFocus("//Card/DefaultFocusable", { timeout: 30 });
        const [requestMessage] = findMessage(postMessageSpy, "request-focus");

        await expect(request.promise).resolves.toBe(RequestStatus.TimedOut);
        expect(findMessage(postMessageSpy, "cancel-focus")).toEqual([
          expect.objectContaining({ requestId: requestMessage.requestId }),
        ]);
      } finally {
        connection.dispose();
      }
    });

    it("tells the parent on dispose that it has nothing to focus and answers its requests", async () => {
      const rootNode = new FoQueryRootNode(window);
      const card = new FoQueryParentNode("Card", rootNode.root);
      rootNode.appendParent(card);
      const postMessageSpy = vi.spyOn(window.parent, "postMessage");
      const connection = connectFoQueryChildFrame(rootNode, {
        parentOrigin: "*",
        frameId: "child-frame",
      });

      try {
        dispatchFromParent(
          frameMessage({
            type: "delegate-focus",
            frameId: "child-frame",
            requestId: "pending-request",
            xpath: "//Card/Missing",
          }),
        );
        postMessageSpy.mockClear();

        connection.dispose();
        await new Promise((resolve) => setTimeout(resolve, 20));

        const posted = postMessageSpy.mock.calls.map(
          ([data]) =>
            data as {
              type: string;
              requestId?: string;
              status?: number;
              snapshot?: { children?: unknown[] };
            },
        );
        expect(posted.map((data) => data.type)).toEqual(["tree-state", "focus-result"]);
        expect(posted[0].snapshot!.children).toEqual([]);
        expect(posted[1]).toMatchObject({
          requestId: "pending-request",
          status: RequestStatus.Canceled,
        });
      } finally {
        connection.dispose();
      }
    });

    it("handles requests locally when the page is not embedded", async () => {
      const topLevelWindow: Window & typeof globalThis = new Proxy(window, {
        get(target, property) {
          if (property === "parent") return topLevelWindow;
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const rootNode = new FoQueryRootNode(topLevelWindow);
      const postMessageSpy = vi.spyOn(window, "postMessage");
      const connection = connectFoQueryChildFrame(rootNode, { parentOrigin: "*" });
      const button = createButton(document, "Local");

      try {
        rootNode.appendLeaf(new FoQueryLeafNode(["Local"], rootNode.root), button);
        const request = rootNode.requestFocus("//Local", { timeout: 1000 });

        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        expect(document.activeElement).toBe(button);
        expect(postMessageSpy).not.toHaveBeenCalled();
      } finally {
        connection.dispose();
        postMessageSpy.mockRestore();
        button.remove();
      }
    });

    it("does not throw when the iframe is removed before the connection is disposed", async () => {
      let parentWindow: Window | null = window.parent;
      const childWindow: Window & typeof globalThis = new Proxy(window, {
        get(target, property) {
          if (property === "parent") return parentWindow;
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const rootNode = new FoQueryRootNode(childWindow);
      const connection = connectFoQueryChildFrame(rootNode, { parentOrigin: "*" });
      const button = createButton(document, "Detached");

      try {
        // A removed iframe's window reports a null parent.
        parentWindow = null;
        rootNode.appendLeaf(new FoQueryLeafNode(["Detached"], rootNode.root), button);
        await Promise.resolve();
        await Promise.resolve();
        expect(() => connection.dispose()).not.toThrow();
      } finally {
        connection.dispose();
        button.remove();
      }
    });

    it.each(["cancel", "dispose root", "dispose connection"])(
      "propagates child request cancellation to the parent on %s",
      async (action) => {
        const rootNode = new FoQueryRootNode(window);
        const postMessageSpy = vi.spyOn(window.parent, "postMessage");
        postMessageSpy.mockClear();
        const connection = connectFoQueryChildFrame(rootNode, {
          parentOrigin: "*",
          frameId: "child-frame",
        });

        try {
          const request = rootNode.requestFocus("//Card/DefaultFocusable");
          const [requestMessage] = findMessage(postMessageSpy, "request-focus");

          if (action === "dispose root") rootNode.dispose();
          else if (action === "dispose connection") connection.dispose();
          else request.cancel();
          expect(request.status).toBe(RequestStatus.Canceled);
          request.cancel();

          await expect(request.promise).resolves.toBe(RequestStatus.Canceled);
          expect(findMessage(postMessageSpy, "cancel-focus")).toEqual([
            expect.objectContaining({
              frameId: "child-frame",
              requestId: requestMessage.requestId,
            }),
          ]);
        } finally {
          connection.dispose();
        }
      },
    );

    it("does not cancel an already completed child request on dispose", async () => {
      const rootNode = new FoQueryRootNode(window);
      const postMessageSpy = vi.spyOn(window.parent, "postMessage");
      postMessageSpy.mockClear();
      const connection = connectFoQueryChildFrame(rootNode, {
        parentOrigin: "*",
        frameId: "child-frame",
      });

      const request = rootNode.requestFocus("//Card/DefaultFocusable");
      const [{ requestId }] = findMessage(postMessageSpy, "request-focus");
      dispatchFromParent(
        frameMessage({
          type: "focus-result",
          frameId: "child-frame",
          requestId,
          status: RequestStatus.Succeeded,
        }),
      );
      connection.dispose();

      await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
      expect(findMessage(postMessageSpy, "cancel-focus")).toHaveLength(0);
    });

    it("settles requests through a stale connection without forwarding them", async () => {
      const root = new FoQueryRootNode(window);
      const connection = connectFoQueryChildFrame(root, { parentOrigin: "*" });
      connection.dispose();
      const request = connection.requestFocus("//Missing", { timeout: 100 });
      await expect(request.promise).resolves.toBe(RequestStatus.Canceled);
    });

    it("ignores nonterminal and unknown focus results", async () => {
      const root = new FoQueryRootNode(window);
      const spy = vi.spyOn(window.parent, "postMessage");
      spy.mockClear();
      const connection = connectFoQueryChildFrame(root, { parentOrigin: "*" });
      try {
        const request = connection.requestFocus("//Item", { timeout: 1000 });
        const [{ requestId }] = findMessage(spy, "request-focus");
        for (const status of [RequestStatus.Waiting, 99, RequestStatus.Succeeded]) {
          dispatchFromParent(
            frameMessage({ type: "focus-result", frameId: connection.frameId, requestId, status }),
          );
        }
        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
      } finally {
        connection.dispose();
        spy.mockRestore();
      }
    });

    it("cancels the coordinated parent request when the child cancels its request", async () => {
      const iframe = document.createElement("iframe");
      document.body.appendChild(iframe);
      const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
      postMessageSpy.mockClear();
      const rootNode = new FoQueryRootNode(window);
      const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
        targetOrigin: "*",
        frameId: "card-frame",
      });
      rootNode.appendParent(frame);
      const lateParent = new FoQueryParentNode("Late", rootNode.root);
      const button = createButton(document, "Late");
      const focusSpy = vi.spyOn(button, "focus");

      try {
        dispatchFrameMessage(
          iframe,
          frameMessage({
            type: "request-focus",
            frameId: "card-frame",
            requestId: "child-request",
            xpath: "/Late/Focusable",
          }),
        );
        dispatchFrameMessage(
          iframe,
          frameMessage({
            type: "cancel-focus",
            frameId: "card-frame",
            requestId: "child-request",
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 20));

        // The child completed its request when it canceled it; no result is sent back.
        expect(findMessage(postMessageSpy, "focus-result")).toHaveLength(0);

        rootNode.appendParent(lateParent);
        lateParent.appendLeaf(new FoQueryLeafNode(["Focusable"], rootNode.root), button);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(focusSpy).not.toHaveBeenCalled();
      } finally {
        lateParent.remove();
        frame.remove();
        iframe.remove();
        button.remove();
      }
    });

    it("re-delegates a pending request when the child frame reports it (re)loaded", async () => {
      const iframe = document.createElement("iframe");
      document.body.appendChild(iframe);
      const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
      postMessageSpy.mockClear();
      const rootNode = new FoQueryRootNode(window);
      const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
        targetOrigin: "*",
        frameId: "card-frame",
      });
      rootNode.appendParent(frame);
      dispatchFrameMessage(iframe, createTreeState("card-frame"));

      try {
        const request = rootNode.requestFocus("//CardInIframe//Card/DefaultFocusable", {
          timeout: 2000,
        });
        expect(findMessage(postMessageSpy, "delegate-focus")).toHaveLength(1);

        dispatchFrameMessage(iframe, frameMessage({ type: "child-ready", frameId: "card-frame" }));
        await Promise.resolve();
        expect(rootNode.query("//CardInIframe//Card")).toHaveLength(0);
        expect(findMessage(postMessageSpy, "delegate-focus")).toHaveLength(1);
        dispatchFrameMessage(iframe, createTreeState("card-frame"));
        await waitForCondition(() => findMessage(postMessageSpy, "delegate-focus").length === 2);

        const [first, second] = findMessage(postMessageSpy, "delegate-focus");
        expect(second.requestId).not.toBe(first.requestId);
        // The new child document never saw the first request, so no cancel is sent for it.
        expect(findMessage(postMessageSpy, "cancel-focus")).toHaveLength(0);

        dispatchFrameMessage(
          iframe,
          frameMessage({
            type: "focus-result",
            frameId: "card-frame",
            requestId: second.requestId,
            status: RequestStatus.Succeeded,
          }),
        );
        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
      } finally {
        frame.remove();
        iframe.remove();
      }
    });

    it("rejects messages from other windows when the iframe has no contentWindow", () => {
      const iframe = document.createElement("iframe");
      const rootNode = new FoQueryRootNode(window);
      const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
        targetOrigin: "*",
        frameId: "card-frame",
      });
      rootNode.appendParent(frame);

      try {
        expect(iframe.contentWindow).toBeNull();
        window.dispatchEvent(
          new MessageEvent("message", {
            data: createTreeState("card-frame"),
            origin: window.location.origin,
            source: window,
          }),
        );

        expect(rootNode.query("//CardInIframe//DefaultFocusable")).toHaveLength(0);
      } finally {
        frame.remove();
      }
    });

    it("ignores child-side messages that do not come from the parent window", async () => {
      const rootNode = new FoQueryRootNode(window);
      const card = new FoQueryParentNode("Card", rootNode.root);
      const button = createButton(document, "Target");
      const focusSpy = vi.spyOn(button, "focus");
      rootNode.appendParent(card);
      card.appendLeaf(new FoQueryLeafNode(["DefaultFocusable"], rootNode.root), button);
      const connection = connectFoQueryChildFrame(rootNode, {
        parentOrigin: "*",
        frameId: "child-frame",
      });

      try {
        dispatchFromParent(
          frameMessage({
            type: "delegate-focus",
            frameId: "child-frame",
            requestId: "spoofed",
            xpath: "//Card/DefaultFocusable",
          }),
          window,
        );
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(focusSpy).not.toHaveBeenCalled();
      } finally {
        connection.dispose();
      }

      const lenientConnection = connectFoQueryChildFrame(rootNode, {
        parentOrigin: "*",
        frameId: "child-frame",
        verifySource: false,
      });
      try {
        dispatchFromParent(
          frameMessage({
            type: "delegate-focus",
            frameId: "child-frame",
            requestId: "same-realm",
            xpath: "//Card/DefaultFocusable",
          }),
          window,
        );
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(focusSpy).toHaveBeenCalled();
      } finally {
        lenientConnection.dispose();
        button.remove();
      }
    });

    it("replaces snapshots for frame ids that contain CSS-special characters", () => {
      const iframe = document.createElement("iframe");
      document.body.appendChild(iframe);
      const rootNode = new FoQueryRootNode(window);
      const frameId = 'frame"]\\ [x';
      const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
        targetOrigin: "*",
        frameId,
      });
      rootNode.appendParent(frame);

      try {
        dispatchFrameMessage(iframe, createTreeState(frameId));
        dispatchFrameMessage(iframe, createTreeState(frameId));

        expect(rootNode.query("//CardInIframe//Card/DefaultFocusable")).toHaveLength(1);
      } finally {
        frame.remove();
        iframe.remove();
      }
    });

    it("keeps the previous snapshot when a malformed snapshot arrives", () => {
      const iframe = document.createElement("iframe");
      document.body.appendChild(iframe);
      const rootNode = new FoQueryRootNode(window);
      const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
        targetOrigin: "*",
        frameId: "card-frame",
      });
      rootNode.appendParent(frame);
      const listener = vi.fn();
      const unsubscribe = rootNode.root.subscribe(listener);

      try {
        dispatchFrameMessage(iframe, createTreeState("card-frame"));
        listener.mockClear();

        const malformedSnapshots: unknown[] = [
          null,
          "snapshot",
          { type: "parent", name: "invalid root", children: [] },
          { type: "parent", name: "Root", children: "nope" },
          { type: "parent", name: "Root", children: [{ type: "parent", name: "1 invalid" }] },
          { type: "parent", name: "Root", children: [{ type: "leaf" }] },
          {
            type: "parent",
            name: "Root",
            children: [{ type: "parent", name: "Ok", children: [null] }],
          },
        ];
        for (const snapshot of malformedSnapshots) {
          expect(() =>
            dispatchFrameMessage(
              iframe,
              frameMessage({ type: "tree-state", frameId: "card-frame", snapshot }),
            ),
          ).not.toThrow();
        }

        expect(rootNode.query("//CardInIframe//Card/DefaultFocusable")).toHaveLength(1);
        expect(rootNode.query("//CardInIframe/Ok")).toHaveLength(0);
        expect(listener).not.toHaveBeenCalled();
      } finally {
        unsubscribe();
        frame.remove();
        iframe.remove();
      }
    });

    it("sanitizes untrusted snapshot attribute values", () => {
      const iframe = document.createElement("iframe");
      document.body.appendChild(iframe);
      const rootNode = new FoQueryRootNode(window);
      const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
        targetOrigin: "*",
        frameId: "card-frame",
      });
      rootNode.appendParent(frame);

      try {
        dispatchFrameMessage(
          iframe,
          frameMessage({
            type: "tree-state",
            frameId: "card-frame",
            snapshot: {
              type: "parent",
              name: "Root",
              children: [
                { type: "bogus", name: "Weird", lastFocused: "soon" },
                { type: "leaf", name: "Leaf", lastFocused: Number.NaN },
              ],
            },
          }),
        );

        const [weird] = rootNode.query("//CardInIframe/Weird");
        const [leaf] = rootNode.query("//CardInIframe/Leaf");
        expect(weird.getAttribute("type")).toBe("parent");
        expect(weird.hasAttribute("lastFocused")).toBe(false);
        expect(leaf.getAttribute("type")).toBe("leaf");
        expect(leaf.hasAttribute("lastFocused")).toBe(false);
        expect(leaf.foQueryRemoteFrameRef?.lastFocused).toBeUndefined();
      } finally {
        frame.remove();
        iframe.remove();
      }
    });

    it("removes the remote snapshot on dispose so requests don't match unfocusable remote nodes", async () => {
      const iframe = document.createElement("iframe");
      document.body.appendChild(iframe);
      const rootNode = new FoQueryRootNode(window);
      const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
        targetOrigin: "*",
        frameId: "card-frame",
      });
      rootNode.appendParent(frame);
      dispatchFrameMessage(iframe, createTreeState("card-frame"));
      const listener = vi.fn();
      const unsubscribe = rootNode.root.subscribe(listener);

      try {
        frame.dispose();
        frame.dispose();

        expect(listener).toHaveBeenCalledTimes(1);
        expect(rootNode.query("//CardInIframe//DefaultFocusable")).toHaveLength(0);
        expect(rootNode.query("//CardInIframe")).toHaveLength(1);

        dispatchFrameMessage(iframe, createTreeState("card-frame"));
        expect(rootNode.query("//CardInIframe//DefaultFocusable")).toHaveLength(0);

        await expect(
          rootNode.requestFocus("//CardInIframe//Card/DefaultFocusable", { timeout: 50 }).promise,
        ).resolves.toBe(RequestStatus.TimedOut);
      } finally {
        unsubscribe();
        frame.remove();
        iframe.remove();
      }
    });

    describe("frame identity and lifecycle", () => {
      it("does not adopt a different document's id until its snapshot is valid", () => {
        const root = new FoQueryRootNode(window);
        const iframe = document.createElement("iframe");
        document.body.append(iframe);
        const frame = new FoQueryIFrameParentNode("Frame", root.root, iframe, {
          targetOrigin: "*",
        });
        root.appendParent(frame);
        try {
          dispatchFrameMessage(iframe, createTreeState("first"));
          dispatchFrameMessage(
            iframe,
            frameMessage({
              type: "tree-state",
              frameId: "second",
              snapshot: { type: "parent", name: "Root", children: [null] },
            }),
          );
          expect(frame.frameId).toBe("first");
          expect(root.query("//Frame/Card")).toHaveLength(1);
        } finally {
          frame.remove();
          iframe.remove();
        }
      });

      it("adopts the frameId announced by its own iframe when none is given", async () => {
        const leftIframe = createActualCrossOriginLeafFrame("left-document");
        const rightIframe = createActualCrossOriginLeafFrame("right-document");
        const rootNode = new FoQueryRootNode(window);
        const leftFrame = new FoQueryIFrameParentNode("Left", rootNode.root, leftIframe, {
          targetOrigin: "*",
        });
        const rightFrame = new FoQueryIFrameParentNode("Right", rootNode.root, rightIframe, {
          targetOrigin: "*",
        });
        rootNode.appendParent(leftFrame);
        rootNode.appendParent(rightFrame);

        try {
          await waitForCondition(
            () =>
              rootNode.query("//Left//Card/DefaultFocusable").length === 1 &&
              rootNode.query("//Right//Card/DefaultFocusable").length === 1,
          );
          expect(leftFrame.frameId).toBe("left-document");
          expect(rightFrame.frameId).toBe("right-document");

          // The child only answers delegate-focus messages carrying its own frameId.
          await expect(
            rootNode.requestFocus("//Right//Card/DefaultFocusable", { timeout: 1000 }).promise,
          ).resolves.toBe(RequestStatus.Succeeded);
        } finally {
          leftFrame.remove();
          rightFrame.remove();
          leftIframe.remove();
          rightIframe.remove();
        }
      });

      it("only adopts a frameId from its own iframe and never overrides an explicit one", () => {
        const explicitIframe = document.createElement("iframe");
        const unverifiedIframe = document.createElement("iframe");
        document.body.append(explicitIframe, unverifiedIframe);
        const rootNode = new FoQueryRootNode(window);
        const explicit = new FoQueryIFrameParentNode("Explicit", rootNode.root, explicitIframe, {
          targetOrigin: "*",
          frameId: "card-frame",
        });
        const unverified = new FoQueryIFrameParentNode(
          "Unverified",
          rootNode.root,
          unverifiedIframe,
          { targetOrigin: "*", verifySource: false },
        );
        rootNode.appendParent(explicit);
        rootNode.appendParent(unverified);
        const unverifiedId = unverified.frameId;

        try {
          dispatchFrameMessage(explicitIframe, createTreeState("other-frame"));
          expect(explicit.frameId).toBe("card-frame");
          expect(rootNode.query("//Explicit//DefaultFocusable")).toHaveLength(0);

          window.dispatchEvent(
            new MessageEvent("message", {
              data: createTreeState("another-frame"),
              origin: window.location.origin,
              source: window,
            }),
          );
          expect(unverified.frameId).toBe(unverifiedId);
          expect(rootNode.query("//Unverified//DefaultFocusable")).toHaveLength(0);
        } finally {
          explicit.remove();
          unverified.remove();
          explicitIframe.remove();
          unverifiedIframe.remove();
        }
      });

      it("re-delegates under the new frameId when its iframe loads a document with another frameId", async () => {
        const iframe = document.createElement("iframe");
        document.body.appendChild(iframe);
        const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
        const rootNode = new FoQueryRootNode(window);
        const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
          targetOrigin: "*",
        });
        rootNode.appendParent(frame);
        postMessageSpy.mockClear();

        try {
          dispatchFrameMessage(iframe, createTreeState("first-document"));
          expect(frame.frameId).toBe("first-document");
          const request = rootNode.requestFocus("//CardInIframe//Card/DefaultFocusable", {
            timeout: 2000,
          });
          expect(findMessage(postMessageSpy, "delegate-focus")).toEqual([
            expect.objectContaining({ frameId: "first-document" }),
          ]);

          dispatchFrameMessage(
            iframe,
            frameMessage({ type: "child-ready", frameId: "second-document" }),
          );
          expect(frame.frameId).toBe("second-document");
          expect(rootNode.query("//CardInIframe//DefaultFocusable")).toHaveLength(0);

          dispatchFrameMessage(iframe, createTreeState("second-document"));
          await waitForCondition(() => findMessage(postMessageSpy, "delegate-focus").length === 2);
          const second = findMessage(postMessageSpy, "delegate-focus")[1] as {
            frameId?: string;
            requestId?: string;
          };
          expect(second.frameId).toBe("second-document");
          expect(findMessage(postMessageSpy, "cancel-focus")).toHaveLength(0);

          dispatchFrameMessage(
            iframe,
            frameMessage({
              type: "focus-result",
              frameId: "second-document",
              requestId: second.requestId,
              status: RequestStatus.Succeeded,
            }),
          );
          await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        } finally {
          frame.remove();
          iframe.remove();
        }
      });

      it("asks the child for its tree when connected and reconnects after remove and re-append", async () => {
        const iframe = document.createElement("iframe");
        document.body.appendChild(iframe);
        const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
        postMessageSpy.mockClear();
        const rootNode = new FoQueryRootNode(window);
        const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
          targetOrigin: "*",
          frameId: "card-frame",
        });
        rootNode.appendParent(frame);

        try {
          expect(findMessage(postMessageSpy, "request-tree-state")).toEqual([
            expect.objectContaining({ frameId: "card-frame" }),
          ]);
          dispatchFrameMessage(iframe, createTreeState("card-frame"));

          frame.remove();
          expect(frame.node.iframeDelegateFocus).toBeUndefined();
          dispatchFrameMessage(iframe, createTreeState("card-frame"));
          expect(rootNode.query("//CardInIframe")).toHaveLength(0);

          postMessageSpy.mockClear();
          rootNode.appendParent(frame);
          expect(findMessage(postMessageSpy, "request-tree-state")).toHaveLength(1);
          expect(rootNode.query("//CardInIframe//DefaultFocusable")).toHaveLength(0);

          dispatchFrameMessage(iframe, createTreeState("card-frame"));
          const request = rootNode.requestFocus("//CardInIframe//Card/DefaultFocusable", {
            timeout: 5000,
          });
          const [delegateMessage] = findMessage(postMessageSpy, "delegate-focus");
          expect(delegateMessage).toBeDefined();
          dispatchFrameMessage(
            iframe,
            frameMessage({
              type: "focus-result",
              frameId: "card-frame",
              requestId: delegateMessage.requestId,
              status: RequestStatus.Succeeded,
            }),
          );
          await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        } finally {
          frame.remove();
          iframe.remove();
        }
      });

      it("does not reconnect after dispose()", () => {
        const iframe = document.createElement("iframe");
        document.body.appendChild(iframe);
        const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
        const rootNode = new FoQueryRootNode(window);
        const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
          targetOrigin: "*",
          frameId: "card-frame",
        });
        rootNode.appendParent(frame);

        try {
          expect(rootNode.getParentForElement(iframe)).toBe(frame.node);
          frame.dispose();
          frame.remove();
          postMessageSpy.mockClear();
          rootNode.appendParent(frame);
          expect(rootNode.getParentForElement(iframe)).toBeUndefined();

          expect(postMessageSpy).not.toHaveBeenCalled();
          expect(frame.node.iframeDelegateFocus).toBeUndefined();
          dispatchFrameMessage(iframe, createTreeState("card-frame"));
          expect(rootNode.query("//CardInIframe//DefaultFocusable")).toHaveLength(0);
        } finally {
          frame.remove();
          iframe.remove();
        }
      });

      it("does not ask an iframe for its tree while it shows a document of another origin", () => {
        const iframe = document.createElement("iframe");
        document.body.appendChild(iframe);
        const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
        postMessageSpy.mockClear();
        const rootNode = new FoQueryRootNode(window);
        const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
          frameId: "card-frame",
          targetOrigin: "https://child.example",
        });
        rootNode.appendParent(frame);

        try {
          expect(postMessageSpy).not.toHaveBeenCalled();
        } finally {
          frame.remove();
          iframe.remove();
        }
      });

      it("answers request-tree-state from the parent regardless of frameId", () => {
        const postMessageSpy = vi.spyOn(window.parent, "postMessage");
        const rootNode = new FoQueryRootNode(window);
        const connection = connectFoQueryChildFrame(rootNode, {
          parentOrigin: "*",
          frameId: "child-frame",
        });
        postMessageSpy.mockClear();

        try {
          dispatchFromParent(frameMessage({ type: "request-tree-state", frameId: "unknown" }));
          expect(findMessage(postMessageSpy, "tree-state")).toEqual([
            expect.objectContaining({ frameId: "child-frame" }),
          ]);

          postMessageSpy.mockClear();
          dispatchFromParent(
            frameMessage({ type: "request-tree-state", frameId: "unknown" }),
            window,
          );
          expect(postMessageSpy).not.toHaveBeenCalled();
        } finally {
          connection.dispose();
        }
      });

      it("coalesces synchronous tree changes into one tree-state message", async () => {
        const postMessageSpy = vi.spyOn(window.parent, "postMessage");
        const rootNode = new FoQueryRootNode(window);
        const connection = connectFoQueryChildFrame(rootNode, {
          parentOrigin: "*",
          frameId: "child-frame",
        });
        const card = new FoQueryParentNode("Card", rootNode.root);
        postMessageSpy.mockClear();

        try {
          rootNode.appendParent(card);
          for (let i = 0; i < 5; i++) {
            card.appendLeaf(
              new FoQueryLeafNode([`Item${i}`], rootNode.root),
              document.createElement("button"),
            );
          }
          expect(findMessage(postMessageSpy, "tree-state")).toHaveLength(0);

          await Promise.resolve();
          const posts = findMessage(postMessageSpy, "tree-state") as {
            snapshot?: { children?: { children?: unknown[] }[] };
          }[];
          expect(posts).toHaveLength(1);
          expect(posts[0].snapshot?.children?.[0]?.children).toHaveLength(5);

          // Dispose sends a final empty tree; later changes aren't sent.
          connection.dispose();
          card.remove();
          await Promise.resolve();
          const afterDispose = findMessage(postMessageSpy, "tree-state") as {
            snapshot?: { children?: unknown[] };
          }[];
          expect(afterDispose).toHaveLength(2);
          expect(afterDispose[1].snapshot?.children).toEqual([]);
        } finally {
          connection.dispose();
          card.remove();
        }
      });

      it("publishes a pending snapshot before a request that depends on it", async () => {
        const root = new FoQueryRootNode(window);
        const connection = connectFoQueryChildFrame(root, { parentOrigin: "*" });
        const spy = vi.spyOn(window.parent, "postMessage");
        spy.mockClear();
        try {
          root.appendLeaf(
            new FoQueryLeafNode(["NewItem"], root.root),
            document.createElement("button"),
          );
          const request = connection.requestFocus("//NewItem");
          await Promise.resolve();
          const messages = spy.mock.calls
            .map(([data]) => data)
            .filter((data) => data?.frameId === connection.frameId);
          expect(messages.map((data) => data.type)).toEqual(["tree-state", "request-focus"]);
          expect(messages[0].snapshot.children[0].name).toBe("NewItem");
          request.cancel();
        } finally {
          connection.dispose();
          spy.mockRestore();
        }
      });

      it("does not pick a remote candidate whose iframe element was collected", async () => {
        const iframe = document.createElement("iframe");
        document.body.appendChild(iframe);
        const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
        const rootNode = new FoQueryRootNode(window);
        const frame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
          targetOrigin: "*",
          frameId: "card-frame",
        });
        rootNode.appendParent(frame);
        dispatchFrameMessage(iframe, createTreeState("card-frame"));
        postMessageSpy.mockClear();
        const [remote] = rootNode.query(
          "//CardInIframe//DefaultFocusable",
        ) as Types.FoQueryXmlElement[];
        remote.foQueryRemoteFrameRef!.iframeElement = {
          deref: () => undefined,
        } as unknown as WeakRef<HTMLIFrameElement>;

        try {
          const request = rootNode.requestFocus("//CardInIframe//Card/DefaultFocusable", {
            timeout: 100,
          });
          await expect(request.promise).resolves.toBe(RequestStatus.TimedOut);
          expect(findMessage(postMessageSpy, "delegate-focus")).toHaveLength(0);
        } finally {
          frame.remove();
          iframe.remove();
        }
      });
    });

    describe("re-audit", () => {
      function createLeafTreeState(frameId: string, lastFocused: number) {
        return frameMessage({
          type: "tree-state",
          frameId,
          snapshot: {
            type: "parent",
            name: "FrameRoot",
            children: [
              {
                type: "parent",
                name: "Card",
                children: [{ type: "leaf", name: "DefaultFocusable", lastFocused }],
              },
            ],
          },
        });
      }

      it("re-delegates when the winner moves to another iframe announcing the same frameId", async () => {
        const left = document.createElement("iframe");
        const right = document.createElement("iframe");
        document.body.append(left, right);
        const leftSpy = vi.spyOn(left.contentWindow!, "postMessage");
        const rightSpy = vi.spyOn(right.contentWindow!, "postMessage");
        const rootNode = new FoQueryRootNode(window);
        const leftFrame = new FoQueryIFrameParentNode("Left", rootNode.root, left, {
          targetOrigin: "*",
          frameId: "shared",
        });
        const rightFrame = new FoQueryIFrameParentNode("Right", rootNode.root, right, {
          targetOrigin: "*",
          frameId: "shared",
        });
        rootNode.appendParent(leftFrame);
        rootNode.appendParent(rightFrame);
        dispatchFrameMessage(left, createLeafTreeState("shared", 7));
        dispatchFrameMessage(right, createLeafTreeState("shared", 1));
        leftSpy.mockClear();
        rightSpy.mockClear();

        try {
          const request = rootNode.requestFocus("//Card/DefaultFocusable");
          expect(findMessage(leftSpy, "delegate-focus")).toHaveLength(1);
          expect(findMessage(rightSpy, "delegate-focus")).toHaveLength(0);

          dispatchFrameMessage(right, createLeafTreeState("shared", 100));

          expect(findMessage(leftSpy, "cancel-focus")).toHaveLength(1);
          const [rightDelegate] = findMessage(rightSpy, "delegate-focus");
          expect(rightDelegate).toBeDefined();

          dispatchFrameMessage(
            right,
            frameMessage({
              type: "focus-result",
              frameId: "shared",
              requestId: rightDelegate.requestId,
              status: RequestStatus.Succeeded,
            }),
          );
          await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        } finally {
          leftFrame.dispose();
          rightFrame.dispose();
          left.remove();
          right.remove();
        }
      });

      it("posts a fresh tree-state when focus moves inside the child frame", async () => {
        const rootNode = new FoQueryRootNode(window);
        const button = createButton(document, "Leaf");
        const leaf = new FoQueryLeafNode(["Item"], rootNode.root);
        rootNode.appendLeaf(leaf, button);
        const postMessageSpy = vi.spyOn(window.parent, "postMessage");
        const connection = connectFoQueryChildFrame(rootNode, {
          parentOrigin: "*",
          frameId: "focus-frame",
        });

        try {
          // Let the initial tree-state announcements finish.
          await new Promise((resolve) => setTimeout(resolve, 400));
          postMessageSpy.mockClear();

          button.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
          button.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
          await new Promise((resolve) => setTimeout(resolve, 20));

          const states = findMessage(postMessageSpy, "tree-state") as unknown as {
            snapshot: SerializedFoQueryNode;
          }[];
          expect(leaf.leaf.lastFocused).toBeDefined();
          expect(states).toHaveLength(1);
          expect(states[0].snapshot.children?.[0]).toMatchObject({
            name: "Item",
            lastFocused: leaf.leaf.lastFocused,
          });

          connection.dispose();
          postMessageSpy.mockClear();
          button.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(findMessage(postMessageSpy, "tree-state")).toHaveLength(0);
        } finally {
          connection.dispose();
          leaf.remove();
          button.remove();
        }
      });
    });

    describe("frame paths", () => {
      function createFrame(rootNode: FoQueryRootNode, name: string, frameId: string) {
        const iframe = document.createElement("iframe");
        document.body.appendChild(iframe);
        const frame = new FoQueryIFrameParentNode(name, rootNode.root, iframe, {
          targetOrigin: "*",
          frameId,
        });
        const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
        return { iframe, frame, postMessageSpy };
      }

      function trackRequests(rootNode: FoQueryRootNode) {
        const requests: Types.Request[] = [];
        const requestFocus = rootNode.requestFocus.bind(rootNode);
        vi.spyOn(rootNode, "requestFocus").mockImplementation((xpath, options) => {
          const request = requestFocus(xpath, options);
          requests.push(request);
          return request;
        });
        return requests;
      }

      function childRequest(iframe: HTMLIFrameElement, frameId: string, xpath: string) {
        dispatchFrameMessage(iframe, {
          source: FOQUERY_FRAME_MESSAGE_SOURCE,
          version: FOQUERY_FRAME_MESSAGE_VERSION,
          type: "request-focus",
          frameId,
          requestId: `request-${Math.random()}`,
          xpath,
        });
      }

      it("answers an outstanding child request when the parent disconnects", async () => {
        const root = new FoQueryRootNode(window);
        const { iframe, frame, postMessageSpy } = createFrame(root, "Frame", "frame");
        root.appendParent(frame);
        try {
          childRequest(iframe, "frame", "//Late");
          frame.remove();
          await Promise.resolve();
          expect(findMessage(postMessageSpy, "focus-result")).toEqual([
            expect.objectContaining({ status: RequestStatus.Canceled }),
          ]);
        } finally {
          frame.dispose();
          iframe.remove();
        }
      });

      it("cancels an old document's pending focus when its iframe reloads", () => {
        const root = new FoQueryRootNode(window);
        const requests = trackRequests(root);
        const { iframe, frame } = createFrame(root, "Frame", "frame");
        root.appendParent(frame);
        dispatchFrameMessage(iframe, createTreeState("frame"));
        try {
          childRequest(iframe, "frame", "//Late");
          dispatchFrameMessage(iframe, frameMessage({ type: "child-ready", frameId: "frame" }));
          expect(requests[0].status).toBe(RequestStatus.Canceled);
        } finally {
          requests.forEach((request) => request.cancel());
          frame.remove();
          iframe.remove();
        }
      });

      it("keeps root tests and scopes each branch of a child union independently", () => {
        const root = new FoQueryRootNode(window, "App");
        const requests = trackRequests(root);
        const { iframe, frame, postMessageSpy } = createFrame(root, "Frame", "frame");
        root.appendParent(frame);
        dispatchFrameMessage(iframe, createTreeState("frame"));
        const local = createButton(document, "Local");
        const leaf = new FoQueryLeafNode(["DefaultFocusable"], root.root);
        root.appendLeaf(leaf, local);
        leaf.leaf.lastFocused = 100;
        try {
          childRequest(
            iframe,
            "frame",
            "/Other/Card/DefaultFocusable | /FrameRoot[false()]/Card/DefaultFocusable | //Card/Missing | //DefaultFocusable[false()]",
          );
          expect(findMessage(postMessageSpy, "delegate-focus")).toHaveLength(0);
          expect(root.query(requests[0].xpath)).toHaveLength(0);
          childRequest(iframe, "frame", "//Card/Missing | //DefaultFocusable | //Outside");
          expect(root.query(requests[1].xpath)).toEqual(
            root.query("//Frame/Card/DefaultFocusable"),
          );
          childRequest(iframe, "frame", "//DefaultFocusable | ");
          expect(root.query(requests[2].xpath)).toHaveLength(0);
        } finally {
          requests.forEach((request) => request.cancel());
          frame.remove();
          iframe.remove();
          local.remove();
        }
      });

      it("scopes grouped child paths before applying positional filters and trailing steps", () => {
        const root = new FoQueryRootNode(window, "App");
        const requests = trackRequests(root);
        const { iframe, frame } = createFrame(root, "Frame", "frame");
        root.appendLeaf(
          new FoQueryLeafNode(["DefaultFocusable"], root.root),
          document.createElement("button"),
        );
        root.appendParent(frame);
        dispatchFrameMessage(iframe, createTreeState("frame"));
        try {
          const expected = root.query("./Frame/Card/DefaultFocusable");
          expect(expected).toHaveLength(1);
          for (const path of [
            "(//DefaultFocusable)[1]",
            "(./Card | /FrameRoot/Other)[last()]/DefaultFocusable",
            "((//Card[contains('a)b', ')')] | ./Other)/DefaultFocusable)[1]",
          ]) {
            childRequest(iframe, "frame", path);
            expect(root.query(requests[requests.length - 1].xpath), path).toEqual(expected);
          }
        } finally {
          requests.forEach((request) => request.cancel());
          frame.remove();
          iframe.remove();
        }
      });

      it("scopes a child request to its own frame, not every node with the same path", async () => {
        const rootNode = new FoQueryRootNode(window, "Root");
        const requests = trackRequests(rootNode);
        const content = new FoQueryParentNode("content", rootNode.root);
        rootNode.appendParent(content);
        const { iframe, frame, postMessageSpy } = createFrame(rootNode, "Frame", "frame");
        content.appendParent(frame);
        dispatchFrameMessage(iframe, createTreeState("frame"));

        // A local subtree whose path ends like the frame's: //content/Frame//Card/DefaultFocusable
        const other = new FoQueryParentNode("other", rootNode.root);
        const otherContent = new FoQueryParentNode("content", rootNode.root);
        const otherFrame = new FoQueryParentNode("Frame", rootNode.root);
        const otherCard = new FoQueryParentNode("Card", rootNode.root);
        rootNode.appendParent(other);
        other.appendParent(otherContent);
        otherContent.appendParent(otherFrame);
        otherFrame.appendParent(otherCard);
        const local = createButton(document, "Local");
        const localLeaf = new FoQueryLeafNode(["DefaultFocusable"], rootNode.root);
        otherCard.appendLeaf(localLeaf, local);
        localLeaf.leaf.lastFocused = 100;
        postMessageSpy.mockClear();

        try {
          childRequest(iframe, "frame", "//Card/DefaultFocusable");
          await new Promise((resolve) => setTimeout(resolve, 20));

          expect(requests.map((request) => request.xpath)).toEqual([
            "/Root/content/Frame//Card/DefaultFocusable",
          ]);
          expect(document.activeElement).not.toBe(local);
          expect(findMessage(postMessageSpy, "delegate-focus")).toEqual([
            expect.objectContaining({ xpath: "/*/Card/DefaultFocusable" }),
          ]);
        } finally {
          requests.forEach((request) => request.cancel());
          frame.dispose();
          iframe.remove();
          local.remove();
        }
      });

      it("scopes a child request to its own frame among same-named sibling frames", async () => {
        const rootNode = new FoQueryRootNode(window, "Root");
        const requests = trackRequests(rootNode);
        const first = createFrame(rootNode, "Frame", "first");
        const second = createFrame(rootNode, "Frame", "second");
        rootNode.appendParent(first.frame);
        rootNode.appendParent(second.frame);
        const firstState = createTreeState("first");
        firstState.snapshot.children[0].children[0].lastFocused = 100;
        dispatchFrameMessage(first.iframe, firstState);
        dispatchFrameMessage(second.iframe, createTreeState("second"));
        first.postMessageSpy.mockClear();
        second.postMessageSpy.mockClear();

        try {
          childRequest(second.iframe, "second", "//Card/DefaultFocusable");
          await new Promise((resolve) => setTimeout(resolve, 20));

          expect(requests.map((request) => request.xpath)).toEqual([
            "/Root/Frame[2]//Card/DefaultFocusable",
          ]);
          expect(findMessage(first.postMessageSpy, "delegate-focus")).toHaveLength(0);
          expect(findMessage(second.postMessageSpy, "delegate-focus")).toHaveLength(1);
        } finally {
          requests.forEach((request) => request.cancel());
          first.frame.dispose();
          second.frame.dispose();
          first.iframe.remove();
          second.iframe.remove();
        }
      });

      it("maps a child's absolute path from its root onto the frame", async () => {
        const rootNode = new FoQueryRootNode(window, "Root");
        const requests = trackRequests(rootNode);
        const { iframe, frame, postMessageSpy } = createFrame(rootNode, "Frame", "frame");
        rootNode.appendParent(frame);
        dispatchFrameMessage(iframe, createTreeState("frame"));
        postMessageSpy.mockClear();

        try {
          childRequest(iframe, "frame", "/FrameRoot/Card/DefaultFocusable");
          await new Promise((resolve) => setTimeout(resolve, 20));

          expect(requests.map((request) => request.xpath)).toEqual([
            "/Root/Frame/Card/DefaultFocusable",
          ]);

          expect(findMessage(postMessageSpy, "delegate-focus")).toEqual([
            expect.objectContaining({ xpath: "/*/Card/DefaultFocusable" }),
          ]);
        } finally {
          requests.forEach((request) => request.cancel());
          frame.dispose();
          iframe.remove();
        }
      });

      it("delegates paths that select exactly the chosen element in the child", () => {
        const childRoot = new FoQueryRootNode(window, "FrameRoot");
        const nested = new FoQueryParentNode("Nested", childRoot.root);
        const card = new FoQueryParentNode("Card", childRoot.root);
        const nestedCard = new FoQueryParentNode("Card", childRoot.root);
        childRoot.appendParent(card);
        childRoot.appendParent(nested);
        nested.appendParent(nestedCard);
        const elements: HTMLButtonElement[] = [];
        for (const parent of [card, card, nestedCard]) {
          const button = createButton(document, "Item");
          elements.push(button);
          parent.appendLeaf(new FoQueryLeafNode(["Item"], childRoot.root), button);
        }
        const rootNode = new FoQueryRootNode(window, "Root");
        const { iframe, frame } = createFrame(rootNode, "Frame", "frame");
        rootNode.appendParent(frame);

        try {
          dispatchFrameMessage(iframe, {
            source: FOQUERY_FRAME_MESSAGE_SOURCE,
            version: FOQUERY_FRAME_MESSAGE_VERSION,
            type: "tree-state",
            frameId: "frame",
            snapshot: serializeFoQueryTree(childRoot.root.xmlElement),
          });

          const remoteItems = rootNode.query("//Frame//Item");
          const childItems = childRoot.query("//Item");
          expect(remoteItems).toHaveLength(3);
          expect(remoteItems.map((item) => item.foQueryRemoteFrameRef!.childXPath)).toEqual([
            "/*/Card/Item[1]",
            "/*/Card/Item[2]",
            "/*/Nested/Card/Item",
          ]);
          remoteItems.forEach((item, index) => {
            expect(childRoot.query(item.foQueryRemoteFrameRef!.childXPath)).toEqual([
              childItems[index],
            ]);
          });
        } finally {
          frame.dispose();
          iframe.remove();
          elements.forEach((element) => element.remove());
        }
      });
    });
  });
});
