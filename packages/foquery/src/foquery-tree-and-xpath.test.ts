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

describe("Tree building and XPath queries", () => {
  it("does not commit a provisional visit or evict the previous visit during nested autofocus", async () => {
    const root = new FoQueryRootNode(window, "Root", { historyLimit: 1 });
    const outer = new FoQueryParentNode("Outer", root.root);
    root.appendParent(outer);
    const section = document.body.appendChild(document.createElement("section"));
    onTestFinished(() => {
      root.dispose();
      section.remove();
    });
    outer.bindRegion(section);
    const editor = section.appendChild(mountButton());
    const message = section.appendChild(mountButton());
    editor.focus();
    message.focus();
    expect(outer.history()).toEqual([message]);
    const inner = new FoQueryParentNode("Inner", root.root);
    outer.appendParent(inner);
    inner.bindRegion(message);
    await Promise.resolve();
    expect(inner.history()).toEqual([message]);
    expect(outer.history()).toEqual([editor]);
  });

  it.each(["move", "unbind"])("does not transfer a pending visit on %s", async (action) => {
    const root = new FoQueryRootNode(window, "Root", { historyLimit: 1 });
    const outer = new FoQueryParentNode("Outer", root.root);
    const inner = new FoQueryParentNode("Inner", root.root);
    root.appendParent(outer);
    outer.appendParent(inner);
    const section = document.body.appendChild(document.createElement("section"));
    onTestFinished(() => {
      root.dispose();
      section.remove();
    });
    const editor = section.appendChild(mountButton());
    const list = section.appendChild(document.createElement("div"));
    const message = list.appendChild(mountButton());
    editor.id = "editor";
    message.id = "message";
    outer.bindRegion(section);
    const unbind = inner.bindRegion(list);
    editor.focus();
    message.focus();
    if (action === "move") section.append(message);
    else {
      unbind();
      inner.remove();
    }
    await Promise.resolve();
    expect(outer.history()[0]).toBe(editor);
    expect(inner.history()).toEqual([]);
  });

  it("does not credit a sibling with a visit when a move causes focus loss", async () => {
    const root = new FoQueryRootNode(window);
    const a = new FoQueryParentNode("A", root.root);
    const b = new FoQueryParentNode("B", root.root);
    root.appendParent(a);
    root.appendParent(b);
    const first = document.body.appendChild(document.createElement("section"));
    const second = document.body.appendChild(document.createElement("section"));
    onTestFinished(() => {
      root.dispose();
      first.remove();
      second.remove();
    });
    a.bindRegion(first);
    b.bindRegion(second);
    const button = first.appendChild(mountButton());
    button.focus();
    expect(document.activeElement).toBe(button);
    second.append(button);
    await Promise.resolve();
    expect(document.activeElement).not.toBe(button);
    expect(a.history()).toEqual([]);
    expect(b.history()).toEqual([]);
    expect(b.node.lastFocused).toBeUndefined();
  });

  it("tracks successive visits inside the same open shadow root exactly once", async () => {
    const root = new FoQueryRootNode(window, "Root", { allowHistoryDuplicates: true });
    const panel = new FoQueryParentNode("Panel", root.root);
    root.appendParent(panel);
    const host = document.body.appendChild(document.createElement("div"));
    onTestFinished(() => {
      root.dispose();
      host.remove();
    });
    const shadow = host.attachShadow({ mode: "open" });
    const a = shadow.appendChild(document.createElement("button"));
    const b = shadow.appendChild(document.createElement("button"));
    panel.bindRegion(host);
    a.focus();
    b.focus();
    await Promise.resolve();
    expect(panel.history()).toEqual([b, a]);
    expect(panel.node.lastFocusedElement?.deref()).toBe(b);
    root.dispose();
    a.focus();
    expect(panel.history()).toEqual([b, a]);
  });

  it("keeps a pre-focused leaf visit across a read before parent attachment", () => {
    const root = new FoQueryRootNode(window);
    const parent = new FoQueryParentNode("Panel", root.root);
    const button = mountButton();
    button.focus();
    parent.appendLeaf(new FoQueryLeafNode(["Item"], root.root), button);
    expect(parent.history()).toEqual([]);
    root.appendParent(parent);
    expect(parent.history()).toEqual([button]);
  });

  it("recovers an already focused control after an intervening unbound history read", async () => {
    const root = new FoQueryRootNode(window);
    onTestFinished(() => root.dispose());
    const parent = new FoQueryParentNode("Panel", root.root);
    root.appendParent(parent);
    const button = mountButton();
    const unbind = parent.bindRegion(button);
    button.focus();
    await Promise.resolve();
    expect(parent.history()).toEqual([button]);
    unbind();
    expect(parent.history()).toEqual([]);
    parent.bindRegion(button);
    expect(parent.history()).toEqual([button]);
  });

  it("does not count reowned entries against capacity and tracks open shadow descendants", async () => {
    const root = new FoQueryRootNode(window, "Root", { historyLimit: 2 });
    const parent = new FoQueryParentNode("Panel", root.root);
    root.appendParent(parent);
    const section = document.body.appendChild(document.createElement("div"));
    const unbind = parent.bindRegion(section);
    const first = mountButton();
    const moved = mountButton();
    section.append(first, moved);
    const inner = section
      .attachShadow({ mode: "open" })
      .appendChild(document.createElement("button"));
    try {
      // Light DOM children need a slot to remain focusable.
      section.shadowRoot!.appendChild(document.createElement("slot"));
      first.focus();
      moved.focus();
      document.body.append(moved);
      inner.focus();
      expect(root.getParentForElement(inner)).toBe(parent.node);
      expect(parent.history()).toEqual([inner, first]);
      inner.blur();
      await parent.requestFocus("history(.)[1]", { timeout: 500 }).promise;
      expect(section.shadowRoot!.activeElement).toBe(inner);
    } finally {
      unbind();
      section.remove();
    }
  });

  it("ignores a leaf in a foreign document and stops listening on disposal", () => {
    const root = new FoQueryRootNode(window);
    const button = mountButton();
    const leaf = new FoQueryLeafNode(["Item"], root.root);
    root.appendLeaf(leaf, button);
    button.focus();
    const frame = document.body.appendChild(document.createElement("iframe"));
    try {
      frame.contentDocument!.body.append(button);
      expect(root.query("//Item")).toEqual([]);
      expect(root.history()).toEqual([]);
      document.body.append(button);
      root.dispose();
      button.focus();
      expect(root.history()).toEqual([]);
    } finally {
      frame.remove();
    }
  });

  it("hides disconnected leaf aliases and prunes their visits before indexing history", async () => {
    const root = new FoQueryRootNode(window);
    const panel = new FoQueryParentNode("Panel", root.root);
    root.appendParent(panel);
    const parent = root.query("//Panel")[0].foQueryParentNode!;
    const first = mountButton();
    const second = document.createElement("button");
    onTestFinished(() => second.remove());
    panel.appendLeaf(new FoQueryLeafNode(["Item"], root.root), first);
    panel.appendLeaf(new FoQueryLeafNode(["Item", "Alias"], root.root), second);
    expect(parent.query("./*").map((node) => node.foQueryLeafNode?.element)).toEqual([first]);
    document.body.append(second);
    first.focus();
    await parent.requestFocus("./Alias", { timeout: 500 }).promise;
    expect(parent.history()).toEqual([second, first]);

    second.remove();
    expect(root.query("//Alias")).toEqual([]);
    expect(parent.query("./Item")).toHaveLength(1);
    expect(root.query("history(//Panel, false, true, 1)[1]")).toEqual([first]);
    document.body.append(second);
    expect(parent.query("./Alias")[0].foQueryLeafNode?.element).toBe(second);
    expect(parent.history()).toEqual([first]);
  });

  it("merges only direct visits in focus order before applying the history limit and index", () => {
    const root = new FoQueryRootNode(window);
    const chat = new FoQueryParentNode("Chat", root.root);
    const messages = new FoQueryParentNode("Messages", root.root);
    root.appendParent(chat);
    chat.appendParent(messages);
    const container = document.body.appendChild(document.createElement("div"));
    const direct = container.appendChild(document.createElement("button"));
    const list = container.appendChild(document.createElement("section"));
    const first = list.appendChild(document.createElement("button"));
    const second = list.appendChild(document.createElement("button"));
    const unbindChat = chat.bindRegion(container);
    const unbindMessages = messages.bindRegion(list);
    const clock = vi.spyOn(Date, "now").mockReturnValue(100);
    try {
      first.focus();
      direct.focus();
      second.focus();
      expect(root.history()).toEqual([]);
      expect(chat.history()).toEqual([direct]);
      expect(messages.history()).toEqual([second, first]);
      expect(root.query("history(//Chat/Messages, false, true, 10)[2]")).toEqual([first]);
      expect(chat.query("history(./Messages, false(), true(), 1)[2]")).toEqual([]);
      expect(root.history("//Chat", true, false, 2)).toEqual([first, direct]);
      expect(root.query(`history(//Chat[contains('x,y', ',')] | //Messages, true)`)).toEqual([
        second,
        direct,
        first,
      ]);
      expect(root.query("history(//Messages, false, true, 3)[0]")).toEqual([]);
      expect(root.query("history(//Messages, invalid)")).toEqual([]);
      expect(root.query("//Chat[@lastFocused]/Messages[@lastFocused]")).toHaveLength(1);
      expect(root.query("//Chat/Messages/*")).toHaveLength(0);
      first.focus();
      expect(root.root.history(".", true)).toEqual([first, second, direct]);
    } finally {
      clock.mockRestore();
      unbindMessages();
      unbindChat();
      container.remove();
    }
  });

  it("caps each parent's history and records a registered leaf visit only once per event", () => {
    const root = new FoQueryRootNode(window, "Root", { historyLimit: 2 });
    const panel = new FoQueryParentNode("Panel", root.root, {
      historyLimit: 3,
      allowHistoryDuplicates: true,
    });
    root.appendParent(panel);
    const section = document.body.appendChild(document.createElement("div"));
    const unbind = panel.bindRegion(section);
    const first = section.appendChild(document.createElement("button"));
    const second = section.appendChild(document.createElement("button"));
    const leaf = new FoQueryLeafNode(["First", "Alias"], root.root);
    panel.appendLeaf(leaf, first);
    try {
      first.focus();
      second.focus();
      first.focus();
      expect(panel.history()).toEqual([first, second, first]);
      second.focus();
      expect(panel.history()).toEqual([second, first, second]);
      panel.node.allowHistoryDuplicates = false;
      panel.node.historyLimit = undefined;
      const third = section.appendChild(document.createElement("button"));
      third.focus();
      expect(panel.history()).toEqual([third, second]);
      panel.node.historyLimit = 0;
      first.focus();
      expect(panel.history()).toEqual([]);
    } finally {
      leaf.remove();
      unbind();
      section.remove();
    }
  });

  it("prunes collected, unmounted and reparented elements even outside the result limit", () => {
    const root = new FoQueryRootNode(window);
    const parent = new FoQueryParentNode("Panel", root.root);
    root.appendParent(parent);
    const panel = document.body.appendChild(document.createElement("div"));
    const unbind = parent.bindRegion(panel);
    const [removed, moved, collected, live] = Array.from({ length: 4 }, () => {
      const button = panel.appendChild(document.createElement("button"));
      button.focus();
      return button;
    });
    const leaf = new FoQueryLeafNode(["Collected"], root.root);
    parent.appendLeaf(leaf, collected);
    try {
      removed.remove();
      document.body.appendChild(moved);
      const deref = WeakRef.prototype.deref;
      const spy = vi.spyOn(WeakRef.prototype, "deref").mockImplementation(function (
        this: WeakRef<object>,
      ) {
        const target = deref.call(this);
        return target === collected ? undefined : target;
      });
      try {
        expect(leaf.leaf.element).toBeUndefined();
        expect(root.query("//Collected")).toEqual([]);
        expect(parent.query("./Collected")).toEqual([]);
        expect(parent.history(".", false, true, 1)).toEqual([live]);
      } finally {
        spy.mockRestore();
      }
      panel.append(removed, moved);
      expect(parent.history()).toEqual([live]);
    } finally {
      leaf.remove();
      unbind();
      moved.remove();
      panel.remove();
    }
  });

  it("queries leaf nodes by name using XPath", () => {
    const rootNode = new FoQueryRootNode(window);

    const header = new FoQueryParentNode("header", rootNode.root);
    rootNode.appendParent(header);

    const el = mountButton();
    const leaf = new FoQueryLeafNode(["SelectedItem"], rootNode.root);
    header.appendLeaf(leaf, el);

    const results = rootNode.query("//SelectedItem");

    expect(results.length).toBe(1);
    expect(results[0].foQueryLeafNode).toBeDefined();
    expect(results[0].foQueryLeafNode!.element).toBe(el);
  });

  it("queries leaf nodes under a specific parent path", () => {
    const rootNode = new FoQueryRootNode(window);

    const header = new FoQueryParentNode("header", rootNode.root);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(header);
    rootNode.appendParent(main);

    const headerBtn = mountButton();
    const mainBtn = mountButton();
    const headerLeaf = new FoQueryLeafNode(["SelectedItem"], rootNode.root);
    const mainLeaf = new FoQueryLeafNode(["SelectedItem"], rootNode.root);
    header.appendLeaf(headerLeaf, headerBtn);
    main.appendLeaf(mainLeaf, mainBtn);

    const results = rootNode.query("//main/SelectedItem");

    expect(results.length).toBe(1);
    expect(results[0].foQueryLeafNode!.element).toBe(mainBtn);
  });

  it("queries multiple leaf names on same element", () => {
    const rootNode = new FoQueryRootNode(window);

    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = mountButton();
    const leaf = new FoQueryLeafNode(["SelectedItem", "DefaultItem"], rootNode.root);
    main.appendLeaf(leaf, el);

    const selected = rootNode.query("//SelectedItem");
    const defaultItem = rootNode.query("//DefaultItem");

    expect(selected.length).toBe(1);
    expect(defaultItem.length).toBe(1);

    // Both point to the same leaf
    expect(selected[0].foQueryLeafNode).toBe(defaultItem[0].foQueryLeafNode);
  });

  it("queries deeply nested tree with XPath", () => {
    const rootNode = new FoQueryRootNode(window);

    const app = new FoQueryParentNode("app", rootNode.root);
    const sidebar = new FoQueryParentNode("sidebar", rootNode.root);
    const content = new FoQueryParentNode("content", rootNode.root);
    const panel = new FoQueryParentNode("panel", rootNode.root);

    rootNode.appendParent(app);
    app.appendParent(sidebar);
    app.appendParent(content);
    content.appendParent(panel);

    const sidebarBtn = mountButton();
    const panelBtn = mountButton();
    const sidebarLeaf = new FoQueryLeafNode(["DefaultItem"], rootNode.root);
    const panelLeaf = new FoQueryLeafNode(["DefaultItem"], rootNode.root);
    sidebar.appendLeaf(sidebarLeaf, sidebarBtn);
    panel.appendLeaf(panelLeaf, panelBtn);

    const results = rootNode.query("//content//DefaultItem");

    expect(results.length).toBe(1);
    expect(results[0].foQueryLeafNode!.element).toBe(panelBtn);
  });

  it("queries parent nodes by type attribute", () => {
    const rootNode = new FoQueryRootNode(window);

    const header = new FoQueryParentNode("header", rootNode.root);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(header);
    rootNode.appendParent(main);

    const el = mountButton();
    const leaf = new FoQueryLeafNode(["SelectedItem"], rootNode.root);
    main.appendLeaf(leaf, el);

    const parents = rootNode.query("//*[@type='parent']");

    expect(parents.length).toBe(2);
  });

  it("reflects tree mutations in subsequent XPath queries", () => {
    const rootNode = new FoQueryRootNode(window);

    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = mountButton();
    const leaf = new FoQueryLeafNode(["SelectedItem"], rootNode.root);
    main.appendLeaf(leaf, el);

    expect(rootNode.query("//SelectedItem").length).toBe(1);

    leaf.remove();

    expect(rootNode.query("//SelectedItem").length).toBe(0);
  });

  it("uses lastFocused attribute in XPath queries", () => {
    const rootNode = new FoQueryRootNode(window);

    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el1 = mountButton();
    const el2 = mountButton();
    const leaf1 = new FoQueryLeafNode(["SelectedItem"], rootNode.root);
    const leaf2 = new FoQueryLeafNode(["DefaultItem"], rootNode.root);
    main.appendLeaf(leaf1, el1);
    main.appendLeaf(leaf2, el2);

    // Simulate focus on leaf1
    const now = Date.now();
    leaf1.leaf.lastFocused = now;
    leaf1.leaf.xmlElements.forEach((xmlEl) => xmlEl.setAttribute("lastFocused", now.toString()));

    const results = rootNode.query("//*[@lastFocused]");

    expect(results.length).toBe(1);
    expect(results[0].foQueryLeafNode!.element).toBe(el1);
  });

  it("renames a leaf and updates XPath results", () => {
    const rootNode = new FoQueryRootNode(window);

    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = mountButton();
    const leaf = new FoQueryLeafNode(["SelectedItem"], rootNode.root);
    main.appendLeaf(leaf, el);

    expect(rootNode.query("//main/SelectedItem").length).toBe(1);
    expect(rootNode.query("//main/DefaultItem").length).toBe(0);

    leaf.rename(["DefaultItem"]);

    expect(rootNode.query("//main/SelectedItem").length).toBe(0);
    expect(rootNode.query("//main/DefaultItem").length).toBe(1);
    expect(rootNode.query("//main/DefaultItem")[0].foQueryLeafNode!.element).toBe(el);
  });

  it("renames a leaf preserving shared names", () => {
    const rootNode = new FoQueryRootNode(window);

    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = mountButton();
    const leaf = new FoQueryLeafNode(["SelectedItem", "DefaultItem"], rootNode.root);
    main.appendLeaf(leaf, el);

    expect(rootNode.query("//main/SelectedItem").length).toBe(1);
    expect(rootNode.query("//main/DefaultItem").length).toBe(1);

    // Keep DefaultItem, replace SelectedItem with FocusedItem
    leaf.rename(["DefaultItem", "FocusedItem"]);

    expect(rootNode.query("//main/SelectedItem").length).toBe(0);
    expect(rootNode.query("//main/DefaultItem").length).toBe(1);
    expect(rootNode.query("//main/FocusedItem").length).toBe(1);

    // Both still reference the same leaf
    expect(rootNode.query("//main/DefaultItem")[0].foQueryLeafNode).toBe(
      rootNode.query("//main/FocusedItem")[0].foQueryLeafNode,
    );
  });

  it("parent.query() evaluates xpath relative to parent", () => {
    const rootNode = new FoQueryRootNode(window);

    const header = new FoQueryParentNode("header", rootNode.root);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(header);
    rootNode.appendParent(main);

    const el1 = mountButton();
    const el2 = mountButton();
    header.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el1);
    main.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el2);

    // Root query finds both
    expect(rootNode.query("//SelectedItem").length).toBe(2);

    // Parent query only finds its own
    expect(main.query("./SelectedItem").length).toBe(1);
    expect(header.query("./SelectedItem").length).toBe(1);
    expect(main.query("./DefaultItem").length).toBe(0);
  });

  it("removing a parent cleans up its children and leaves from the XML tree", () => {
    const rootNode = new FoQueryRootNode(window);

    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const sidebar = new FoQueryParentNode("sidebar", rootNode.root);
    main.appendParent(sidebar);

    const el1 = mountButton();
    const el2 = mountButton();
    main.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el1);
    sidebar.appendLeaf(new FoQueryLeafNode(["DefaultItem"], rootNode.root), el2);

    expect(rootNode.query("//*[@type='parent']").length).toBe(2);
    expect(rootNode.query("//SelectedItem").length).toBe(1);
    expect(rootNode.query("//DefaultItem").length).toBe(1);

    // Remove top-level parent — its XML subtree (including sidebar + leaves) is removed
    main.remove();

    expect(rootNode.query("//*[@type='parent']").length).toBe(0);
    expect(rootNode.query("//SelectedItem").length).toBe(0);
    expect(rootNode.query("//DefaultItem").length).toBe(0);
  });
});
