/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import { describe, it, expect, onTestFinished, vi } from "vitest";
import { FoQueryRootNode } from "./foquery-root-node";
import { FoQueryParentNode } from "./foquery-parent-node";
import { FoQueryLeafNode } from "./foquery-leaf-node";
import { FoQueryRequest } from "./foquery-request";
import { createFrameDelegation } from "./iframe-delegation";
import { RequestStatus } from "./consts";
import type * as Types from "./types";

function mountButton() {
  const button = document.body.appendChild(document.createElement("button"));
  onTestFinished(() => button.remove());
  return button;
}

describe("FoQueryRequest", () => {
  it("does not restore a control moved into another region by a check", async () => {
    const root = new FoQueryRootNode(window);
    const first = new FoQueryParentNode("First", root.root);
    const second = new FoQueryParentNode("Second", root.root);
    root.appendParent(first);
    root.appendParent(second);
    const section = document.body.appendChild(document.createElement("section"));
    const other = section.appendChild(document.createElement("div"));
    const item = section.appendChild(mountButton());
    onTestFinished(() => {
      root.dispose();
      section.remove();
    });
    first.bindRegion(section);
    second.bindRegion(other);
    item.focus();
    item.blur();
    first.registerCheck(() => {
      other.append(item);
      return true;
    });
    second.registerCheck(() => false);
    const request = first.requestFocus("history(.)[1]", { timeout: 160 });
    await expect(request.promise).resolves.toBe(RequestStatus.TimedOut);
    expect(document.activeElement).not.toBe(item);
  });

  it.each(["//Panel", "history(//Panel)[2]"])(
    "rechecks the position of %s when a check removes a more recent visit",
    async (path) => {
      const root = new FoQueryRootNode(window);
      const panel = new FoQueryParentNode("Panel", root.root, { focus: "history(.)[2]" });
      root.appendParent(panel);
      const [a, b, c] = [mountButton(), mountButton(), mountButton()];
      for (const item of [a, b, c]) {
        panel.appendLeaf(new FoQueryLeafNode(["Item"], root.root), item);
        item.focus();
      }
      const attempted = vi.spyOn(b, "focus");
      panel.registerCheck(() => {
        c.remove();
        return true;
      });
      await expect(root.requestFocus(path, { timeout: 600 }).promise).resolves.toBe(
        RequestStatus.Succeeded,
      );
      expect(attempted).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(a);
    },
  );

  it("stops checking ancestors when a leaf check disconnects its target", async () => {
    const root = new FoQueryRootNode(window);
    const panel = new FoQueryParentNode("Panel", root.root);
    const leaf = new FoQueryLeafNode(["Item"], root.root);
    root.appendParent(panel);
    panel.appendLeaf(leaf, mountButton());
    leaf.registerCheck((el) => {
      el.remove();
      return true;
    });
    const check = vi.fn(() => true);
    panel.registerCheck(check);
    root.registerCheck(check);
    await expect(root.requestFocus("//Item", { timeout: 120 }).promise).resolves.toBe(
      RequestStatus.TimedOut,
    );
    expect(check).not.toHaveBeenCalled();
  });

  it("honors the containing leaf check across an open shadow root", async () => {
    const root = new FoQueryRootNode(window);
    const panel = new FoQueryParentNode("Panel", root.root);
    const host = document.body.appendChild(document.createElement("div"));
    onTestFinished(() => {
      root.dispose();
      host.remove();
    });
    const inner = host.attachShadow({ mode: "open" }).appendChild(document.createElement("button"));
    root.appendParent(panel);
    panel.bindRegion(host);
    const leaf = new FoQueryLeafNode(["Host"], root.root);
    panel.appendLeaf(leaf, host);
    const check = vi.fn(() => false);
    leaf.registerCheck(check);
    inner.focus();
    inner.blur();
    expect(panel.history()).toEqual([inner]);
    await expect(panel.requestFocus("history(.)[1]", { timeout: 120 }).promise).resolves.toBe(
      RequestStatus.TimedOut,
    );
    expect(check).toHaveBeenCalledWith(inner);
    expect(host.shadowRoot?.activeElement).toBeNull();
  });

  it.each(["focusin", "mousedown"])("cancels a queued request on same-turn %s", async (event) => {
    const root = new FoQueryRootNode(window);
    const target = mountButton();
    const other = mountButton();
    root.appendLeaf(new FoQueryLeafNode(["Item"], root.root), target);
    const previous = root.requestFocus("//Missing");
    const next = root.requestFocus("//Item", { timeout: 500 });
    if (event === "focusin") other.focus();
    else other.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await expect(previous.promise).resolves.toBe(RequestStatus.Canceled);
    await expect(next.promise).resolves.toBe(RequestStatus.Canceled);
    expect(document.activeElement).not.toBe(target);
  });

  it("keeps parent arbiter alternatives even when the preferred leaf is disabled", async () => {
    const root = new FoQueryRootNode(window);
    const disabled = mountButton();
    const live = mountButton();
    const panel = new FoQueryParentNode("Panel", root.root, {
      focus: "./Item",
      arbiter: (items) => items.find((item) => item.foQueryLeafNode?.element === disabled)!,
    });
    root.appendParent(panel);
    disabled.disabled = true;
    for (const item of [disabled, live])
      panel.appendLeaf(new FoQueryLeafNode(["Item"], root.root), item);
    live.focus();
    live.blur();
    const request = root.requestFocus("//Panel", { timeout: 500 });
    expect(request.diagnostics?.winner?.foQueryLeafNode?.element).toBe(disabled);
    await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
    expect(document.activeElement).toBe(live);
  });

  it("updates progressive history when an equally deep union branch replaces the first", async () => {
    const root = new FoQueryRootNode(window);
    onTestFinished(() => root.dispose());
    const a = new FoQueryParentNode("A", root.root);
    root.appendParent(a);
    const request = root.requestFocus("history(//A/Row | //B/Row)[2]", { timeout: 2000 });
    const last = () => request.diagnostics?.events.at(-1);
    await vi.waitFor(() => expect(last()).toMatchObject({ type: "partial-match", xpath: "//A" }));
    a.remove();
    root.appendParent(new FoQueryParentNode("B", root.root));
    await vi.waitFor(() => expect(last()).toMatchObject({ type: "partial-match", xpath: "//B" }));
    expect(request.status).toBe(RequestStatus.Waiting);
  });

  it("reports degradation when an incomplete indexed history loses its only DOM visit", async () => {
    const root = new FoQueryRootNode(window);
    onTestFinished(() => root.dispose());
    const rows = new FoQueryParentNode("Rows", root.root);
    root.appendParent(rows);
    const button = mountButton();
    rows.appendLeaf(new FoQueryLeafNode(["Item"], root.root), button);
    button.focus();
    const request = root.requestFocus("history(//Rows)[2]", { timeout: 2000 });
    const last = () => request.diagnostics?.events.at(-1);
    await vi.waitFor(() => expect(last()).toMatchObject({ xpath: "history(//Rows)" }));
    button.remove();
    await vi.waitFor(() => expect(last()).toMatchObject({ type: "degraded", xpath: "//Rows" }));
    expect(request.status).toBe(RequestStatus.Waiting);
  });

  it.each(["//Item", "history(.)[1]"])(
    "does not count no-op %s requests as new visits",
    async (path) => {
      const root = new FoQueryRootNode(window, "Root", { allowHistoryDuplicates: true });
      const target = mountButton();
      root.appendLeaf(new FoQueryLeafNode(["Item"], root.root), target);
      target.focus();
      for (let i = 0; i < 2; i++) {
        await expect(root.requestFocus(path, { timeout: 500 }).promise).resolves.toBe(
          RequestStatus.Succeeded,
        );
        expect(root.history()).toEqual([target]);
      }
      target.blur();
      target.focus();
      expect(root.history()).toEqual([target, target]);
    },
  );

  it("progresses through history selectors and visits without focusing a partial match", async () => {
    const root = new FoQueryRootNode(window);
    const chat = new FoQueryParentNode("Chat", root.root);
    const list = new FoQueryParentNode("List", root.root);
    const first = mountButton();
    const second = mountButton();
    const path = "history(//Chat/List | //Other, false, true, 2)";
    const request = root.requestFocus(`${path}[2]`, { timeout: 1500 });
    const expectProgress = async (xpath: string, type = "partial-match") => {
      await vi.waitFor(() =>
        expect(request.diagnostics?.events.at(-1)).toMatchObject({ type, xpath }),
      );
      expect(request.status).toBe(RequestStatus.Waiting);
      expect(document.activeElement).not.toBe(first);
    };
    try {
      root.appendParent(chat);
      await expectProgress("//Chat");
      chat.appendParent(list);
      await expectProgress("//Chat/List");
      list.remove();
      await expectProgress("//Chat", "degraded");
      chat.appendParent(list);
      const a = new FoQueryLeafNode(["First"], root.root);
      const b = new FoQueryLeafNode(["Second"], root.root);
      list.appendLeaf(a, first);
      list.appendLeaf(b, second);
      a.onFocusIn();
      await expectProgress(path);
      b.onFocusIn();
      await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
      expect(document.activeElement).toBe(first);
    } finally {
      root.dispose();
    }
  });

  it.each([1, 2])(
    "rematches blocked history position %i when the newest visit disconnects",
    async (position) => {
      const root = new FoQueryRootNode(window);
      const oldest = mountButton();
      const first = mountButton();
      const second = mountButton();
      root.appendLeaf(new FoQueryLeafNode(["Oldest"], root.root), oldest);
      root.appendLeaf(new FoQueryLeafNode(["A"], root.root), first);
      root.appendLeaf(new FoQueryLeafNode(["B"], root.root), second);
      oldest.focus();
      first.focus();
      second.focus();
      const release = root.registerCheck(() => false);
      const request = root.requestFocus(`history(.)[${position}]`, { timeout: 500 });
      second.remove();
      release();
      await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
      expect(document.activeElement).toBe(position === 1 ? first : oldest);
    },
  );

  it("ranks sibling parents by recency without reordering their ascending histories", async () => {
    const root = new FoQueryRootNode(window);
    const buttons = [mountButton(), mountButton(), mountButton(), mountButton()];
    for (const pair of [buttons.slice(0, 2), buttons.slice(2)]) {
      const pane = new FoQueryParentNode("Pane", root.root, { focus: "history(., false, false)" });
      root.appendParent(pane);
      for (const button of pair) {
        pane.appendLeaf(new FoQueryLeafNode(["Item"], root.root), button);
        button.focus();
      }
    }
    await expect(root.requestFocus("//Pane", { timeout: 500 }).promise).resolves.toBe(
      RequestStatus.Succeeded,
    );
    expect(document.activeElement).toBe(buttons[2]);
  });

  it("waits for a removed parent to reattach before focusing a connected descendant", async () => {
    const root = new FoQueryRootNode(window);
    const panel = new FoQueryParentNode("Panel", root.root);
    root.appendParent(panel);
    const button = mountButton();
    panel.appendLeaf(new FoQueryLeafNode(["Item"], root.root), button);
    const release = panel.registerCheck(() => false);
    const request = panel.requestFocus("./Item", { timeout: 500 });
    panel.remove();
    release();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(request.status).toBe(RequestStatus.Waiting);
    expect(document.activeElement).not.toBe(button);
    root.appendParent(panel);
    await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
  });

  it("skips a detached focus override without delaying a live alternative", async () => {
    const root = new FoQueryRootNode(window);
    const override = vi.fn(() => true);
    root.appendLeaf(
      new FoQueryLeafNode(["Item"], root.root, override),
      document.createElement("button"),
    );
    const live = mountButton();
    root.appendLeaf(new FoQueryLeafNode(["Item"], root.root), live);
    const request = root.requestFocus("//Item", { timeout: 25 });
    await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
    expect(override).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(live);
  });

  it("restores unregistered controls from indexed history and relative parent focus paths", async () => {
    const root = new FoQueryRootNode(window);
    const chat = new FoQueryParentNode("Chat", root.root, { focus: "history(., true, false, 1)" });
    const messages = new FoQueryParentNode("Messages", root.root);
    root.appendParent(chat);
    chat.appendParent(messages);
    const section = document.body.appendChild(document.createElement("section"));
    const unbind = messages.bindRegion(section);
    const first = section.appendChild(document.createElement("button"));
    const second = section.appendChild(document.createElement("input"));
    try {
      first.focus();
      second.focus();
      const request = root.requestFocus("history(//Chat/Messages, false, true, 10)[2]", {
        timeout: 500,
      });
      expect(await request.promise).toBe(RequestStatus.Succeeded);
      expect(document.activeElement).toBe(first);
      expect(messages.history()).toEqual([first, second]);
      expect(await root.requestFocus("//Chat", { timeout: 500 }).promise).toBe(
        RequestStatus.Succeeded,
      );
      expect(document.activeElement).toBe(second);
    } finally {
      unbind();
      section.remove();
    }
  });

  it("applies checks and custom focus callbacks to history requests for registered leaves", async () => {
    const root = new FoQueryRootNode(window);
    const button = document.body.appendChild(document.createElement("button"));
    const focus = vi.fn(() => false);
    const leaf = new FoQueryLeafNode(["Item"], root.root, focus);
    root.appendLeaf(leaf, button);
    try {
      button.focus();
      button.blur();
      const unblock = leaf.registerCheck(() => false);
      const request = root.requestFocus("history(.)[1]", { timeout: 500 });
      expect(request.status).toBe(RequestStatus.Waiting);
      expect(focus).not.toHaveBeenCalled();
      unblock();
      expect(await request.promise).toBe(RequestStatus.Succeeded);
      expect(focus).toHaveBeenCalledOnce();
      expect(document.activeElement).toBe(button);
    } finally {
      leaf.remove();
      button.remove();
    }
  });

  it("focuses a leaf matched by xpath", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    const leaf = new FoQueryLeafNode(["SelectedItem"], rootNode.root);
    main.appendLeaf(leaf, el);

    const focusSpy = vi.spyOn(el, "focus");
    const request = new FoQueryRequest("//main/SelectedItem", rootNode.root);
    const status = await request.promise;

    expect(status).toBe(RequestStatus.Succeeded);
    expect(focusSpy).toHaveBeenCalled();
    document.body.removeChild(el);
  });

  it("focuses a leaf with custom focus function", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = mountButton();
    const customFocus = vi.fn().mockReturnValue(true);
    const leaf = new FoQueryLeafNode(["SelectedItem"], rootNode.root, customFocus);
    main.appendLeaf(leaf, el);

    const focusSpy = vi.spyOn(el, "focus");
    const request = new FoQueryRequest("//main/SelectedItem", rootNode.root);
    const status = await request.promise;

    expect(status).toBe(RequestStatus.Succeeded);
    expect(customFocus).toHaveBeenCalled();
    expect(focusSpy).not.toHaveBeenCalled();
  });

  it("custom focus that calls element.focus() internally does not cancel the request", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);

    // Custom focus that calls el.focus() — this fires focusin on the document.
    // Without _markOwnFocus before the callback, the cancel handler would
    // see the focusin and cancel the request with "focus-moved".
    const customFocus = vi.fn(() => {
      el.focus();
      return true;
    });
    const leaf = new FoQueryLeafNode(["SelectedItem"], rootNode.root, customFocus);
    main.appendLeaf(leaf, el);

    const request = new FoQueryRequest("//main/SelectedItem", rootNode.root);
    const status = await request.promise;

    expect(status).toBe(RequestStatus.Succeeded);
    expect(customFocus).toHaveBeenCalled();
    expect(request.diagnostics!.cancelReason).toBeUndefined();
    document.body.removeChild(el);
  });

  it("custom focus returning false that calls element.focus() does not cancel the request", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);

    // Custom focus calls el.focus() but returns false — falls through to default path.
    // The focusin from the callback's el.focus() should not cancel.
    const customFocus = vi.fn(() => {
      el.focus();
      return false;
    });
    const leaf = new FoQueryLeafNode(["SelectedItem"], rootNode.root, customFocus);
    main.appendLeaf(leaf, el);

    const request = new FoQueryRequest("//main/SelectedItem", rootNode.root);
    const status = await request.promise;

    expect(status).toBe(RequestStatus.Succeeded);
    expect(customFocus).toHaveBeenCalled();
    document.body.removeChild(el);
  });

  it("custom focus returning false with external focus move cancels the request", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    // Leaf check blocks so that _doFocusLeaf is deferred to polling
    const checkReady = false;
    const otherBtn = document.createElement("button");
    document.body.appendChild(otherBtn);

    const el = document.createElement("button");
    document.body.appendChild(el);

    // Custom focus returns false — doesn't handle focus
    const customFocus = vi.fn().mockReturnValue(false);
    const leaf = new FoQueryLeafNode(["Item"], rootNode.root, customFocus);
    main.appendLeaf(leaf, el);
    leaf.registerCheck(() => checkReady);

    const request = new FoQueryRequest("//main/Item", rootNode.root);

    // Polling — check blocks
    await new Promise((r) => setTimeout(r, 80));
    expect(request.status).toBe(RequestStatus.Waiting);

    // External focus move — should cancel the request
    otherBtn.focus();

    const status = await request.promise;
    expect(status).toBe(RequestStatus.Canceled);
    expect(request.diagnostics!.cancelReason).toBe("focus-moved");

    document.body.removeChild(el);
    document.body.removeChild(otherBtn);
  });

  it("falls back to element.focus when custom focus returns false", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    const customFocus = vi.fn().mockReturnValue(false);
    const leaf = new FoQueryLeafNode(["SelectedItem"], rootNode.root, customFocus);
    main.appendLeaf(leaf, el);

    const focusSpy = vi.spyOn(el, "focus");
    const request = new FoQueryRequest("//main/SelectedItem", rootNode.root);
    const status = await request.promise;

    expect(status).toBe(RequestStatus.Succeeded);
    expect(customFocus).toHaveBeenCalled();
    expect(focusSpy).toHaveBeenCalled();
    document.body.removeChild(el);
  });

  it("resolves NoCandidates when parent matched but has no focus", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const request = new FoQueryRequest("//main", rootNode.root);
    const status = await request.promise;

    expect(status).toBe(RequestStatus.NoCandidates);
    expect(request.diagnostics!.matchedElements.length).toBe(1);
    expect(request.diagnostics!.candidates.length).toBe(0);
    expect(request.diagnostics!.winner).toBeUndefined();
  });

  it("evaluates string focus as relative xpath on parent", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root, { focus: "./SelectedItem" });
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    const leaf = new FoQueryLeafNode(["SelectedItem"], rootNode.root);
    main.appendLeaf(leaf, el);

    const focusSpy = vi.spyOn(el, "focus");
    const request = new FoQueryRequest("//main", rootNode.root);
    const status = await request.promise;

    expect(status).toBe(RequestStatus.Succeeded);
    expect(focusSpy).toHaveBeenCalled();
    document.body.removeChild(el);
  });

  it("calls parent arbiter when string focus yields multiple candidates", async () => {
    const rootNode = new FoQueryRootNode(window);
    const arbiter = vi.fn(
      (candidates: Types.FoQueryXmlElement[]) => candidates[candidates.length - 1],
    );
    const main = new FoQueryParentNode("main", rootNode.root, { focus: "./*", arbiter });
    rootNode.appendParent(main);

    const el1 = document.createElement("button");
    const el2 = document.createElement("button");
    document.body.appendChild(el1);
    document.body.appendChild(el2);
    const leaf1 = new FoQueryLeafNode(["SelectedItem"], rootNode.root);
    const leaf2 = new FoQueryLeafNode(["DefaultItem"], rootNode.root);
    main.appendLeaf(leaf1, el1);
    main.appendLeaf(leaf2, el2);

    const focus1Spy = vi.spyOn(el1, "focus");
    const focus2Spy = vi.spyOn(el2, "focus");

    const request = new FoQueryRequest("//main", rootNode.root);
    const status = await request.promise;

    expect(status).toBe(RequestStatus.Succeeded);
    expect(arbiter).toHaveBeenCalled();
    expect(focus1Spy).not.toHaveBeenCalled();
    expect(focus2Spy).toHaveBeenCalled();
    document.body.removeChild(el1);
    document.body.removeChild(el2);
  });

  it("resolves when matching leaf is added after request", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const request = new FoQueryRequest("//main/SelectedItem", rootNode.root);

    const el = document.createElement("button");
    document.body.appendChild(el);
    const leaf = new FoQueryLeafNode(["SelectedItem"], rootNode.root);
    main.appendLeaf(leaf, el);

    const status = await request.promise;
    expect(status).toBe(RequestStatus.Succeeded);
    document.body.removeChild(el);
  });

  it("can be canceled", async () => {
    const rootNode = new FoQueryRootNode(window);
    const request = new FoQueryRequest("//nonexistent", rootNode.root);
    request.cancel();
    const status = await request.promise;
    expect(status).toBe(RequestStatus.Canceled);
  });

  it("recursively evaluates nested parent string focus", async () => {
    const rootNode = new FoQueryRootNode(window);
    const app = new FoQueryParentNode("app", rootNode.root, { focus: "./content" });
    rootNode.appendParent(app);
    const content = new FoQueryParentNode("content", rootNode.root, { focus: "./SelectedItem" });
    app.appendParent(content);

    const el = document.createElement("button");
    document.body.appendChild(el);
    const leaf = new FoQueryLeafNode(["SelectedItem"], rootNode.root);
    content.appendLeaf(leaf, el);

    const focusSpy = vi.spyOn(el, "focus");
    const request = new FoQueryRequest("//app", rootNode.root);
    const status = await request.promise;

    expect(status).toBe(RequestStatus.Succeeded);
    expect(focusSpy).toHaveBeenCalled();
    document.body.removeChild(el);
  });

  // --- Diagnostics ---

  it("provides diagnostics with matched elements, candidates, and winner", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    const leaf = new FoQueryLeafNode(["SelectedItem"], rootNode.root);
    main.appendLeaf(leaf, el);

    const request = new FoQueryRequest("//main/SelectedItem", rootNode.root);
    await request.promise;

    expect(request.diagnostics).toBeDefined();
    expect(request.diagnostics!.matchedElements.length).toBe(1);
    expect(request.diagnostics!.candidates.length).toBe(1);
    expect(request.diagnostics!.winner).toBeDefined();
    expect(request.diagnostics!.winner!.foQueryLeafNode!.element).toBe(el);
    document.body.removeChild(el);
  });

  it("never focuses an arbiter's stale selection from an earlier query", async () => {
    let remembered: Types.FoQueryXmlElement | undefined;
    const root = new FoQueryRootNode(window, "Root", {
      arbiter: (choices) => (remembered ??= choices[0]),
    });
    const old = document.createElement("button");
    const current = document.createElement("button");
    document.body.append(old, current);
    try {
      for (const name of ["Old", "Current"]) {
        root.appendLeaf(new FoQueryLeafNode([name], root.root), name === "Old" ? old : current);
        root.appendLeaf(new FoQueryLeafNode([name], root.root), mountButton());
      }
      await root.requestFocus("//Old").promise;
      const request = root.requestFocus("//Current", { timeout: 500 });
      await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
      expect(document.activeElement).toBe(current);
    } finally {
      old.remove();
      current.remove();
    }
  });

  it("keeps fallbacks when an arbiter destructively narrows its input", async () => {
    const root = new FoQueryRootNode(window, "Root", {
      arbiter: (choices) => {
        choices.length = 1;
        return choices[0];
      },
    });
    const blocked = new FoQueryLeafNode(["Item"], root.root);
    blocked.registerCheck(() => false);
    const button = document.createElement("button");
    document.body.append(button);
    root.appendLeaf(blocked, mountButton());
    root.appendLeaf(new FoQueryLeafNode(["Item"], root.root), button);
    try {
      const request = root.requestFocus("//Item", { timeout: 500 });
      await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
      expect(document.activeElement).toBe(button);
      expect(request.diagnostics?.candidates).toHaveLength(2);
    } finally {
      button.remove();
    }
  });

  it("diagnostics shows all candidates and arbiter winner", async () => {
    const rootArbiter = vi.fn((candidates: Types.FoQueryXmlElement[]) => candidates[1]);
    const rootNode = new FoQueryRootNode(window, "Root", { arbiter: rootArbiter });

    const header = new FoQueryParentNode("header", rootNode.root);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(header);
    rootNode.appendParent(main);

    const el1 = document.createElement("button");
    const el2 = document.createElement("button");
    document.body.appendChild(el1);
    document.body.appendChild(el2);
    header.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el1);
    main.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el2);

    const request = new FoQueryRequest("//SelectedItem", rootNode.root);
    await request.promise;

    expect(request.diagnostics!.matchedElements.length).toBe(2);
    expect(request.diagnostics!.candidates.length).toBe(2);
    expect(request.diagnostics!.winner!.foQueryLeafNode!.element).toBe(el2);
    document.body.removeChild(el1);
    document.body.removeChild(el2);
  });

  it("diagnostics includes startedAt, resolvedAt, and xpath", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el);

    const before = Date.now();
    const request = new FoQueryRequest("//main/SelectedItem", rootNode.root);
    await request.promise;
    const after = Date.now();

    expect(request.diagnostics!.xpath).toBe("//main/SelectedItem");
    expect(request.diagnostics!.startedAt).toBeGreaterThanOrEqual(before);
    expect(request.diagnostics!.startedAt).toBeLessThanOrEqual(after);
    expect(request.diagnostics!.resolvedAt).toBeDefined();
    expect(request.diagnostics!.resolvedAt!).toBeGreaterThanOrEqual(request.diagnostics!.startedAt);
    expect(request.diagnostics!.resolvedAt!).toBeLessThanOrEqual(after);

    document.body.removeChild(el);
  });

  it("diagnostics resolvedAt is set on timeout", async () => {
    const rootNode = new FoQueryRootNode(window);

    const request = new FoQueryRequest("//nonexistent", rootNode.root, { timeout: 100 });
    await request.promise;

    expect(request.diagnostics!.resolvedAt).toBeDefined();
    expect(request.diagnostics!.resolvedAt!).toBeGreaterThanOrEqual(request.diagnostics!.startedAt);
  });

  it("diagnostics resolvedAt is set on cancel", async () => {
    const rootNode = new FoQueryRootNode(window);

    const request = new FoQueryRequest("//nonexistent", rootNode.root, { timeout: 5000 });
    request.cancel();
    await request.promise;

    expect(request.diagnostics!.resolvedAt).toBeDefined();
    expect(request.diagnostics!.xpath).toBe("//nonexistent");
  });

  it("diagnostics resolvedAt is undefined while request is pending", () => {
    const rootNode = new FoQueryRootNode(window);

    const request = new FoQueryRequest("//nonexistent", rootNode.root, { timeout: 5000 });

    expect(request.diagnostics).toBeDefined();
    expect(request.diagnostics!.startedAt).toBeGreaterThan(0);
    expect(request.diagnostics!.resolvedAt).toBeUndefined();

    request.cancel();
  });

  it("diagnostics xpath matches for parent-bound request", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el);

    const request = new FoQueryRequest("./SelectedItem", main.node);
    await request.promise;

    expect(request.diagnostics!.xpath).toBe("./SelectedItem");
    expect(request.diagnostics!.resolvedAt).toBeDefined();

    document.body.removeChild(el);
  });

  // --- lastFocused sorting ---

  it("preserves actual focus order when two leaves share a millisecond timestamp", async () => {
    const root = new FoQueryRootNode(window);
    const first = document.createElement("button");
    const second = document.createElement("button");
    document.body.append(first, second);
    const a = new FoQueryLeafNode(["Item"], root.root);
    const b = new FoQueryLeafNode(["Item"], root.root);
    root.appendLeaf(a, first);
    root.appendLeaf(b, second);
    const clock = vi.spyOn(Date, "now").mockReturnValue(500);
    try {
      first.focus();
      second.focus();
      second.blur();
      expect(a.leaf.lastFocused).toBe(b.leaf.lastFocused);
      await root.requestFocus("//Item").promise;
      expect(document.activeElement).toBe(second);
    } finally {
      clock.mockRestore();
      first.remove();
      second.remove();
    }
  });

  it("picks the most recently focused candidate", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el1 = document.createElement("button");
    const el2 = document.createElement("button");
    document.body.appendChild(el1);
    document.body.appendChild(el2);
    const leaf1 = new FoQueryLeafNode(["SelectedItem"], rootNode.root);
    const leaf2 = new FoQueryLeafNode(["SelectedItem"], rootNode.root);
    main.appendLeaf(leaf1, el1);
    main.appendLeaf(leaf2, el2);

    leaf1.leaf.lastFocused = 100;
    leaf2.leaf.lastFocused = 200;

    const focus1Spy = vi.spyOn(el1, "focus");
    const focus2Spy = vi.spyOn(el2, "focus");

    const request = new FoQueryRequest("//main/SelectedItem", rootNode.root);
    await request.promise;

    expect(focus2Spy).toHaveBeenCalled();
    expect(focus1Spy).not.toHaveBeenCalled();
    document.body.removeChild(el1);
    document.body.removeChild(el2);
  });

  it("passes candidates sorted by lastFocused to arbiter", async () => {
    const capturedOrder: (number | undefined)[] = [];
    const rootArbiter = vi.fn((candidates: Types.FoQueryXmlElement[]) => {
      for (const c of candidates) {
        capturedOrder.push(c.foQueryLeafNode?.lastFocused);
      }
      return candidates[0];
    });
    const rootNode = new FoQueryRootNode(window, "Root", { arbiter: rootArbiter });
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el1 = document.createElement("button");
    const el2 = document.createElement("button");
    const el3 = document.createElement("button");
    document.body.appendChild(el1);
    document.body.appendChild(el2);
    document.body.appendChild(el3);
    const leaf1 = new FoQueryLeafNode(["SelectedItem"], rootNode.root);
    const leaf2 = new FoQueryLeafNode(["SelectedItem"], rootNode.root);
    const leaf3 = new FoQueryLeafNode(["SelectedItem"], rootNode.root);
    main.appendLeaf(leaf1, el1);
    main.appendLeaf(leaf2, el2);
    main.appendLeaf(leaf3, el3);

    await new Promise((r) => setTimeout(r, 10));

    leaf1.leaf.lastFocused = 100;
    leaf2.leaf.lastFocused = 300;
    leaf3.leaf.lastFocused = 200;

    const request = new FoQueryRequest("//main/SelectedItem", rootNode.root);
    await request.promise;

    expect(capturedOrder).toEqual([300, 200, 100]);

    document.body.removeChild(el1);
    document.body.removeChild(el2);
    document.body.removeChild(el3);
  });

  it("uses parent lastFocused as fallback when sub-candidates lack it", async () => {
    const rootNode = new FoQueryRootNode(window);

    const sidebar = new FoQueryParentNode("sidebar", rootNode.root, { focus: "./SelectedItem" });
    const content = new FoQueryParentNode("content", rootNode.root, { focus: "./SelectedItem" });
    rootNode.appendParent(sidebar);
    rootNode.appendParent(content);

    const el1 = document.createElement("button");
    const el2 = document.createElement("button");
    document.body.appendChild(el1);
    document.body.appendChild(el2);
    const sLeaf = new FoQueryLeafNode(["SelectedItem"], rootNode.root);
    const cLeaf = new FoQueryLeafNode(["SelectedItem"], rootNode.root);
    sidebar.appendLeaf(sLeaf, el1);
    content.appendLeaf(cLeaf, el2);

    (document.activeElement as HTMLElement)?.blur();
    sLeaf.leaf.lastFocused = undefined;
    cLeaf.leaf.lastFocused = undefined;

    sidebar.node.lastFocused = 100;
    content.node.lastFocused = 200;

    const focus1Spy = vi.spyOn(el1, "focus");
    const focus2Spy = vi.spyOn(el2, "focus");

    const request = new FoQueryRequest("/Root/*", rootNode.root);
    await request.promise;

    expect(focus2Spy).toHaveBeenCalled();
    expect(focus1Spy).not.toHaveBeenCalled();

    document.body.removeChild(el1);
    document.body.removeChild(el2);
  });

  // --- Parent-bound requests ---

  it("evaluates xpath relative to parent when parent-bound", async () => {
    const rootNode = new FoQueryRootNode(window);

    const header = new FoQueryParentNode("header", rootNode.root);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(header);
    rootNode.appendParent(main);

    const el1 = document.createElement("button");
    const el2 = document.createElement("button");
    document.body.appendChild(el1);
    document.body.appendChild(el2);
    header.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el1);
    main.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el2);

    const focus1Spy = vi.spyOn(el1, "focus");
    const focus2Spy = vi.spyOn(el2, "focus");

    const request = new FoQueryRequest("./SelectedItem", main.node);
    await request.promise;

    expect(focus2Spy).toHaveBeenCalled();
    expect(focus1Spy).not.toHaveBeenCalled();

    document.body.removeChild(el1);
    document.body.removeChild(el2);
  });

  it("parent-bound request still reacts to tree changes via subscription", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const request = new FoQueryRequest("./SelectedItem", main.node);

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el);

    const status = await request.promise;
    expect(status).toBe(RequestStatus.Succeeded);
    document.body.removeChild(el);
  });

  // --- requestFocus convenience method ---

  it("root.requestFocus creates a request evaluated from root", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el);

    const foQueryRequest = rootNode.requestFocus("//main/SelectedItem");
    const status = await foQueryRequest.promise;
    expect(status).toBe(RequestStatus.Succeeded);
    document.body.removeChild(el);
  });

  it("parent.requestFocus creates a request evaluated from parent", async () => {
    const rootNode = new FoQueryRootNode(window);
    const header = new FoQueryParentNode("header", rootNode.root);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(header);
    rootNode.appendParent(main);

    const el1 = document.createElement("button");
    const el2 = document.createElement("button");
    document.body.appendChild(el1);
    document.body.appendChild(el2);
    header.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el1);
    main.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el2);

    const focus1Spy = vi.spyOn(el1, "focus");
    const focus2Spy = vi.spyOn(el2, "focus");

    const foQueryRequest = main.requestFocus("./SelectedItem");
    await foQueryRequest.promise;

    expect(focus2Spy).toHaveBeenCalled();
    expect(focus1Spy).not.toHaveBeenCalled();

    document.body.removeChild(el1);
    document.body.removeChild(el2);
  });

  // --- Parent axis (..) from child context ---

  it("parent axis (..) focuses parent with string focus from child context", async () => {
    const rootNode = new FoQueryRootNode(window);

    const messages = new FoQueryParentNode("messages", rootNode.root, {
      focus: "./MessageInput",
    });
    rootNode.appendParent(messages);

    const compose = new FoQueryParentNode("compose", rootNode.root);
    messages.appendParent(compose);

    const el = document.createElement("input");
    document.body.appendChild(el);
    messages.appendLeaf(new FoQueryLeafNode(["MessageInput"], rootNode.root), el);

    const focusSpy = vi.spyOn(el, "focus");

    // ".." from compose context should match <messages>, which has string focus
    const request = new FoQueryRequest("..", compose.node);
    const status = await request.promise;

    expect(status).toBe(RequestStatus.Succeeded);
    expect(focusSpy).toHaveBeenCalled();
    expect(request.diagnostics!.matchedElements.length).toBe(1);
    expect(request.diagnostics!.candidates.length).toBe(1);
    document.body.removeChild(el);
  });

  it("parent axis (..) resolves NoCandidates when parent has no focus", async () => {
    const rootNode = new FoQueryRootNode(window);

    const messages = new FoQueryParentNode("messages", rootNode.root);
    rootNode.appendParent(messages);

    const compose = new FoQueryParentNode("compose", rootNode.root);
    messages.appendParent(compose);

    // ".." from compose matches <messages>, but messages has no focus property
    // so it should not be a candidate
    const request = new FoQueryRequest("..", compose.node);
    const status = await request.promise;

    expect(status).toBe(RequestStatus.NoCandidates);
    expect(request.diagnostics!.matchedElements.length).toBe(1);
    expect(request.diagnostics!.candidates.length).toBe(0);
  });

  it("parent axis (..) waits when parent has string focus with no current sub-candidates", async () => {
    const rootNode = new FoQueryRootNode(window);

    const messages = new FoQueryParentNode("messages", rootNode.root, {
      focus: "./thread/SelectedItem",
    });
    rootNode.appendParent(messages);

    // messages matched but ./thread/SelectedItem doesn't exist yet
    // Should NOT resolve NoCandidates — should wait
    const request = new FoQueryRequest("//messages", rootNode.root);

    // Give it a tick to ensure it doesn't resolve immediately
    await new Promise((r) => setTimeout(r, 50));
    expect(request.status).toBe(RequestStatus.Waiting);

    // Now add thread with SelectedItem — request should resolve
    const thread = new FoQueryParentNode("thread", rootNode.root);
    messages.appendParent(thread);

    const el = document.createElement("button");
    document.body.appendChild(el);
    thread.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el);

    const status = await request.promise;
    expect(status).toBe(RequestStatus.Succeeded);
    document.body.removeChild(el);
  });

  // --- Parent-bound with string focus ---

  it("parent-bound request resolves via parent string focus", async () => {
    const rootNode = new FoQueryRootNode(window);

    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const content = new FoQueryParentNode("content", rootNode.root, { focus: "./SelectedItem" });
    main.appendParent(content);

    const el = document.createElement("button");
    document.body.appendChild(el);
    content.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el);

    const focusSpy = vi.spyOn(el, "focus");

    // Request bound to main, matches content which has string focus
    const request = new FoQueryRequest("./content", main.node);
    await request.promise;

    expect(focusSpy).toHaveBeenCalled();
    expect(request.diagnostics!.candidates.length).toBe(1);

    document.body.removeChild(el);
  });

  // --- Edge cases ---

  it("returns empty diagnostics when xpath matches nothing", async () => {
    const rootNode = new FoQueryRootNode(window);

    const request = new FoQueryRequest("//nonexistent", rootNode.root);
    // No candidates, no matched elements — stays waiting
    request.cancel();
    await request.promise;

    // Diagnostics should still have been set from _matchPath
    expect(request.diagnostics).toBeDefined();
    expect(request.diagnostics!.matchedElements.length).toBe(0);
    expect(request.diagnostics!.candidates.length).toBe(0);
    expect(request.diagnostics!.winner).toBeUndefined();
  });

  it("handles multiple concurrent requests on same tree", async () => {
    const rootNode = new FoQueryRootNode(window);

    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el1 = document.createElement("button");
    const el2 = document.createElement("button");
    document.body.appendChild(el1);
    document.body.appendChild(el2);
    main.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el1);
    main.appendLeaf(new FoQueryLeafNode(["DefaultItem"], rootNode.root), el2);

    const req1 = new FoQueryRequest("//main/SelectedItem", rootNode.root);
    const req2 = new FoQueryRequest("//main/DefaultItem", rootNode.root);

    const [status1, status2] = await Promise.all([req1.promise, req2.promise]);

    expect(status1).toBe(RequestStatus.Succeeded);
    expect(status2).toBe(RequestStatus.Succeeded);

    document.body.removeChild(el1);
    document.body.removeChild(el2);
  });

  // --- Progressive matching ---

  it("evaluates partial paths once per burst, while checking the full path synchronously", async () => {
    const root = new FoQueryRootNode(window);
    const evaluate = vi.spyOn(root.root.xmlDoc, "evaluate");
    const xpath = "//Panel/Section/Item";
    vi.useFakeTimers();
    const request = root.requestFocus(xpath);
    try {
      root.appendParent(new FoQueryParentNode("Panel", root.root));
      for (let i = 0; i < 49; i++) root.appendParent(new FoQueryParentNode("Other", root.root));
      expect(evaluate).toHaveBeenCalledTimes(51);
      vi.advanceTimersByTime(25);
      expect(evaluate).toHaveBeenCalledTimes(53);
      expect(request.diagnostics?.events).toEqual([
        expect.objectContaining({ type: "partial-match", xpath: "//Panel" }),
      ]);
    } finally {
      request.cancel();
      await request.promise;
      evaluate.mockRestore();
      vi.useRealTimers();
    }
  });

  it("drops a scheduled partial match when a full match is waiting for checks", async () => {
    const root = new FoQueryRootNode(window);
    const panel = new FoQueryParentNode("Panel", root.root);
    root.appendParent(panel);
    root.registerCheck(() => false);
    vi.useFakeTimers();
    const request = root.requestFocus("//Panel/Item");
    try {
      panel.appendLeaf(new FoQueryLeafNode(["Item"], root.root), mountButton());
      vi.advanceTimersByTime(30);
      expect(request.diagnostics?.events.map((event) => event.type)).toEqual([
        "matched-pending-checks",
      ]);
    } finally {
      request.cancel();
      await request.promise;
      vi.useRealTimers();
    }
  });

  it("progressive: resolves immediately when full xpath matches", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el);

    const request = new FoQueryRequest("//main/SelectedItem", rootNode.root, { timeout: 5000 });
    const status = await request.promise;

    expect(status).toBe(RequestStatus.Succeeded);
    document.body.removeChild(el);
  });

  it("progressive: tracks partial matches when full xpath doesn't match yet", async () => {
    const rootNode = new FoQueryRootNode(window);

    // Full query has predicates: //main[@active='true']/SelectedItem
    // Simplification chain: //main[@active='true']/SelectedItem → //main/SelectedItem
    // After adding main + leaf, //main/SelectedItem matches but full query doesn't
    const request = new FoQueryRequest("//main[@active='true']/SelectedItem", rootNode.root, {
      timeout: 1000,
    });

    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el);

    await new Promise((r) => setTimeout(r, 50));

    expect(request.diagnostics).toBeDefined();
    expect(request.diagnostics!.events.length).toBeGreaterThan(0);
    expect(request.diagnostics!.events[0].type).toBe("partial-match");

    request.cancel();
    await request.promise;
    document.body.removeChild(el);
  });

  it("progressive: resolves when tree grows to match full xpath", async () => {
    const rootNode = new FoQueryRootNode(window);

    // Query without predicates — no simplification chain, but tests timeout + eventual match
    const request = new FoQueryRequest("//main/SelectedItem", rootNode.root, { timeout: 5000 });

    // Tree grows: first main, then leaf
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el);

    const status = await request.promise;

    expect(status).toBe(RequestStatus.Succeeded);

    document.body.removeChild(el);
  });

  it("progressive: times out when full xpath never matches", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const request = new FoQueryRequest("//main/NonExistent", rootNode.root, { timeout: 200 });
    const status = await request.promise;

    expect(status).toBe(RequestStatus.TimedOut);
    expect(request.diagnostics).toBeDefined();
  });

  it("progressive: records degradation when partial match disappears", async () => {
    const rootNode = new FoQueryRootNode(window);

    // Use predicate so we get simplifications: //main[@x]/SelectedItem → //main/SelectedItem
    const request = new FoQueryRequest("//main[@x]/SelectedItem", rootNode.root, { timeout: 500 });

    // Add main + leaf — //main/SelectedItem matches (partial)
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el);

    await new Promise((r) => setTimeout(r, 50));

    // Verify partial match was recorded
    expect(request.diagnostics!.events.length).toBeGreaterThan(0);

    // Remove main — degradation
    main.remove();

    await new Promise((r) => setTimeout(r, 50));

    const lostOrDegraded = request.diagnostics!.events.filter(
      (m) => m.type === "degraded" || m.type === "lost-match",
    );
    expect(lostOrDegraded.length).toBeGreaterThan(0);

    request.cancel();
    await request.promise;
    document.body.removeChild(el);
  });

  it("progressive: coalesces transient partial regressions before recording degradation", async () => {
    const rootNode = new FoQueryRootNode(window);
    const request = new FoQueryRequest("//main[@x]/sidebar[@y]/SelectedItem", rootNode.root, {
      timeout: 500,
    });
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);
    const sidebar = new FoQueryParentNode("sidebar", rootNode.root);
    main.appendParent(sidebar);

    await new Promise((r) => setTimeout(r, 50));

    sidebar.remove();
    await new Promise((r) => setTimeout(r, 0));
    main.appendParent(new FoQueryParentNode("sidebar", rootNode.root));
    await new Promise((r) => setTimeout(r, 50));

    expect(request.diagnostics!.events.some((event) => event.type === "degraded")).toBe(false);
    expect(request.diagnostics!.events.some((event) => event.type === "lost-match")).toBe(false);

    request.cancel();
    await request.promise;
  });

  // --- Single active request ---

  it("consecutive requestFocus cancels the pending previous request", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    // req1 targets something that doesn't exist yet — stays pending
    const req1 = rootNode.requestFocus("//main/NonExistent", { timeout: 5000 });

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["DefaultItem"], rootNode.root), el);

    // req2 should cancel req1
    const req2 = rootNode.requestFocus("//main/DefaultItem");

    const [status1, status2] = await Promise.all([req1.promise, req2.promise]);

    expect(status1).toBe(RequestStatus.Canceled);
    expect(status2).toBe(RequestStatus.Succeeded);

    document.body.removeChild(el);
  });

  it("requestFocus on different parents also cancels pending previous", async () => {
    const rootNode = new FoQueryRootNode(window);
    const header = new FoQueryParentNode("header", rootNode.root);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(header);
    rootNode.appendParent(main);

    // req1 targets something that doesn't exist — stays pending
    const req1 = header.requestFocus("./NonExistent", { timeout: 5000 });

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el);

    // req2 on different parent cancels req1
    const req2 = main.requestFocus("./SelectedItem");

    const [status1, status2] = await Promise.all([req1.promise, req2.promise]);

    expect(status1).toBe(RequestStatus.Canceled);
    expect(status2).toBe(RequestStatus.Succeeded);

    document.body.removeChild(el);
  });

  // --- Corner cases ---

  it("already-resolved request does not block a new requestFocus", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el1 = document.createElement("button");
    document.body.appendChild(el1);
    main.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el1);

    // req1 resolves immediately (full match exists)
    const req1 = rootNode.requestFocus("//main/SelectedItem");
    await req1.promise;
    expect(req1.status).toBe(RequestStatus.Succeeded);

    // req2 should work fine — req1 is already resolved, shouldn't interfere
    const el2 = document.createElement("button");
    document.body.appendChild(el2);
    main.appendLeaf(new FoQueryLeafNode(["DefaultItem"], rootNode.root), el2);

    const req2 = rootNode.requestFocus("//main/DefaultItem");
    await req2.promise;
    expect(req2.status).toBe(RequestStatus.Succeeded);

    document.body.removeChild(el1);
    document.body.removeChild(el2);
  });

  it("resolved request unsubscribes and doesn't react to further tree changes", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el);

    const request = new FoQueryRequest("//main/SelectedItem", rootNode.root);
    await request.promise;

    const diagAfterResolve = request.diagnostics!;
    const matchCountAfterResolve = diagAfterResolve.matchedElements.length;

    // Further tree mutations should not update diagnostics
    const el2 = document.createElement("button");
    document.body.appendChild(el2);
    main.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el2);

    expect(request.diagnostics!.matchedElements.length).toBe(matchCountAfterResolve);

    document.body.removeChild(el);
    document.body.removeChild(el2);
  });

  it("progressive: diagnostics timestamps are monotonically increasing", async () => {
    const rootNode = new FoQueryRootNode(window);

    const request = new FoQueryRequest("//main[@x]/SelectedItem", rootNode.root, {
      timeout: 2000,
    });

    // Build tree step by step
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);
    await new Promise((r) => setTimeout(r, 50));

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el);
    await new Promise((r) => setTimeout(r, 50));

    // Remove leaf to trigger degradation
    main.node.leafs.forEach((leaf) => {
      leaf.xmlElements.forEach((xmlEl) => xmlEl.remove());
    });
    main.node.leafs.clear();
    rootNode.root.notify(main.node, true);
    await new Promise((r) => setTimeout(r, 50));

    request.cancel();
    await request.promise;

    const timestamps = request.diagnostics!.events.map((m) => m.timestamp);
    for (let i = 1; i < timestamps.length; i++) {
      expect(timestamps[i]).toBeGreaterThanOrEqual(timestamps[i - 1]);
    }

    document.body.removeChild(el);
  });

  it("progressive: full match at step N stops progressive tracking", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    // Request with timeout — waits for tree to build
    const request = new FoQueryRequest("//main/SelectedItem", rootNode.root, { timeout: 5000 });

    // Step 1: add leaf — full match, resolves
    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el);

    const status = await request.promise;
    expect(status).toBe(RequestStatus.Succeeded);

    // Further tree changes after resolve shouldn't add progressive entries
    const progressiveCountAtResolve = request.diagnostics!.events.length;

    const el2 = document.createElement("button");
    document.body.appendChild(el2);
    main.appendLeaf(new FoQueryLeafNode(["DefaultItem"], rootNode.root), el2);

    expect(request.diagnostics!.events.length).toBe(progressiveCountAtResolve);

    document.body.removeChild(el);
    document.body.removeChild(el2);
  });

  it("progressive: partial match depth improves as tree grows", async () => {
    const rootNode = new FoQueryRootNode(window);

    // //main[@x]/sidebar[@y]/SelectedItem simplifies to:
    // //main[@x]/sidebar/SelectedItem, //main/sidebar/SelectedItem
    const request = new FoQueryRequest("//main[@x]/sidebar[@y]/SelectedItem", rootNode.root, {
      timeout: 2000,
    });

    // Step 1: add main — matches simplified //main/sidebar/SelectedItem? No, sidebar doesn't exist.
    // Actually //main matches when we strip all predicates from the first expression
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);
    await new Promise((r) => setTimeout(r, 20));

    const countAfterMain = request.diagnostics!.events.length;

    // Step 2: add sidebar — deeper match
    const sidebar = new FoQueryParentNode("sidebar", rootNode.root);
    main.appendParent(sidebar);
    await new Promise((r) => setTimeout(r, 20));

    // Step 3: add leaf — even deeper match
    const el = document.createElement("button");
    document.body.appendChild(el);
    sidebar.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el);
    await new Promise((r) => setTimeout(r, 20));

    // We should have progressive entries, each getting closer
    expect(request.diagnostics!.events.length).toBeGreaterThan(countAfterMain);

    // None should be degraded
    const degraded = request.diagnostics!.events.filter((m) => m.type === "degraded");
    expect(degraded.length).toBe(0);

    request.cancel();
    await request.promise;
    document.body.removeChild(el);
  });

  it("timeout cancels and cleans up pending request", async () => {
    const rootNode = new FoQueryRootNode(window);

    const request = new FoQueryRequest("//nonexistent", rootNode.root, { timeout: 100 });
    const status = await request.promise;

    expect(status).toBe(RequestStatus.TimedOut);

    // After timeout, a new requestFocus should work without interference
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el);

    const req2 = rootNode.requestFocus("//main/SelectedItem");
    const status2 = await req2.promise;
    expect(status2).toBe(RequestStatus.Succeeded);

    document.body.removeChild(el);
  });

  it("multiple concurrent FoQueryRequest constructors — only last one active", async () => {
    const rootNode = new FoQueryRootNode(window);

    // Three requests created in sequence, all pending
    const req1 = new FoQueryRequest("//a", rootNode.root, { timeout: 5000 });
    const req2 = new FoQueryRequest("//b", rootNode.root, { timeout: 5000 });
    const req3 = new FoQueryRequest("//c", rootNode.root, { timeout: 5000 });

    // req1 and req2 should be canceled by req3
    req3.cancel();

    const [s1, s2, s3] = await Promise.all([req1.promise, req2.promise, req3.promise]);

    expect(s1).toBe(RequestStatus.Canceled);
    expect(s2).toBe(RequestStatus.Canceled);
    expect(s3).toBe(RequestStatus.Canceled);
  });

  // --- Cancel on user interaction ---

  it("cancels pending request when user clicks on the page", async () => {
    const rootNode = new FoQueryRootNode(window);

    const request = new FoQueryRequest("//nonexistent", rootNode.root, { timeout: 5000 });

    // Simulate a user click
    document.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));

    const status = await request.promise;
    expect(status).toBe(RequestStatus.Canceled);
  });

  it("cancels pending request when focus moves to another element", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const request = new FoQueryRequest("//nonexistent", rootNode.root, { timeout: 5000 });

    // Simulate focus moving to some other element
    const btn = document.createElement("button");
    document.body.appendChild(btn);
    btn.focus();

    const status = await request.promise;
    expect(status).toBe(RequestStatus.Canceled);
    document.body.removeChild(btn);
  });

  it("does not cancel when focus is caused by the request itself", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el);

    const request = new FoQueryRequest("//main/SelectedItem", rootNode.root);
    const status = await request.promise;

    // Should succeed, not be canceled by its own focus
    expect(status).toBe(RequestStatus.Succeeded);
    document.body.removeChild(el);
  });

  it("removes interaction listeners after request resolves", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["SelectedItem"], rootNode.root), el);

    const req1 = new FoQueryRequest("//main/SelectedItem", rootNode.root);
    await req1.promise;

    // After resolving, clicking should not affect anything
    const req2 = new FoQueryRequest("//nonexistent", rootNode.root, { timeout: 5000 });

    // This click should cancel req2, not interfere with the already-resolved req1
    document.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));

    const status2 = await req2.promise;
    expect(status2).toBe(RequestStatus.Canceled);
    expect(req1.status).toBe(RequestStatus.Succeeded); // unchanged

    document.body.removeChild(el);
  });

  // --- Cancel reasons ---

  it("cancel reason: 'user-click' when mousedown on page", async () => {
    const rootNode = new FoQueryRootNode(window);
    const request = new FoQueryRequest("//nonexistent", rootNode.root, { timeout: 5000 });

    document.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await request.promise;

    expect(request.status).toBe(RequestStatus.Canceled);
    expect(request.diagnostics!.cancelReason).toBe("user-click");
    const cancelEvent = request.diagnostics!.events.find((e) => e.type === "canceled");
    expect(cancelEvent).toBeDefined();
    if (cancelEvent?.type === "canceled") {
      expect(cancelEvent.reason).toBe("user-click");
    }
  });

  it("cancel reason: 'focus-moved' when focus moves to another element", async () => {
    const rootNode = new FoQueryRootNode(window);
    const request = new FoQueryRequest("//nonexistent", rootNode.root, { timeout: 5000 });

    const btn = document.createElement("button");
    document.body.appendChild(btn);
    btn.focus();

    await request.promise;

    expect(request.status).toBe(RequestStatus.Canceled);
    expect(request.diagnostics!.cancelReason).toBe("focus-moved");
    const cancelEvent = request.diagnostics!.events.find((e) => e.type === "canceled");
    if (cancelEvent?.type === "canceled") {
      expect(cancelEvent.reason).toBe("focus-moved");
    }
    document.body.removeChild(btn);
  });

  it("cancel reason: 'superseded' when a new request replaces the current one", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["Item"], rootNode.root), el);

    const req1 = new FoQueryRequest("//nonexistent", rootNode.root, { timeout: 5000 });
    const req2 = new FoQueryRequest("//main/Item", rootNode.root);

    await Promise.all([req1.promise, req2.promise]);

    expect(req1.status).toBe(RequestStatus.Canceled);
    expect(req1.diagnostics!.cancelReason).toBe("superseded");
    const cancelEvent = req1.diagnostics!.events.find((e) => e.type === "canceled");
    if (cancelEvent?.type === "canceled") {
      expect(cancelEvent.reason).toBe("superseded");
    }

    expect(req2.status).toBe(RequestStatus.Succeeded);
    expect(req2.diagnostics!.cancelReason).toBeUndefined();
    document.body.removeChild(el);
  });

  it("cancel reason: 'api' when cancel() is called without a reason", async () => {
    const rootNode = new FoQueryRootNode(window);
    const request = new FoQueryRequest("//nonexistent", rootNode.root);

    request.cancel();
    await request.promise;

    expect(request.status).toBe(RequestStatus.Canceled);
    expect(request.diagnostics!.cancelReason).toBe("api");
    const cancelEvent = request.diagnostics!.events.find((e) => e.type === "canceled");
    if (cancelEvent?.type === "canceled") {
      expect(cancelEvent.reason).toBe("api");
    }
  });

  it("cancel reason: custom reason when cancel() is called with one", async () => {
    const rootNode = new FoQueryRootNode(window);
    const request = new FoQueryRequest("//nonexistent", rootNode.root);

    request.cancel("api");
    await request.promise;

    expect(request.diagnostics!.cancelReason).toBe("api");
  });

  it("no cancelReason on succeeded requests", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["Item"], rootNode.root), el);

    const request = new FoQueryRequest("//main/Item", rootNode.root);
    await request.promise;

    expect(request.status).toBe(RequestStatus.Succeeded);
    expect(request.diagnostics!.cancelReason).toBeUndefined();
    document.body.removeChild(el);
  });

  it("no cancelReason on timed out requests", async () => {
    const rootNode = new FoQueryRootNode(window);
    const request = new FoQueryRequest("//nonexistent", rootNode.root, { timeout: 50 });

    await request.promise;

    expect(request.status).toBe(RequestStatus.TimedOut);
    expect(request.diagnostics!.cancelReason).toBeUndefined();
  });

  // --- Check callbacks ---

  it("check callback on leaf: delays focus until check returns true", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    const leaf = new FoQueryLeafNode(["Item"], rootNode.root);
    main.appendLeaf(leaf, el);

    let ready = false;
    leaf.registerCheck(() => ready);

    const request = new FoQueryRequest("//main/Item", rootNode.root);

    // Should be polling, not yet resolved
    await new Promise((r) => setTimeout(r, 80));
    expect(request.status).toBe(RequestStatus.Waiting);

    // Make check pass
    ready = true;

    // Wait for poll cycle to pick it up
    await new Promise((r) => setTimeout(r, 80));
    expect(request.status).toBe(RequestStatus.Succeeded);
    document.body.removeChild(el);
  });

  it("check callback on parent: applies to all leaves under that parent", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["Item"], rootNode.root), el);

    let ready = false;
    main.registerCheck(() => ready);

    const request = new FoQueryRequest("//main/Item", rootNode.root);

    await new Promise((r) => setTimeout(r, 80));
    expect(request.status).toBe(RequestStatus.Waiting);

    ready = true;

    await new Promise((r) => setTimeout(r, 80));
    expect(request.status).toBe(RequestStatus.Succeeded);
    document.body.removeChild(el);
  });

  it("check callback on root: applies to all leaves", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["Item"], rootNode.root), el);

    let ready = false;
    rootNode.registerCheck(() => ready);

    const request = new FoQueryRequest("//main/Item", rootNode.root);

    await new Promise((r) => setTimeout(r, 80));
    expect(request.status).toBe(RequestStatus.Waiting);

    ready = true;

    await new Promise((r) => setTimeout(r, 80));
    expect(request.status).toBe(RequestStatus.Succeeded);
    document.body.removeChild(el);
  });

  it("all check callbacks must pass: leaf + parent + root", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["Item"], rootNode.root), el);

    let leafReady = false;
    let parentReady = false;
    const rootReady = true;
    rootNode.registerCheck(() => rootReady);
    main.registerCheck(() => parentReady);
    // Register on the leaf via its data node directly
    main.node.leafs.forEach((l) => l.checkCallbacks.add(() => leafReady));

    const request = new FoQueryRequest("//main/Item", rootNode.root);

    await new Promise((r) => setTimeout(r, 80));
    expect(request.status).toBe(RequestStatus.Waiting);

    // Only leaf ready — not enough
    leafReady = true;
    await new Promise((r) => setTimeout(r, 80));
    expect(request.status).toBe(RequestStatus.Waiting);

    // Leaf + parent ready — still not enough (root blocks... wait, root is true)
    parentReady = true;
    await new Promise((r) => setTimeout(r, 80));
    expect(request.status).toBe(RequestStatus.Succeeded);

    document.body.removeChild(el);
  });

  it("unregisterCheck removes the callback", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["Item"], rootNode.root), el);

    const unregister = main.registerCheck(() => false);
    const request = new FoQueryRequest("//main/Item", rootNode.root);

    await new Promise((r) => setTimeout(r, 80));
    expect(request.status).toBe(RequestStatus.Waiting);

    // Unregister — should now pass
    unregister();

    await new Promise((r) => setTimeout(r, 80));
    expect(request.status).toBe(RequestStatus.Succeeded);
    document.body.removeChild(el);
  });

  it("polling stops when request is canceled", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["Item"], rootNode.root), el);

    const checkSpy = vi.fn().mockReturnValue(false);
    main.registerCheck(checkSpy);

    const request = new FoQueryRequest("//main/Item", rootNode.root);

    await new Promise((r) => setTimeout(r, 80));
    expect(request.status).toBe(RequestStatus.Waiting);
    const callsBefore = checkSpy.mock.calls.length;

    request.cancel();
    await request.promise;

    // Wait to verify polling stopped
    await new Promise((r) => setTimeout(r, 100));
    expect(checkSpy.mock.calls.length).toBe(callsBefore);

    document.body.removeChild(el);
  });

  it("defers newly registered checks to the next attempt instead of revisiting a live set", async () => {
    const root = new FoQueryRootNode(window);
    const leaf = new FoQueryLeafNode(["Item"], root.root, () => true);
    root.appendLeaf(leaf, mountButton());
    const check = vi.fn(() => {
      if (check.mock.calls.length === 1) {
        unregister();
        leaf.registerCheck(check);
      }
      return true;
    });
    const unregister = leaf.registerCheck(check);
    await root.requestFocus("//Item").promise;
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("polls a leaf only once per tick even when several aliases match", async () => {
    const root = new FoQueryRootNode(window);
    const leaf = new FoQueryLeafNode(["Item", "Selected", "Default"], root.root);
    const check = vi.fn(() => false);
    leaf.registerCheck(check);
    root.appendLeaf(leaf, mountButton());
    vi.useFakeTimers();
    const request = root.requestFocus("./*");
    try {
      vi.advanceTimersByTime(100);
      expect(check).toHaveBeenCalledTimes(3);
      expect(request.diagnostics?.candidates).toHaveLength(3);
    } finally {
      request.cancel();
      await request.promise;
      vi.useRealTimers();
    }
  });

  it("runs checks only for candidates actually tried, not to populate diagnostics", async () => {
    const root = new FoQueryRootNode(window);
    const check = vi.fn(() => false);
    root.registerCheck(check);
    for (let i = 0; i < 100; i++) {
      root.appendLeaf(new FoQueryLeafNode([`Item${i}`], root.root), mountButton());
    }
    vi.useFakeTimers();
    const request = root.requestFocus("./*");
    try {
      expect(check).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(50);
      expect(check).toHaveBeenCalledTimes(101);
      expect(request.diagnostics?.events).toHaveLength(100);
    } finally {
      request.cancel();
      await request.promise;
      vi.useRealTimers();
    }
  });

  it("does not starve a ready fallback during frequent unrelated tree mutations", async () => {
    const root = new FoQueryRootNode(window);
    const blocked = new FoQueryLeafNode(["Item"], root.root);
    blocked.registerCheck(() => false);
    const fallback = document.createElement("button");
    document.body.append(fallback);
    root.appendLeaf(blocked, mountButton());
    root.appendLeaf(new FoQueryLeafNode(["Item"], root.root), fallback);
    vi.useFakeTimers();
    const request = root.requestFocus("//Item");
    try {
      for (let i = 0; i < 10; i++) {
        vi.advanceTimersByTime(10);
        root.appendParent(new FoQueryParentNode("Unrelated", root.root));
      }
      expect(request.status).toBe(RequestStatus.Succeeded);
      expect(document.activeElement).toBe(fallback);
    } finally {
      request.cancel();
      await request.promise;
      vi.useRealTimers();
      fallback.remove();
    }
  });

  it("polling with multiple candidates: first to pass check wins", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el1 = document.createElement("button");
    const el2 = document.createElement("button");
    document.body.appendChild(el1);
    document.body.appendChild(el2);
    const leaf1 = new FoQueryLeafNode(["Item"], rootNode.root);
    const leaf2 = new FoQueryLeafNode(["Item"], rootNode.root);
    main.appendLeaf(leaf1, el1);
    main.appendLeaf(leaf2, el2);

    // el1 is not ready, el2 becomes ready
    leaf1.registerCheck(() => false);
    let el2Ready = false;
    leaf2.registerCheck(() => el2Ready);

    const focusSpy1 = vi.spyOn(el1, "focus");
    const focusSpy2 = vi.spyOn(el2, "focus");

    const request = new FoQueryRequest("//main/Item", rootNode.root);

    await new Promise((r) => setTimeout(r, 80));
    expect(request.status).toBe(RequestStatus.Waiting);

    el2Ready = true;

    await new Promise((r) => setTimeout(r, 80));
    expect(request.status).toBe(RequestStatus.Succeeded);
    expect(focusSpy1).not.toHaveBeenCalled();
    expect(focusSpy2).toHaveBeenCalled();

    document.body.removeChild(el1);
    document.body.removeChild(el2);
  });

  it("tree mutation during polling re-evaluates the candidates", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el1 = document.createElement("button");
    document.body.appendChild(el1);
    const leaf1 = new FoQueryLeafNode(["Item"], rootNode.root);
    main.appendLeaf(leaf1, el1);

    // el1 never becomes ready
    leaf1.registerCheck(() => false);

    const request = new FoQueryRequest("//main/Item", rootNode.root);

    await new Promise((r) => setTimeout(r, 80));
    expect(request.status).toBe(RequestStatus.Waiting);

    // Add a new leaf (tree mutation) — this triggers _matchPath via subscription
    const el2 = document.createElement("button");
    document.body.appendChild(el2);
    const leaf2 = new FoQueryLeafNode(["Item"], rootNode.root);
    main.appendLeaf(leaf2, el2);

    // el2 has no check callbacks, so it should be focusable immediately
    // _matchPath re-evaluates, finds both candidates, el2 passes checks, focuses el2
    await new Promise((r) => setTimeout(r, 80));
    expect(request.status).toBe(RequestStatus.Succeeded);

    expect(request.diagnostics!.candidates.length).toBe(2);

    document.body.removeChild(el1);
    document.body.removeChild(el2);
  });

  it("check callback receives the actual HTML element", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    el.setAttribute("aria-hidden", "true");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["Item"], rootNode.root), el);

    // Check simulating aria-hidden ancestor detection
    main.registerCheck((element) => {
      return !element.closest("[aria-hidden=true]");
    });

    const request = new FoQueryRequest("//main/Item", rootNode.root);

    await new Promise((r) => setTimeout(r, 80));
    expect(request.status).toBe(RequestStatus.Waiting);

    // Remove aria-hidden
    el.removeAttribute("aria-hidden");

    await new Promise((r) => setTimeout(r, 80));
    expect(request.status).toBe(RequestStatus.Succeeded);
    document.body.removeChild(el);
  });

  // --- Check callback diagnostics ---

  it("diagnostics: records pending event when check fails, ready event when it passes", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    const leaf = new FoQueryLeafNode(["SelectedItem"], rootNode.root);
    main.appendLeaf(leaf, el);

    let ready = false;
    leaf.registerCheck(() => ready);

    const request = new FoQueryRequest("//main/SelectedItem", rootNode.root);

    await new Promise((r) => setTimeout(r, 80));
    expect(request.diagnostics!.events.length).toBe(1);
    const evt0 = request.diagnostics!.events[0];
    expect(evt0.type).toBe("matched-pending-checks");
    if (evt0.type === "matched-pending-checks") {
      expect(evt0.leafNames).toEqual(["SelectedItem"]);
    }

    ready = true;
    await new Promise((r) => setTimeout(r, 80));

    expect(request.status).toBe(RequestStatus.Succeeded);
    expect(request.diagnostics!.events.length).toBe(3);
    expect(request.diagnostics!.events[1].type).toBe("checks-passed");
    expect(request.diagnostics!.events[2].type).toBe("succeeded");

    document.body.removeChild(el);
  });

  it("diagnostics: only succeeded event when there are no check callbacks", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["Item"], rootNode.root), el);

    const request = new FoQueryRequest("//main/Item", rootNode.root);
    await request.promise;

    expect(request.diagnostics!.events.length).toBe(1);
    expect(request.diagnostics!.events[0].type).toBe("succeeded");

    document.body.removeChild(el);
  });

  it("diagnostics: pending for multiple candidates, ready for the one that passes first", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el1 = document.createElement("button");
    const el2 = document.createElement("button");
    document.body.appendChild(el1);
    document.body.appendChild(el2);

    const leaf1 = new FoQueryLeafNode(["ItemA"], rootNode.root);
    const leaf2 = new FoQueryLeafNode(["ItemB"], rootNode.root);
    main.appendLeaf(leaf1, el1);
    main.appendLeaf(leaf2, el2);

    leaf1.registerCheck(() => false);
    let leaf2Ready = false;
    leaf2.registerCheck(() => leaf2Ready);

    const request = new FoQueryRequest("//main/*", rootNode.root);

    await new Promise((r) => setTimeout(r, 80));
    // Both should have pending events
    const pending = request.diagnostics!.events.filter(
      (e): e is Extract<typeof e, { type: "matched-pending-checks" }> =>
        e.type === "matched-pending-checks",
    );
    expect(pending.length).toBe(2);
    expect(pending.map((e) => e.leafNames[0]).sort()).toEqual(["ItemA", "ItemB"]);

    leaf2Ready = true;
    await new Promise((r) => setTimeout(r, 80));

    expect(request.status).toBe(RequestStatus.Succeeded);
    const readyEvents = request.diagnostics!.events.filter(
      (e): e is Extract<typeof e, { type: "checks-passed" }> => e.type === "checks-passed",
    );
    expect(readyEvents.length).toBe(1);
    expect(readyEvents[0].leafNames).toEqual(["ItemB"]);

    document.body.removeChild(el1);
    document.body.removeChild(el2);
  });

  it("diagnostics: tree mutation during polling records new pending and ready events", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el1 = document.createElement("button");
    document.body.appendChild(el1);
    const leaf1 = new FoQueryLeafNode(["BlockedItem"], rootNode.root);
    main.appendLeaf(leaf1, el1);

    leaf1.registerCheck(() => false);

    const request = new FoQueryRequest("//main/*", rootNode.root);

    await new Promise((r) => setTimeout(r, 80));
    expect(request.diagnostics!.events.length).toBe(1);
    expect(request.diagnostics!.events[0].type).toBe("matched-pending-checks");

    // Add a new leaf without check callbacks — tree mutation triggers _matchPath
    const el2 = document.createElement("button");
    document.body.appendChild(el2);
    main.appendLeaf(new FoQueryLeafNode(["FreeItem"], rootNode.root), el2);

    // _matchPath re-evaluates: el2 has no checks, passes immediately
    await new Promise((r) => setTimeout(r, 80));
    expect(request.status).toBe(RequestStatus.Succeeded);

    // The original pending event is preserved, plus a new one from re-evaluation
    // after the tree mutation (BlockedItem still fails checks on re-evaluate)
    const pending = request.diagnostics!.events.filter(
      (e): e is Extract<typeof e, { type: "matched-pending-checks" }> =>
        e.type === "matched-pending-checks",
    );
    expect(pending.length).toBeGreaterThanOrEqual(1);
    expect(pending[0].leafNames).toEqual(["BlockedItem"]);

    document.body.removeChild(el1);
    document.body.removeChild(el2);
  });

  it("diagnostics: canceled request preserves check events recorded before cancellation", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["Item"], rootNode.root), el);

    main.registerCheck(() => false);

    const request = new FoQueryRequest("//main/Item", rootNode.root);

    await new Promise((r) => setTimeout(r, 80));
    expect(request.diagnostics!.events.length).toBe(1);
    expect(request.diagnostics!.events[0].type).toBe("matched-pending-checks");

    request.cancel();
    await request.promise;

    expect(request.status).toBe(RequestStatus.Canceled);
    // Pending event is preserved, plus the canceled resolution event
    expect(request.diagnostics!.events.length).toBe(2);
    expect(request.diagnostics!.events[0].type).toBe("matched-pending-checks");
    expect(request.diagnostics!.events[1].type).toBe("canceled");

    document.body.removeChild(el);
  });

  it("diagnostics: check event timestamps are monotonically increasing", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    const el = document.createElement("button");
    document.body.appendChild(el);
    const leaf = new FoQueryLeafNode(["Item"], rootNode.root);
    main.appendLeaf(leaf, el);

    let ready = false;
    leaf.registerCheck(() => ready);

    const request = new FoQueryRequest("//main/Item", rootNode.root);

    await new Promise((r) => setTimeout(r, 80));
    ready = true;
    await new Promise((r) => setTimeout(r, 80));

    const events = request.diagnostics!.events;
    expect(events.length).toBe(3);
    for (let i = 1; i < events.length; i++) {
      expect(events[i].timestamp).toBeGreaterThanOrEqual(events[i - 1].timestamp);
    }

    document.body.removeChild(el);
  });
  // --- Corner cases ---

  it("does not recurse forever when a parent focus xpath selects the parent itself", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root, { focus: "." });
    rootNode.appendParent(main);

    const request = rootNode.requestFocus("//main", { timeout: 50 });

    await expect(request.promise).resolves.toBe(RequestStatus.TimedOut);
  });

  it("does not recurse forever on mutually referencing parent focus xpaths", async () => {
    const rootNode = new FoQueryRootNode(window);
    const a = new FoQueryParentNode("a", rootNode.root, { focus: "./b" });
    const b = new FoQueryParentNode("b", rootNode.root, { focus: ".. | ./Item" });
    rootNode.appendParent(a);
    a.appendParent(b);

    const el = document.createElement("button");
    document.body.appendChild(el);
    b.appendLeaf(new FoQueryLeafNode(["Item"], rootNode.root), el);

    const request = rootNode.requestFocus("//a");

    await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
    expect(document.activeElement).toBe(el);
    el.remove();
  });

  it("allows the same parent to be visited through sibling (non-cyclic) focus paths", async () => {
    const rootNode = new FoQueryRootNode(window);
    const shared = new FoQueryParentNode("shared", rootNode.root, { focus: "./Item" });
    const x = new FoQueryParentNode("x", rootNode.root, { focus: "../shared" });
    const y = new FoQueryParentNode("y", rootNode.root, { focus: "../shared" });
    rootNode.appendParent(shared);
    rootNode.appendParent(x);
    rootNode.appendParent(y);

    const el = document.createElement("button");
    document.body.appendChild(el);
    shared.appendLeaf(new FoQueryLeafNode(["Item"], rootNode.root), el);

    const request = rootNode.requestFocus("//x | //y");
    await request.promise;

    expect(request.diagnostics!.candidates).toHaveLength(2);
    expect(request.status).toBe(RequestStatus.Succeeded);
    el.remove();
  });

  it("parent.requestFocus works on a detached parent and resolves once it is attached", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);

    const request = main.requestFocus("./Item");
    expect(request.status).toBe(RequestStatus.Waiting);

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["Item"], rootNode.root), el);
    rootNode.appendParent(main);

    await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
    el.remove();
  });

  it("does not deadlock app coordination when a queued request is canceled before it starts", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    // Hold the active slot by making the active request wait for a delegated focus result.
    let finishDelegated: ((status: Types.RequestStatus) => void) | undefined;
    main.node.createFrameDelegation = createFrameDelegation;
    main.node.iframeDelegateFocus = (xpath) => {
      const request: Types.Request = {
        xpath,
        diagnostics: undefined,
        status: RequestStatus.Waiting,
        promise: new Promise<Types.RequestStatus>((resolve) => {
          finishDelegated = (status) => {
            request.status = status;
            resolve(status);
          };
        }),
        cancel: () => finishDelegated?.(RequestStatus.Canceled),
      };
      return request;
    };
    const remote = rootNode.root.xmlDoc.createElement("Remote") as Types.FoQueryXmlElement;
    const iframe = document.body.appendChild(document.createElement("iframe"));
    onTestFinished(() => iframe.remove());
    remote.foQueryRemoteFrameRef = {
      iframeParentNode: main.node,
      iframeElement: new WeakRef(iframe),
      frameId: "frame",
      targetOrigin: "*",
      childXPath: "//Remote",
      leaf: true,
      lastFocused: undefined,
    };
    main.xmlElement.appendChild(remote);

    const active = rootNode.requestFocus("//main/Remote");
    expect(finishDelegated).toBeDefined();

    const queued = rootNode.requestFocus("//nothing");
    queued.cancel();
    await queued.promise;
    await Promise.resolve();

    finishDelegated!(RequestStatus.Succeeded);
    await active.promise;

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["Item"], rootNode.root), el);

    const next = rootNode.requestFocus("//main/Item", { timeout: 500 });

    await expect(next.promise).resolves.toBe(RequestStatus.Succeeded);
    el.remove();
  });

  it("does not deadlock app coordination when a queued request times out before it starts", async () => {
    const rootNode = new FoQueryRootNode(window);
    const main = new FoQueryParentNode("main", rootNode.root);
    rootNode.appendParent(main);

    let finishDelegated: ((status: Types.RequestStatus) => void) | undefined;
    main.node.createFrameDelegation = createFrameDelegation;
    main.node.iframeDelegateFocus = (xpath) => {
      const request: Types.Request = {
        xpath,
        diagnostics: undefined,
        status: RequestStatus.Waiting,
        promise: new Promise<Types.RequestStatus>((resolve) => {
          finishDelegated = (status) => {
            request.status = status;
            resolve(status);
          };
        }),
        cancel: () => finishDelegated?.(RequestStatus.Canceled),
      };
      return request;
    };
    const remote = rootNode.root.xmlDoc.createElement("Remote") as Types.FoQueryXmlElement;
    const iframe = document.body.appendChild(document.createElement("iframe"));
    onTestFinished(() => iframe.remove());
    remote.foQueryRemoteFrameRef = {
      iframeParentNode: main.node,
      iframeElement: new WeakRef(iframe),
      frameId: "frame",
      targetOrigin: "*",
      childXPath: "//Remote",
      leaf: true,
      lastFocused: undefined,
    };
    main.xmlElement.appendChild(remote);

    const active = rootNode.requestFocus("//main/Remote");
    const queued = rootNode.requestFocus("//nothing", { timeout: 10 });

    await expect(queued.promise).resolves.toBe(RequestStatus.TimedOut);
    // The active request is released by the delegated-focus handoff timeout.
    await expect(active.promise).resolves.toBe(RequestStatus.Canceled);

    const el = document.createElement("button");
    document.body.appendChild(el);
    main.appendLeaf(new FoQueryLeafNode(["Item"], rootNode.root), el);

    const next = rootNode.requestFocus("//main/Item", { timeout: 500 });

    await expect(next.promise).resolves.toBe(RequestStatus.Succeeded);
    el.remove();
  });

  it("does not hang on a malformed xpath", async () => {
    const rootNode = new FoQueryRootNode(window);

    const request = rootNode.requestFocus("//main[", { timeout: 50 });

    await expect(request.promise).resolves.toBe(RequestStatus.TimedOut);
    expect(request.diagnostics!.matchedElements).toEqual([]);
  });

  it("timeout: 0 means no timeout", async () => {
    const rootNode = new FoQueryRootNode(window);

    const request = rootNode.requestFocus("//missing", { timeout: 0 });
    await new Promise((r) => setTimeout(r, 30));

    expect(request.status).toBe(RequestStatus.Waiting);
    request.cancel();
  });

  it("honors data-foquery-ignore across an open shadow boundary", async () => {
    const root = new FoQueryRootNode(window);
    const host = document.createElement("div");
    document.body.append(host);
    const shadow = host.attachShadow({ mode: "open" });
    const ignored = document.createElement("section");
    ignored.setAttribute("data-foquery-ignore", "");
    const button = document.createElement("button");
    ignored.append(button);
    shadow.append(ignored);
    const request = root.requestFocus("//Missing");
    try {
      button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, composed: true }));
      button.focus();
      expect(request.status).toBe(RequestStatus.Waiting);
      host.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      expect(request.diagnostics?.cancelReason).toBe("user-click");
    } finally {
      request.cancel();
      await request.promise;
      host.remove();
    }
  });

  it("ignores interaction inside [data-foquery-ignore] subtrees", async () => {
    const rootNode = new FoQueryRootNode(window);
    const ignored = document.createElement("div");
    ignored.setAttribute("data-foquery-ignore", "");
    const inner = document.createElement("button");
    ignored.appendChild(inner);
    document.body.appendChild(ignored);

    const request = rootNode.requestFocus("//missing");
    inner.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    inner.focus();

    expect(request.status).toBe(RequestStatus.Waiting);
    request.cancel();
    ignored.remove();
  });

  it("does not focus a leaf that appears synchronously after the request was canceled", async () => {
    const rootNode = new FoQueryRootNode(window);
    const parent = new FoQueryParentNode("Late", rootNode.root);
    rootNode.appendParent(parent);
    const button = document.createElement("button");
    document.body.appendChild(button);
    const focusSpy = vi.spyOn(button, "focus");

    try {
      const request = rootNode.requestFocus("/Late/Target");
      request.cancel();
      parent.appendLeaf(new FoQueryLeafNode(["Target"], rootNode.root), button);

      await expect(request.promise).resolves.toBe(RequestStatus.Canceled);
      expect(focusSpy).not.toHaveBeenCalled();
    } finally {
      parent.remove();
      button.remove();
    }
  });

  describe("garbage-collected elements", () => {
    it("skips a leaf whose element was collected and focuses a live match", async () => {
      const rootNode = new FoQueryRootNode(window);
      const main = new FoQueryParentNode("main", rootNode.root);
      rootNode.appendParent(main);
      const dead = new FoQueryLeafNode(["Item"], rootNode.root);
      const live = new FoQueryLeafNode(["Item"], rootNode.root);
      const deadButton = document.createElement("button");
      const liveButton = document.createElement("button");
      document.body.append(deadButton, liveButton);
      main.appendLeaf(dead, deadButton);
      main.appendLeaf(live, liveButton);
      live.onFocusIn();
      dead.onFocusIn();
      vi.spyOn(dead.leaf, "element", "get").mockReturnValue(undefined);

      try {
        const request = new FoQueryRequest("//main/Item", rootNode.root, { timeout: 500 });
        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        expect(document.activeElement).toBe(liveButton);
      } finally {
        main.remove();
        deadButton.remove();
        liveButton.remove();
      }
    });

    it("keeps waiting for a live match instead of stalling on a collected element", async () => {
      const rootNode = new FoQueryRootNode(window);
      const main = new FoQueryParentNode("main", rootNode.root);
      rootNode.appendParent(main);
      const dead = new FoQueryLeafNode(["Item"], rootNode.root);
      main.appendLeaf(dead, document.createElement("button"));
      vi.spyOn(dead.leaf, "element", "get").mockReturnValue(undefined);
      const liveButton = document.createElement("button");
      document.body.append(liveButton);

      try {
        const request = new FoQueryRequest("//main/Item", rootNode.root, { timeout: 1000 });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(request.status).toBe(RequestStatus.Waiting);

        main.appendLeaf(new FoQueryLeafNode(["Item"], rootNode.root), liveButton);
        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        expect(document.activeElement).toBe(liveButton);
      } finally {
        main.remove();
        liveButton.remove();
      }
    });
  });

  describe("focus verification", () => {
    it("rematches instead of focusing a leaf removed by its own check", async () => {
      const root = new FoQueryRootNode(window);
      const stale = document.createElement("button");
      const replacement = document.createElement("button");
      document.body.append(stale, replacement);
      const original = new FoQueryLeafNode(["Item"], root.root);
      original.registerCheck(() => {
        original.remove();
        return true;
      });
      root.appendLeaf(original, stale);
      const focus = vi.spyOn(stale, "focus");
      try {
        const request = root.requestFocus("//Item", { timeout: 1000 });
        root.appendLeaf(new FoQueryLeafNode(["Item"], root.root), replacement);
        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        expect(focus).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(replacement);
      } finally {
        stale.remove();
        replacement.remove();
      }
    });

    it("does not re-enter a focus callback that updates the tree", async () => {
      const root = new FoQueryRootNode(window);
      const focus = vi.fn(() => {
        if (focus.mock.calls.length === 1)
          root.appendParent(new FoQueryParentNode("Extra", root.root));
        return true;
      });
      root.appendLeaf(new FoQueryLeafNode(["Item"], root.root, focus), mountButton());
      const request = root.requestFocus("//Item");
      await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
      expect(focus).toHaveBeenCalledTimes(1);
    });

    it("keeps waiting while the winner can't take focus and succeeds once it can", async () => {
      const rootNode = new FoQueryRootNode(window);
      const button = document.createElement("button");
      button.disabled = true;
      document.body.appendChild(button);
      rootNode.appendLeaf(new FoQueryLeafNode(["Item"], rootNode.root), button);

      try {
        const request = rootNode.requestFocus("//Item");
        await new Promise((resolve) => setTimeout(resolve, 80));
        expect(request.status).toBe(RequestStatus.Waiting);
        expect(request.diagnostics!.events.map((e) => e.type)).toContain("matched-pending-checks");

        button.disabled = false;
        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        expect(document.activeElement).toBe(button);
        expect(request.diagnostics!.events.map((e) => e.type)).toEqual(
          expect.arrayContaining(["checks-passed", "succeeded"]),
        );
      } finally {
        button.remove();
      }
    });

    it("falls back to a focusable candidate when the most recent one can't take focus", async () => {
      const rootNode = new FoQueryRootNode(window);
      const recent = document.createElement("div"); // not focusable
      const older = document.createElement("button");
      document.body.append(recent, older);
      const recentLeaf = new FoQueryLeafNode(["Item"], rootNode.root);
      const olderLeaf = new FoQueryLeafNode(["Item"], rootNode.root);
      rootNode.appendLeaf(recentLeaf, recent);
      rootNode.appendLeaf(olderLeaf, older);
      recentLeaf.leaf.lastFocused = 2;
      olderLeaf.leaf.lastFocused = 1;

      try {
        const request = rootNode.requestFocus("//Item");
        expect(request.diagnostics!.winner!.foQueryLeafNode).toBe(recentLeaf.leaf);
        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        expect(document.activeElement).toBe(older);
        expect(request.diagnostics!.winner!.foQueryLeafNode).toBe(olderLeaf.leaf);
      } finally {
        recent.remove();
        older.remove();
      }
    });

    it("prefers the arbiter's choice when several candidates become ready together", async () => {
      const rootNode = new FoQueryRootNode(window, "Root", {
        arbiter: (candidates) => candidates[candidates.length - 1],
      });
      const recent = document.createElement("button");
      const chosen = document.createElement("button");
      document.body.append(recent, chosen);
      const recentLeaf = new FoQueryLeafNode(["Item"], rootNode.root);
      const chosenLeaf = new FoQueryLeafNode(["Item"], rootNode.root);
      rootNode.appendLeaf(recentLeaf, recent);
      rootNode.appendLeaf(chosenLeaf, chosen);
      recentLeaf.leaf.lastFocused = 2;
      chosenLeaf.leaf.lastFocused = 1;
      let ready = false;
      rootNode.registerCheck(() => ready);

      try {
        const request = rootNode.requestFocus("//Item");
        expect(request.diagnostics!.winner!.foQueryLeafNode).toBe(chosenLeaf.leaf);
        ready = true;
        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        expect(document.activeElement).toBe(chosen);
      } finally {
        recent.remove();
        chosen.remove();
      }
    });

    it("keeps a pending request alive when a registered leaf connects later", async () => {
      const root = new FoQueryRootNode(window);
      const button = document.createElement("button");
      root.appendLeaf(new FoQueryLeafNode(["Item"], root.root), button);
      const request = root.requestFocus("//Item", { timeout: 500 });
      try {
        expect(root.query("//Item")).toEqual([]);
        document.body.append(button);
        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        expect(document.activeElement).toBe(button);
      } finally {
        button.remove();
      }
    });

    it("times out instead of reporting success for an element that never takes focus", async () => {
      const rootNode = new FoQueryRootNode(window);
      const detached = document.createElement("button");
      rootNode.appendLeaf(new FoQueryLeafNode(["Item"], rootNode.root), detached);

      const request = rootNode.requestFocus("//Item", { timeout: 120 });
      await expect(request.promise).resolves.toBe(RequestStatus.TimedOut);
    });

    it("tracks verified focus when the browser emits no focusin, without synthesizing DOM events", async () => {
      const root = new FoQueryRootNode(window);
      const button = document.createElement("button");
      document.body.append(button);
      const leaf = new FoQueryLeafNode(["Item"], root.root);
      root.appendLeaf(leaf, button);
      const dispatch = vi.spyOn(button, "dispatchEvent");
      const stop = (event: Event) => event.stopPropagation();
      document.addEventListener("focusin", stop, true);
      try {
        const request = root.requestFocus("//Item", { timeout: 500 });
        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        expect(document.activeElement).toBe(button);
        expect(root.query("//Item[@lastFocused]")).toHaveLength(1);
        expect(dispatch).not.toHaveBeenCalled();
      } finally {
        document.removeEventListener("focusin", stop, true);
        button.remove();
      }
    });

    it("accepts focus that lands inside the leaf element", async () => {
      const rootNode = new FoQueryRootNode(window);
      const container = document.createElement("div");
      const inner = document.createElement("input");
      container.appendChild(inner);
      document.body.appendChild(container);
      // Focusing the container (not focusable itself) is redirected by the app to the input.
      container.focus = () => inner.focus();
      rootNode.appendLeaf(new FoQueryLeafNode(["Item"], rootNode.root), container);

      try {
        const request = rootNode.requestFocus("//Item");
        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        expect(document.activeElement).toBe(inner);
      } finally {
        container.remove();
      }
    });

    it("does not swallow the user's next click after a failed focus attempt", async () => {
      const rootNode = new FoQueryRootNode(window);
      const div = document.createElement("div"); // not focusable, so no focusin consumes the mark
      document.body.appendChild(div);
      rootNode.appendLeaf(new FoQueryLeafNode(["Item"], rootNode.root), div);

      try {
        const request = rootNode.requestFocus("//Item");
        expect(request.status).toBe(RequestStatus.Waiting);

        document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));

        await expect(request.promise).resolves.toBe(RequestStatus.Canceled);
        expect(request.diagnostics!.cancelReason).toBe("user-click");
      } finally {
        div.remove();
      }
    });
  });

  describe("throwing user callbacks", () => {
    it.each(["check", "focus"])(
      "does not focus after a %s callback cancels its request",
      async (stage) => {
        const root = new FoQueryRootNode(window);
        const button = mountButton();
        const focus = vi.spyOn(button, "focus");
        const request = root.requestFocus("//Item", { timeout: 1000 });
        const cancel = () => {
          request.cancel();
          return stage === "check";
        };
        const leaf = new FoQueryLeafNode(
          ["Item"],
          root.root,
          stage === "focus" ? cancel : undefined,
        );
        if (stage === "check") leaf.registerCheck(cancel);
        root.appendLeaf(leaf, button);

        await expect(request.promise).resolves.toBe(RequestStatus.Canceled);
        expect(focus).not.toHaveBeenCalled();
      },
    );

    it("retries a custom element whose focus method throws during mount", async () => {
      const root = new FoQueryRootNode(window);
      const button = document.createElement("button");
      document.body.appendChild(button);
      vi.spyOn(button, "focus").mockImplementationOnce(() => {
        throw new Error("not mounted yet");
      });
      const report = vi.spyOn(window, "reportError").mockImplementation(() => {});
      try {
        root.appendLeaf(new FoQueryLeafNode(["Item"], root.root), button);
        const request = root.requestFocus("//Item", { timeout: 1000 });
        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        expect(document.activeElement).toBe(button);
        expect(report).toHaveBeenCalledTimes(1);
      } finally {
        report.mockRestore();
        button.remove();
      }
    });

    function setUp(rootOptions?: {
      arbiter?: (c: Types.FoQueryXmlElement[]) => Types.FoQueryXmlElement;
    }) {
      const rootNode = new FoQueryRootNode(window, "Root", rootOptions);
      const first = document.createElement("button");
      const second = document.createElement("button");
      document.body.append(first, second);
      const firstLeaf = new FoQueryLeafNode(["Item"], rootNode.root);
      const secondLeaf = new FoQueryLeafNode(["Item"], rootNode.root);
      rootNode.appendLeaf(firstLeaf, first);
      rootNode.appendLeaf(secondLeaf, second);
      firstLeaf.leaf.lastFocused = 2;
      secondLeaf.leaf.lastFocused = 1;
      const reportErrorSpy = vi.spyOn(window, "reportError").mockImplementation(() => {});
      return {
        rootNode,
        first,
        second,
        firstLeaf,
        reportErrorSpy,
        cleanUp: () => {
          reportErrorSpy.mockRestore();
          first.remove();
          second.remove();
        },
      };
    }

    it("treats a throwing check as failing and reports it once", async () => {
      const { rootNode, firstLeaf, second, reportErrorSpy, cleanUp } = setUp();
      const error = new Error("check failed");
      firstLeaf.registerCheck(() => {
        throw error;
      });

      try {
        const request = rootNode.requestFocus("//Item");
        expect(request.status).toBe(RequestStatus.Waiting);
        // Polling would retry the throwing check every tick.
        await new Promise((resolve) => setTimeout(resolve, 120));

        // The other candidate passes its checks, so polling focuses it.
        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        expect(document.activeElement).toBe(second);
        expect(reportErrorSpy).toHaveBeenCalledTimes(1);
        expect(reportErrorSpy).toHaveBeenCalledWith(error);
      } finally {
        cleanUp();
      }
    });

    it("keeps polling a candidate whose check throws until it stops throwing", async () => {
      const { rootNode, firstLeaf, first, second, reportErrorSpy, cleanUp } = setUp();
      second.remove();
      let ready = false;
      firstLeaf.registerCheck(() => {
        if (!ready) throw new Error("not ready");
        return true;
      });

      try {
        const request = rootNode.requestFocus("//Item", { timeout: 1000 });
        await new Promise((resolve) => setTimeout(resolve, 120));
        expect(request.status).toBe(RequestStatus.Waiting);
        ready = true;

        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        expect(document.activeElement).toBe(first);
        expect(reportErrorSpy).toHaveBeenCalledTimes(1);
      } finally {
        cleanUp();
      }
    });

    it("falls back to the most recent candidate when the arbiter throws", async () => {
      const error = new Error("arbiter failed");
      const { rootNode, first, reportErrorSpy, cleanUp } = setUp({
        arbiter: () => {
          throw error;
        },
      });

      try {
        const request = rootNode.requestFocus("//Item");
        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        expect(document.activeElement).toBe(first);
        expect(reportErrorSpy).toHaveBeenCalledWith(error);
      } finally {
        cleanUp();
      }
    });

    it("falls back to a parent's most recent candidate when its arbiter throws", async () => {
      const rootNode = new FoQueryRootNode(window);
      const main = new FoQueryParentNode("main", rootNode.root, {
        focus: "./*",
        arbiter: () => {
          throw new Error("arbiter failed");
        },
      });
      rootNode.appendParent(main);
      const first = document.createElement("button");
      const second = document.createElement("button");
      document.body.append(first, second);
      main.appendLeaf(new FoQueryLeafNode(["A"], rootNode.root), first);
      main.appendLeaf(new FoQueryLeafNode(["B"], rootNode.root), second);
      const reportErrorSpy = vi.spyOn(window, "reportError").mockImplementation(() => {});

      try {
        const request = rootNode.requestFocus("//main");
        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        expect(document.activeElement).toBe(first);
        expect(reportErrorSpy).toHaveBeenCalledTimes(1);
      } finally {
        reportErrorSpy.mockRestore();
        first.remove();
        second.remove();
      }
    });

    it("falls back to element.focus() when a leaf's focus callback throws", async () => {
      const rootNode = new FoQueryRootNode(window);
      const el = document.createElement("button");
      document.body.appendChild(el);
      const error = new Error("focus failed");
      rootNode.appendLeaf(
        new FoQueryLeafNode(["Item"], rootNode.root, () => {
          throw error;
        }),
        el,
      );
      const reportErrorSpy = vi.spyOn(window, "reportError").mockImplementation(() => {});

      try {
        const request = rootNode.requestFocus("//Item");
        await expect(request.promise).resolves.toBe(RequestStatus.Succeeded);
        expect(document.activeElement).toBe(el);
        expect(reportErrorSpy).toHaveBeenCalledWith(error);
      } finally {
        reportErrorSpy.mockRestore();
        el.remove();
      }
    });

    it("does not throw from requestFocus() or leave the request registered", async () => {
      const rootNode = new FoQueryRootNode(window, "Root", {
        arbiter: () => {
          throw new Error("arbiter failed");
        },
      });
      const el = document.createElement("button");
      document.body.appendChild(el);
      const leaf = new FoQueryLeafNode(["Item"], rootNode.root);
      const other = new FoQueryLeafNode(["Item"], rootNode.root);
      rootNode.appendLeaf(leaf, el);
      rootNode.appendLeaf(other, mountButton());
      leaf.leaf.lastFocused = 2;
      const reportErrorSpy = vi.spyOn(window, "reportError").mockImplementation(() => {});

      try {
        let request: FoQueryRequest | undefined;
        expect(() => {
          request = rootNode.requestFocus("//Item");
        }).not.toThrow();
        await expect(request!.promise).resolves.toBe(RequestStatus.Succeeded);

        // The coordinator isn't stuck on a half-started request.
        const next = rootNode.requestFocus("//Item");
        await expect(next.promise).resolves.toBe(RequestStatus.Succeeded);
      } finally {
        reportErrorSpy.mockRestore();
        el.remove();
      }
    });
  });
});
