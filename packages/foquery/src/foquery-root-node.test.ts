/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import { describe, it, expect, vi } from "vitest";
import { FoQueryRootNode } from "./foquery-root-node";
import { FoQueryLeafNode } from "./foquery-leaf-node";
import { FoQueryParentNode } from "./foquery-parent-node";
import { RequestStatus } from "./consts";

describe("FoQueryRootNode", () => {
  it("resolves leaf descendants within the current root and attached subtree", () => {
    const root = new FoQueryRootNode(window);
    const other = new FoQueryRootNode(window);
    const panel = new FoQueryParentNode("Panel", root.root);
    const section = new FoQueryParentNode("Section", root.root);
    const leaf = new FoQueryLeafNode(["Editor"], root.root);
    const shared = new FoQueryLeafNode(["Other"], other.root);
    const editor = document.createElement("div");
    const input = editor.appendChild(document.createElement("input"));
    root.appendParent(panel);
    panel.appendParent(section);
    section.appendLeaf(leaf, editor);
    other.appendLeaf(shared, editor);

    expect(root.getParentForElement(input)).toBe(section.node);
    expect(other.getParentForElement(input)).toBe(other.root);
    panel.remove();
    expect(root.getParentForElement(input)).toBeUndefined();
    root.appendParent(panel);
    expect(root.getParentForElement(editor)).toBe(section.node);
    leaf.remove();
    expect(root.getParentForElement(input)).toBeUndefined();
    expect(other.getParentForElement(input)).toBe(other.root);
    shared.remove();
  });

  it("creates a root node with default name", () => {
    const rootNode = new FoQueryRootNode(window);
    const root = rootNode.root;

    expect(root.name).toBe("Root");
    expect(root.xmlDoc).toBeInstanceOf(Document);
    expect(root.xmlElement.tagName).toBe("Root");
    expect(root.parent).toBeUndefined();
    expect(root.children.size).toBe(0);
    expect(root.leafs.size).toBe(0);
    expect(root.lastFocused).toBeUndefined();
  });

  it("creates a root node with custom name", () => {
    const rootNode = new FoQueryRootNode(window, "App");
    expect(rootNode.root.name).toBe("App");
    expect(rootNode.root.xmlElement.tagName).toBe("App");
  });

  it("subscribe returns an unsubscribe function", () => {
    const rootNode = new FoQueryRootNode(window);
    const callback = vi.fn();

    const unsubscribe = rootNode.root.subscribe(callback);

    rootNode.root.notify(rootNode.root);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith(rootNode.root, undefined);

    unsubscribe();

    rootNode.root.notify(rootNode.root);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("does not dispatch a mutation twice when a subscriber re-subscribes", () => {
    const { root } = new FoQueryRootNode(window);
    const listener = vi.fn(() => {
      if (listener.mock.calls.length !== 1) return;
      unsubscribe();
      root.subscribe(listener);
    });
    const unsubscribe = root.subscribe(listener);
    root.notify(root);
    expect(listener).toHaveBeenCalledTimes(1);
    root.notify(root);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("notify forwards removed flag to subscribers", () => {
    const rootNode = new FoQueryRootNode(window);
    const callback = vi.fn();

    rootNode.root.subscribe(callback);
    rootNode.root.notify(rootNode.root, true);

    expect(callback).toHaveBeenCalledWith(rootNode.root, true);
  });

  it("supports multiple subscribers", () => {
    const rootNode = new FoQueryRootNode(window);
    const cb1 = vi.fn();
    const cb2 = vi.fn();

    rootNode.root.subscribe(cb1);
    rootNode.root.subscribe(cb2);

    rootNode.root.notify(rootNode.root);

    expect(cb1).toHaveBeenCalledTimes(1);
    expect(cb2).toHaveBeenCalledTimes(1);
  });

  it("cancels a queued parent request on disposal without canceling another root's work", async () => {
    const root = new FoQueryRootNode(window);
    const parent = new FoQueryParentNode("Panel", root.root);
    root.appendParent(parent);
    const other = new FoQueryRootNode(window);
    const first = other.requestFocus("//Missing");
    const queued = parent.requestFocus("./Item");
    try {
      root.dispose();
      expect(queued.status).toBe(RequestStatus.Canceled);
      await first.promise;
      const next = other.requestFocus("//Other");
      try {
        root.dispose();
        expect(next.status).toBe(RequestStatus.Waiting);
      } finally {
        next.cancel();
        await next.promise;
      }
    } finally {
      queued.cancel();
      await queued.promise;
    }
  });

  it("rootNode.requestFocus is a function", () => {
    const rootNode = new FoQueryRootNode(window);
    expect(typeof rootNode.requestFocus).toBe("function");
  });

  it("root.query is a function", () => {
    const rootNode = new FoQueryRootNode(window);
    expect(typeof rootNode.query).toBe("function");
    expect(rootNode.query("//nonexistent").length).toBe(0);
  });

  it("isolates a throwing subscriber from the other subscribers and the tree mutation", () => {
    const rootNode = new FoQueryRootNode(window);
    const error = new Error("subscriber failed");
    const reportErrorSpy = vi.spyOn(window, "reportError").mockImplementation(() => {});
    const after = vi.fn();
    rootNode.root.subscribe(() => {
      throw error;
    });
    rootNode.root.subscribe(after);

    try {
      expect(() => rootNode.root.notify(rootNode.root)).not.toThrow();
      expect(after).toHaveBeenCalledTimes(1);
      expect(reportErrorSpy).toHaveBeenCalledWith(error);
    } finally {
      reportErrorSpy.mockRestore();
    }
  });

  it("evaluates relative XPaths in query() from the root element, like requestFocus()", async () => {
    const rootNode = new FoQueryRootNode(window);
    const button = document.createElement("button");
    document.body.appendChild(button);
    const leaf = new FoQueryLeafNode(["Item"], rootNode.root);
    rootNode.appendLeaf(leaf, button);

    try {
      expect(rootNode.query("Item")).toEqual([...leaf.leaf.xmlElements.values()]);
      expect(rootNode.query("./Item")).toHaveLength(1);
      await expect(rootNode.requestFocus("Item").promise).resolves.toBe(RequestStatus.Succeeded);
    } finally {
      leaf.remove();
      button.remove();
    }
  });
});
