/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import { describe, it, expect } from "vitest";
import { FOQUERY_FRAME_MESSAGE_SOURCE, FOQUERY_FRAME_MESSAGE_VERSION } from "foquery/iframe";
import { FoQueryDOMRoot } from "./foquery-dom-root";
import { appendIFrameParent, connectFoQueryDOMChildFrame } from "./iframe";

describe("foquery-dom iframe support", () => {
  it("connects a child frame to the live DOM root and restores it on disconnect", () => {
    const root = new FoQueryDOMRoot(document.createElement("div"));
    const original = root.root.requestFocus;
    const connection = connectFoQueryDOMChildFrame(root, { parentOrigin: "*" });
    try {
      expect(root.root.requestFocus).toBe(connection.requestFocus);
      connection.dispose();
      expect(root.root.requestFocus).toBe(original);
    } finally {
      connection.dispose();
      root.dispose();
    }
  });

  it("disconnects iframe parents when the DOM root is disposed", () => {
    const container = document.createElement("div");
    const iframe = document.createElement("iframe");
    container.append(iframe);
    const root = new FoQueryDOMRoot(container);
    const frame = appendIFrameParent(root, iframe, "Frame", { targetOrigin: "*" });
    try {
      root.dispose();
      expect(frame.node.iframeDelegateFocus).toBeUndefined();
      expect(iframe.hasAttribute("data-foquery-iframe-parent")).toBe(false);
    } finally {
      frame.remove();
    }
  });

  it("disconnects iframe bindings when removing a logical ancestor", () => {
    const container = document.createElement("div");
    const iframe = container.appendChild(document.createElement("iframe"));
    const root = new FoQueryDOMRoot(container);
    try {
      const panel = root.appendParent(container, "Panel");
      const frame = appendIFrameParent(panel, iframe, "Frame", { targetOrigin: "*" });
      panel.remove();
      expect(frame.node.iframeDelegateFocus).toBeUndefined();
      expect(iframe.hasAttribute("data-foquery-iframe-parent")).toBe(false);
    } finally {
      root.dispose();
    }
  });

  it("appends an iframe-backed parent and imports child tree state", () => {
    const container = document.createElement("div");
    const iframe = document.createElement("iframe");
    document.body.appendChild(container);
    container.appendChild(iframe);
    const domRoot = new FoQueryDOMRoot(container);
    const messageEl = document.createElement("div");
    container.appendChild(messageEl);
    const message = domRoot.appendParent(messageEl, "message");

    const frame = appendIFrameParent(message, iframe, "CardInIframe", {
      targetOrigin: "*",
      frameId: "card-frame",
    });

    window.dispatchEvent(
      new MessageEvent("message", {
        source: iframe.contentWindow,
        origin: window.location.origin,
        data: {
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
                children: [{ type: "leaf", name: "DefaultFocusable" }],
              },
            ],
          },
        },
      }),
    );

    expect(iframe.getAttribute("data-foquery-parent")).toBe("CardInIframe");
    expect(iframe.getAttribute("data-foquery-iframe-parent")).toBe("card-frame");
    expect(domRoot.query("//message/CardInIframe//Card/DefaultFocusable")).toHaveLength(1);

    frame.remove();
    domRoot.dispose();
    container.remove();
  });

  it("reflects a frameId adopted from the child document in the iframe attribute", () => {
    const container = document.createElement("div");
    const iframe = document.createElement("iframe");
    document.body.appendChild(container);
    container.appendChild(iframe);
    const domRoot = new FoQueryDOMRoot(container);
    const frame = appendIFrameParent(domRoot, iframe, "CardInIframe", { targetOrigin: "*" });

    try {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe.contentWindow,
          origin: window.location.origin,
          data: {
            source: FOQUERY_FRAME_MESSAGE_SOURCE,
            version: FOQUERY_FRAME_MESSAGE_VERSION,
            type: "child-ready",
            frameId: "child-document",
          },
        }),
      );

      expect(frame.frameId).toBe("child-document");
      expect(iframe.getAttribute("data-foquery-iframe-parent")).toBe("child-document");
    } finally {
      frame.remove();
      domRoot.dispose();
      container.remove();
    }
  });

  it("auto-removes an iframe parent when its iframe element is removed from the root", async () => {
    const container = document.createElement("div");
    const iframe = document.createElement("iframe");
    document.body.appendChild(container);
    const domRoot = new FoQueryDOMRoot(container);
    const messageEl = document.createElement("div");
    container.appendChild(messageEl);
    messageEl.appendChild(iframe);
    const message = domRoot.appendParent(messageEl, "message");
    appendIFrameParent(message, iframe, "CardInIframe", {
      targetOrigin: "*",
      frameId: "removed-frame",
    });

    try {
      expect(domRoot.query("//message/CardInIframe")).toHaveLength(1);

      iframe.remove();
      await new Promise((r) => setTimeout(r, 0));

      expect(domRoot.query("//message/CardInIframe")).toHaveLength(0);
      expect(iframe.hasAttribute("data-foquery-iframe-parent")).toBe(false);
      expect(domRoot.query("//message")).toHaveLength(1);
    } finally {
      domRoot.dispose();
      container.remove();
    }
  });
});
