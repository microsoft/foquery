/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import { test, expect, type Page } from "@playwright/test";
import {
  activeRequestExpression,
  focusExpression,
  inspectElementExpression,
  queryXPathExpression,
  serializeTreeExpression,
} from "./expressions";

const MALICIOUS_GLOBAL_NAME = 'x"]; globalThis.__foqueryInjected = true; //';

async function setupTree(page: Page, globalName: string) {
  return page.evaluateHandle((name) => {
    const leaf = (names: string[]) => ({ names, element: { isConnected: true } });
    const parent = (name: string, children: unknown[] = [], leafs: unknown[] = []) => ({
      name,
      children,
      leafs,
      xmlElement: { children: [] },
    });
    const item = leaf(["Item"]);
    const requestFocus = () => ({ status: 1 });
    const target = {
      ...parent("Target", [], [item]),
      query: () => [{ foQueryLeafNode: item }],
      requestFocus,
    };
    const root = parent("Root", [target]);
    let inspected: unknown;
    Object.assign(window, {
      [name]: {
        root,
        history: () => [],
        query: () => [{ foQueryParentNode: target }],
        requestFocus,
      },
      __FOQUERY_ACTIVE_REQUEST__: {
        _root: root,
        status: 1,
        diagnostics: { matchedElements: [], candidates: [], events: [] },
      },
      inspect: (el: unknown) => {
        inspected = el;
      },
    });
    return {
      insertSibling: () => root.children.unshift(parent("Inserted", [], [leaf(["Other"])])),
      inspectedItem: () => inspected === item.element,
    };
  }, globalName);
}

async function findTarget(page: Page, globalName: string) {
  const tree = await page.evaluate<{
    children: { name: string; parentId: number; children: { leafId: number }[] }[];
  }>(serializeTreeExpression(globalName));
  return tree.children.find((child) => child.name === "Target")!;
}

test.describe("devtools expressions", () => {
  test("treat the user-provided global name as data, not code", async ({ page }) => {
    const name = MALICIOUS_GLOBAL_NAME;
    const fixture = await setupTree(page, name);
    const target = await findTarget(page, name);
    const leafId = target.children[0].leafId;
    for (const [parentId, xpath, result] of [
      [null, "//Target", { parentId: target.parentId }],
      [target.parentId, "./Item", { leafId }],
    ] as const) {
      expect(await page.evaluate(queryXPathExpression(name, xpath, parentId))).toMatchObject({
        error: false,
        results: [result],
      });
      expect(await page.evaluate(focusExpression(name, xpath, parentId))).toMatchObject({
        status: "waiting",
      });
    }
    expect(await page.evaluate(activeRequestExpression(name))).toMatchObject({ status: "waiting" });
    await page.evaluate(inspectElementExpression(name, leafId));
    expect(await fixture.evaluate((tree) => tree.inspectedItem())).toBe(true);
    expect(await page.evaluate(() => "__foqueryInjected" in globalThis)).toBe(false);
  });

  test("keeps tree node ids stable when earlier siblings are added", async ({ page }) => {
    const fixture = await setupTree(page, "foquery");
    const before = await findTarget(page, "foquery");
    await fixture.evaluate((tree) => tree.insertSibling());
    const after = await findTarget(page, "foquery");

    expect(after.parentId).toBe(before.parentId);
    expect(after.children[0].leafId).toBe(before.children[0].leafId);

    const query = queryXPathExpression("foquery", "./Item", after.parentId);
    expect(await page.evaluate(query)).toMatchObject({
      error: false,
      results: [{ leafId: before.children[0].leafId }],
    });
  });

  test("query and diagnostics distinguish history elements from logical nodes", () => {
    const root = { xmlDoc: {} };
    const button = { ownerDocument: {}, localName: "button", id: "send" };
    const xpath = "history(//Row)[1]";
    const win = {
      foquery: { root, query: (expression: string) => (expression === xpath ? [button] : []) },
      __FOQUERY_ACTIVE_REQUEST__: {
        _root: root,
        status: 2,
        diagnostics: {
          matchedElements: [button],
          candidates: [button],
          winner: button,
          events: [],
        },
      },
    };
    const read = (expression: string) => new Function("window", `return ${expression}`)(win);
    const result = { type: "dom", name: '<button id="send">' };
    expect(read(queryXPathExpression("foquery", xpath, null))).toEqual({
      error: false,
      results: [result],
    });
    expect(read(activeRequestExpression("foquery")).winner).toEqual(result);
  });

  test("snapshot availability hides disconnected remote targets and restores them on reconnect", () => {
    const iframe = { isConnected: true };
    const root = {
      name: "Root",
      children: [],
      leafs: [],
      xmlElement: { children: [] as unknown[] },
    };
    const ref = {
      frameId: "card",
      childXPath: "/*/Target",
      leaf: true,
      iframeParentNode: root,
      iframeElement: new WeakRef(iframe),
      unavailable: true,
    };
    root.xmlElement.children.push({ tagName: "Target", foQueryRemoteFrameRef: ref });
    const win = { foquery: { root, history: () => [] } };
    const tree = () => new Function("window", `return ${serializeTreeExpression("foquery")}`)(win);
    expect(tree().children).toHaveLength(0);
    ref.unavailable = false;
    expect(tree().children).toHaveLength(1);
    iframe.isConnected = false;
    expect(tree().children).toHaveLength(0);
  });

  test("focusing and polling diagnostics never replay application focus events", () => {
    const dispatched: string[] = [];
    const leafElement = (name: string) => ({
      foQueryLeafNode: {
        names: [name],
        element: { dispatchEvent: () => dispatched.push(name) },
      },
    });
    const run = (status: number) => {
      const winner = leafElement(`status-${status}`);
      const root = {};
      const request = {
        _root: root,
        status,
        diagnostics: { matchedElements: [winner], candidates: [winner], winner, events: [] },
      };
      const win = {
        foquery: { root, requestFocus: () => request },
        __FOQUERY_ACTIVE_REQUEST__: request,
      };
      for (const expression of [
        focusExpression("foquery", "//Item", null),
        activeRequestExpression("foquery"),
      ]) {
        const result = new Function("window", "FocusEvent", `return ${expression}`)(win, class {});
        expect(result.winner.name).toBe(`status-${status}`);
      }
    };

    [1, 3, 4, 5, 2].forEach(run);

    expect(dispatched).toEqual([]);
  });

  test("only reports a request belonging to the selected root", () => {
    const root = {};
    const win = {
      first: { root },
      second: { root: {} },
      __FOQUERY_ACTIVE_REQUEST__: {
        _root: root,
        status: 1,
        diagnostics: { matchedElements: [], candidates: [], events: [], xpath: "//Item" },
      },
    };
    const read = (name: string) =>
      new Function("window", `return ${activeRequestExpression(name)}`)(win);
    expect(read("first")).toMatchObject({ xpath: "//Item" });
    expect(read("second")).toBeNull();
  });

  test("focuses relative to the root when the root itself is the selected context", () => {
    const root = { name: "Root", children: [], leafs: [], xmlElement: { children: [] } };
    const requested: string[] = [];
    const win: Record<string, unknown> = {
      foquery: {
        root,
        history: () => [],
        requestFocus: (xpath: string) => {
          requested.push(xpath);
          return { status: 1, diagnostics: undefined };
        },
      },
    };
    const tree = new Function("window", `return ${serializeTreeExpression("foquery")}`)(win) as {
      parentId: number;
    };

    const result = new Function(
      "window",
      `return ${focusExpression("foquery", "Item", tree.parentId)}`,
    )(win) as { status: string } | null;

    expect(requested).toEqual(["Item"]);
    expect(result).toMatchObject({ status: "waiting" });
  });
});
