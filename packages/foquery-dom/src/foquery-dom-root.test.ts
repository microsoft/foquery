/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import { describe, it, expect } from "vitest";
import { RequestStatus } from "foquery";
import { FoQueryDOMRoot } from "./foquery-dom-root";

describe("FoQueryDOMRoot", () => {
  it("keeps a sibling reinserted by a removal subscriber during subtree cleanup", async () => {
    const container = document.body.appendChild(document.createElement("div"));
    const wrapper = container.appendChild(document.createElement("div"));
    const a = wrapper.appendChild(document.createElement("button"));
    const b = wrapper.appendChild(document.createElement("button"));
    const root = new FoQueryDOMRoot(container);
    try {
      const first = root.appendLeaf(a, ["A"]);
      const second = root.appendLeaf(b, ["B"]);
      root.root.subscribe((node, removed) => {
        if (removed && node === second.leaf) container.append(a);
      });
      wrapper.remove();
      await Promise.resolve();
      expect(second.leaf.parent).toBeUndefined();
      expect(root.query("//A")[0]?.foQueryLeafNode).toBe(first.leaf);
      expect(a.getAttribute("data-foquery-leaf")).toBe("A");
    } finally {
      root.dispose();
      container.remove();
    }
  });

  it("observes removals in a same-origin iframe's document", async () => {
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const doc = iframe.contentDocument!;
    const root = new FoQueryDOMRoot(doc.body);
    try {
      const button = doc.createElement("button");
      doc.body.appendChild(button);
      root.appendLeaf(button, ["Item"]);
      button.remove();
      await Promise.resolve();
      expect(root.query("//Item")).toHaveLength(0);
    } finally {
      root.dispose();
      iframe.remove();
    }
  });

  it("leaves another root's bindings intact when its container is moved out", async () => {
    const outer = document.createElement("div");
    const inner = document.createElement("div");
    const section = document.createElement("section");
    const button = document.createElement("button");
    document.body.append(outer);
    outer.append(inner);
    inner.append(section);
    section.append(button);
    const outerRoot = new FoQueryDOMRoot(outer);
    const innerRoot = new FoQueryDOMRoot(inner);
    try {
      innerRoot.appendParent(section, "Panel").appendLeaf(button, ["Item"]);
      inner.remove();
      await Promise.resolve();
      expect(innerRoot.query("//Panel/Item")).toHaveLength(0);
      document.body.append(inner);
      expect(innerRoot.query("//Panel/Item")).toHaveLength(1);
    } finally {
      outerRoot.dispose();
      innerRoot.dispose();
      inner.remove();
      outer.remove();
    }
  });

  it("creates a root node bound to a DOM element", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);

    const domRoot = new FoQueryDOMRoot(container);

    expect(domRoot.root).toBeDefined();
    expect(domRoot.root.name).toBe("Root");
    expect(domRoot.root.xmlDoc).toBeInstanceOf(Document);
    expect(container.getAttribute("data-foquery-root")).toBe("Root");

    domRoot.dispose();
    container.remove();
  });

  it("accepts a custom root name", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);

    const domRoot = new FoQueryDOMRoot(container, "App");

    expect(domRoot.root.name).toBe("App");
    expect(container.getAttribute("data-foquery-root")).toBe("App");

    domRoot.dispose();
    container.remove();
  });

  it("cancels pending focus on dispose without clearing a replacement root's marker", async () => {
    const container = document.createElement("div");
    const first = new FoQueryDOMRoot(container, "First");
    const request = first.requestFocus("//Missing");
    const second = new FoQueryDOMRoot(container, "Second");
    try {
      first.dispose();
      expect(container.getAttribute("data-foquery-root")).toBe("Second");
      expect(request.status).toBe(RequestStatus.Canceled);
    } finally {
      request.cancel();
      await request.promise;
      second.dispose();
    }
  });

  it("cleans up on dispose", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);

    const domRoot = new FoQueryDOMRoot(container);
    domRoot.dispose();

    expect(container.hasAttribute("data-foquery-root")).toBe(false);

    container.remove();
  });

  it("cleans up a registration that triggers disposal during focus", async () => {
    const container = document.body.appendChild(document.createElement("div"));
    const button = container.appendChild(document.createElement("button"));
    const root = new FoQueryDOMRoot(container);
    try {
      button.addEventListener("focus", () => root.dispose(), { once: true });
      const request = root.requestFocus("//New", { timeout: 500 });
      const leaf = root.appendLeaf(button, ["New"]);
      await request.promise;

      expect(document.activeElement).toBe(button);
      expect(root.query("//New")).toHaveLength(0);
      expect(leaf.leaf.parent).toBeUndefined();
      expect(button.hasAttribute("data-foquery-leaf")).toBe(false);
    } finally {
      root.dispose();
      container.remove();
    }
  });

  it.each([false, true])(
    "resolves pending focus using initial region history (nested: %s)",
    async (nested) => {
      const container = document.body.appendChild(document.createElement("div"));
      const section = container.appendChild(document.createElement("section"));
      const button = section.appendChild(document.createElement("button"));
      const root = new FoQueryDOMRoot(container);
      try {
        const owner = nested ? root.appendParent(container, "Outer") : root;
        button.focus();
        const request = root.requestFocus("//Panel", { timeout: 500 });
        owner.appendParent(section, "Panel", "history(.)[1]");
        expect(await request.promise).toBe(RequestStatus.Succeeded);
        expect(root.history("//Panel")).toEqual([button]);
      } finally {
        root.dispose();
        container.remove();
      }
    },
  );

  it("disposes live and just-removed bindings without touching a nested root", () => {
    const container = document.createElement("div");
    const section = document.createElement("section");
    const button = document.createElement("button");
    const inner = document.createElement("div");
    const nestedButton = document.createElement("button");
    document.body.append(container);
    container.append(section, inner);
    section.append(button);
    inner.append(nestedButton);
    const root = new FoQueryDOMRoot(container);
    const nested = new FoQueryDOMRoot(inner);
    try {
      const leaf = root.appendParent(section, "Panel").appendLeaf(button, ["Action"]);
      nested.appendLeaf(nestedButton, ["Nested"]);
      button.remove();
      root.dispose();
      button.dispatchEvent(new FocusEvent("focusin"));
      expect(leaf.leaf.lastFocused).toBeUndefined();
      expect(button.hasAttribute("data-foquery-leaf")).toBe(false);
      expect(section.hasAttribute("data-foquery-parent")).toBe(false);
      expect(root.query("./*")).toHaveLength(0);
      expect(nested.query("./Nested")).toHaveLength(1);
    } finally {
      root.dispose();
      nested.dispose();
      container.remove();
    }
  });

  it("detaches every registration when a reused element leaves the root", async () => {
    const container = document.createElement("div");
    const button = document.createElement("button");
    container.append(button);
    const root = new FoQueryDOMRoot(container);
    try {
      root.appendLeaf(button, ["First"]);
      root.appendLeaf(button, ["Second"]);
      button.remove();
      await Promise.resolve();
      expect(root.root.leafs.size).toBe(0);
    } finally {
      root.dispose();
    }
  });

  it("auto-removes leafs when their DOM element is removed", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const domRoot = new FoQueryDOMRoot(container);

    const parentEl = document.createElement("div");
    container.appendChild(parentEl);
    const parent = domRoot.appendParent(parentEl, "main");

    const leafEl = document.createElement("button");
    parentEl.appendChild(leafEl);
    parent.appendLeaf(leafEl, ["Action"]);

    expect(domRoot.query("//main/Action").length).toBe(1);

    // Remove the parent element from the DOM — observer should clean up the parent and its leaf
    container.removeChild(parentEl);

    await new Promise((r) => setTimeout(r, 0));

    expect(domRoot.root.children.size).toBe(0);
    expect(domRoot.query("//main/Action").length).toBe(0);

    domRoot.dispose();
    container.remove();
  });

  it("handles rapid add/remove cycles", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const domRoot = new FoQueryDOMRoot(container);

    // Rapidly add and remove elements
    for (let i = 0; i < 5; i++) {
      const el = document.createElement("div");
      container.appendChild(el);
      domRoot.appendParent(el, `item${i}`);
      container.removeChild(el);
    }

    await new Promise((r) => setTimeout(r, 0));

    expect(domRoot.root.children.size).toBe(0);

    domRoot.dispose();
    container.remove();
  });

  it("does not throw when disposing twice", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);

    const domRoot = new FoQueryDOMRoot(container);
    domRoot.dispose();
    domRoot.dispose();

    container.remove();
  });

  it("auto-removes a leaf whose own element is removed", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const domRoot = new FoQueryDOMRoot(container);
    const parentEl = document.createElement("div");
    const leafEl = document.createElement("button");
    container.appendChild(parentEl);
    parentEl.appendChild(leafEl);
    const parent = domRoot.appendParent(parentEl, "main");
    const leaf = parent.appendLeaf(leafEl, ["Action"]);

    try {
      leafEl.remove();
      await new Promise((r) => setTimeout(r, 0));

      expect(domRoot.query("//main/Action")).toHaveLength(0);
      expect(parent.node.leafs.has(leaf.leaf)).toBe(false);
      expect(leafEl.hasAttribute("data-foquery-leaf")).toBe(false);
      expect(domRoot.query("//main")).toHaveLength(1);
    } finally {
      domRoot.dispose();
      container.remove();
    }
  });

  it("detaches leaves nested in a removed parent so they stop tracking focus", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const domRoot = new FoQueryDOMRoot(container);
    const parentEl = document.createElement("div");
    const leafEl = document.createElement("button");
    container.appendChild(parentEl);
    parentEl.appendChild(leafEl);
    const parent = domRoot.appendParent(parentEl, "main");
    const leaf = parent.appendLeaf(leafEl, ["Action"]);

    try {
      parentEl.remove();
      await new Promise((r) => setTimeout(r, 0));

      expect(leaf.leaf.parent).toBeUndefined();
      expect(leafEl.hasAttribute("data-foquery-leaf")).toBe(false);
    } finally {
      domRoot.dispose();
      container.remove();
    }
  });

  it("cleans the original tree when a moved subtree is rebound before observers run", async () => {
    const from = document.createElement("div");
    const to = document.createElement("div");
    const section = document.createElement("section");
    const button = document.createElement("button");
    document.body.append(from, to);
    from.append(section);
    section.append(button);
    const first = new FoQueryDOMRoot(from);
    const second = new FoQueryDOMRoot(to);
    try {
      const old = first.appendParent(section, "Old").appendLeaf(button, ["OldItem"]);
      to.append(section);
      second.appendParent(section, "New").appendLeaf(button, ["NewItem"]);
      await Promise.resolve();
      expect(first.query("./*")).toHaveLength(0);
      expect(old.leaf.parent).toBeUndefined();
      expect(second.query("./New/NewItem")).toHaveLength(1);
      expect(button.getAttribute("data-foquery-leaf")).toBe("NewItem");
    } finally {
      first.dispose();
      second.dispose();
      from.remove();
      to.remove();
    }
  });

  it("releases every old registration on a cross-root move before observers run", () => {
    const from = document.body.appendChild(document.createElement("div"));
    const to = document.body.appendChild(document.createElement("div"));
    const button = from.appendChild(document.createElement("button"));
    const first = new FoQueryDOMRoot(from);
    const second = new FoQueryDOMRoot(to);
    try {
      first.appendLeaf(button, ["A"]);
      first.appendLeaf(button, ["B"]);
      to.append(button);
      second.appendLeaf(button, ["C"]);

      expect(first.query("./*")).toHaveLength(0);
      expect(second.query("./C")).toHaveLength(1);
      expect(button.getAttribute("data-foquery-leaf")).toBe("C");
    } finally {
      first.dispose();
      second.dispose();
      from.remove();
      to.remove();
    }
  });

  it("does not let stale handles break automatic cleanup of reused elements", async () => {
    const container = document.createElement("div");
    const section = document.createElement("section");
    const button = document.createElement("button");
    container.append(section);
    section.append(button);
    const root = new FoQueryDOMRoot(container);
    try {
      const oldParent = root.appendParent(section, "Old");
      const oldLeaf = oldParent.appendLeaf(button, ["OldItem"]);
      section.remove();
      await Promise.resolve();
      container.append(section);
      const current = root.appendParent(section, "New");
      const names = ["NewItem"] as const;
      const leaf = current.appendLeaf(button, names);
      leaf.rename(["Action", "Action"]);
      expect(button.getAttribute("data-foquery-leaf")).toBe("Action");
      oldLeaf.remove();
      oldParent.remove();
      section.remove();
      await Promise.resolve();
      expect(root.query("//New")).toHaveLength(0);
      expect(leaf.leaf.parent).toBeUndefined();
    } finally {
      root.dispose();
    }
  });

  it("keeps nodes whose elements are moved within the same root", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const domRoot = new FoQueryDOMRoot(container);
    const firstSlot = document.createElement("section");
    const secondSlot = document.createElement("section");
    const parentEl = document.createElement("div");
    const leafEl = document.createElement("button");
    container.append(firstSlot, secondSlot);
    firstSlot.appendChild(parentEl);
    parentEl.appendChild(leafEl);
    const parent = domRoot.appendParent(parentEl, "main");
    parent.appendLeaf(leafEl, ["Action"]);

    try {
      secondSlot.appendChild(parentEl);
      await new Promise((r) => setTimeout(r, 0));

      expect(domRoot.query("//main/Action")).toHaveLength(1);
      expect(parentEl.getAttribute("data-foquery-parent")).toBe("main");
    } finally {
      domRoot.dispose();
      container.remove();
    }
  });
});
