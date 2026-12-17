/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import { describe, it, expect, onTestFinished, vi } from "vitest";
import { FoQueryRootNode } from "./foquery-root-node";
import { FoQueryParentNode } from "./foquery-parent-node";
import { FoQueryLeafNode } from "./foquery-leaf-node";

function mountButton() {
  const button = document.body.appendChild(document.createElement("button"));
  onTestFinished(() => button.remove());
  return button;
}

describe("FoQueryLeafNode", () => {
  it("immediately tracks focus already inside a newly registered shadow-tree leaf", () => {
    const root = new FoQueryRootNode(window);
    const host = document.createElement("div");
    document.body.append(host);
    const shadow = host.attachShadow({ mode: "open" });
    const button = document.createElement("button");
    shadow.append(button);
    button.focus();
    const leaf = new FoQueryLeafNode(["Item"], root.root);
    try {
      root.appendLeaf(leaf, button);
      expect(root.query("//Item[@lastFocused]")).toHaveLength(1);
      expect(root.root.lastFocused).toBe(leaf.leaf.lastFocused);
    } finally {
      leaf.remove();
      host.remove();
    }
  });

  it("does not allocate XML elements for unchanged names on repeated renders", () => {
    const root = new FoQueryRootNode(window);
    const names = ["Action", "Item"] as const;
    const leaf = new FoQueryLeafNode(names, root.root);
    root.appendLeaf(leaf, document.createElement("button"));
    const create = vi.spyOn(root.root.xmlDoc, "createElement");
    try {
      for (let i = 0; i < 50; i++) leaf.rename(names);
      expect(create).not.toHaveBeenCalled();
    } finally {
      create.mockRestore();
      leaf.remove();
    }
  });

  it("deduplicates names so remove() leaves no orphaned XML elements", () => {
    const rootNode = new FoQueryRootNode(window);
    const leaf = new FoQueryLeafNode(["A", "B", "A"], rootNode.root);
    rootNode.appendLeaf(leaf, mountButton());

    expect(leaf.leaf.names).toEqual(["A", "B"]);
    expect(rootNode.query("//A")).toHaveLength(1);

    leaf.remove();

    expect(rootNode.query("//A")).toHaveLength(0);
    expect(rootNode.query("//B")).toHaveLength(0);
  });

  it("deduplicates names on rename", () => {
    const rootNode = new FoQueryRootNode(window);
    const leaf = new FoQueryLeafNode(["A"], rootNode.root);
    rootNode.appendLeaf(leaf, mountButton());

    leaf.rename(["B", "B"]);

    expect(leaf.leaf.names).toEqual(["B"]);
    expect(rootNode.query("//B")).toHaveLength(1);

    leaf.remove();

    expect(rootNode.query("//*[@type='leaf']")).toHaveLength(0);
  });

  it("applies rename() called before the leaf is attached", () => {
    const rootNode = new FoQueryRootNode(window);
    const leaf = new FoQueryLeafNode(["Old"], rootNode.root);

    leaf.rename(["New"]);
    rootNode.appendLeaf(leaf, mountButton());

    expect(rootNode.query("//Old")).toHaveLength(0);
    expect(rootNode.query("//New")).toHaveLength(1);
  });

  it("does not notify subscribers when renamed to the same names", () => {
    const rootNode = new FoQueryRootNode(window);
    const leaf = new FoQueryLeafNode(["A", "B"], rootNode.root);
    rootNode.appendLeaf(leaf, mountButton());
    const listener = vi.fn();
    rootNode.root.subscribe(listener);

    leaf.rename(["A", "B"]);

    expect(listener).not.toHaveBeenCalled();

    leaf.rename(["B", "A"]);

    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("does not keep the caller's names array by reference", () => {
    const rootNode = new FoQueryRootNode(window);
    const names = ["A"];
    const leaf = new FoQueryLeafNode(names, rootNode.root);
    rootNode.appendLeaf(leaf, mountButton());

    names.push("B");
    leaf.rename(names);

    expect(rootNode.query("//B")).toHaveLength(1);
  });

  it("preserves lastFocused when renamed after focus", () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);
    const leaf = new FoQueryLeafNode(["A"], rootNode.root);
    main.appendLeaf(leaf, mountButton());

    leaf.onFocusIn();
    leaf.rename(["A", "B"]);

    const [b] = rootNode.query("//main/B");
    expect(b.getAttribute("lastFocused")).toBe(String(leaf.leaf.lastFocused));
  });

  it("can be re-attached after remove()", () => {
    const rootNode = new FoQueryRootNode(window);
    const leaf = new FoQueryLeafNode(["A"], rootNode.root);
    const el = mountButton();

    expect(leaf.leaf.element).toBeUndefined();
    rootNode.appendLeaf(leaf, el);
    expect(leaf.leaf.element).toBe(el);
    leaf.onFocusIn();
    leaf.remove();
    expect(leaf.leaf.element).toBeUndefined();
    const replacement = mountButton();
    rootNode.appendLeaf(leaf, replacement);
    expect(leaf.leaf.element).toBe(replacement);

    expect(rootNode.query("//A")).toHaveLength(1);
    expect(rootNode.query("//A[@lastFocused]")).toHaveLength(1);
    expect(rootNode.root.leafs.has(leaf.leaf)).toBe(true);
  });

  it("keeps its custom focus function across remove() and re-attach", () => {
    const rootNode = new FoQueryRootNode(window);
    const focus = vi.fn(() => true);
    const leaf = new FoQueryLeafNode(["A"], rootNode.root, focus);
    const el = mountButton();

    rootNode.appendLeaf(leaf, el);
    leaf.remove();
    rootNode.appendLeaf(leaf, el);

    expect(leaf.leaf.focus).toBe(focus);
  });

  it("ignores repeated attach and remove calls", () => {
    const rootNode = new FoQueryRootNode(window);
    const leaf = new FoQueryLeafNode(["A"], rootNode.root);
    const el = mountButton();

    rootNode.appendLeaf(leaf, el);
    rootNode.appendLeaf(leaf, el);
    expect(rootNode.query("//A")).toHaveLength(1);

    leaf.remove();
    leaf.remove();
    expect(rootNode.query("//A")).toHaveLength(0);
  });

  it("rejects invalid XML names up front instead of leaving a partially attached leaf", () => {
    const rootNode = new FoQueryRootNode(window);
    const parent = new FoQueryParentNode("Parent", rootNode.root);
    rootNode.appendParent(parent);

    expect(() => new FoQueryLeafNode(["Good", "bad name"], rootNode.root)).toThrow();

    const leaf = new FoQueryLeafNode(["A"], rootNode.root);
    parent.appendLeaf(leaf, mountButton());

    expect(() => leaf.rename(["A", "B", "1invalid"])).toThrow();
    expect(leaf.leaf.names).toEqual(["A"]);
    expect([...leaf.leaf.xmlElements.keys()]).toEqual(["A"]);
    expect(rootNode.query("//Parent/*").map((el) => el.tagName)).toEqual(["A"]);

    const detached = new FoQueryLeafNode(["C"], rootNode.root);
    expect(() => detached.rename(["bad name"])).toThrow();
    expect(detached.leaf.names).toEqual(["C"]);

    leaf.remove();
  });
});
