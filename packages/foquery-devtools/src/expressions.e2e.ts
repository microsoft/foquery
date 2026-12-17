/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import { test, expect } from "@playwright/test";
import {
  activeRequestExpression,
  findLeafByIdSnippet,
  findParentByIdSnippet,
  focusExpression,
  nodeIdSnippet,
  queryXPathExpression,
  serializeTreeExpression,
} from "./expressions";

const MALICIOUS_GLOBAL_NAME = 'x"]; globalThis.__foqueryInjected = true; //';

test.describe("devtools expressions", () => {
  test("treat the user-provided global name as data, not code", () => {
    const expressions = [
      serializeTreeExpression(MALICIOUS_GLOBAL_NAME),
      queryXPathExpression(MALICIOUS_GLOBAL_NAME, "//a", null),
      queryXPathExpression(MALICIOUS_GLOBAL_NAME, "//a", 0),
      focusExpression(MALICIOUS_GLOBAL_NAME, "//a", null),
      focusExpression(MALICIOUS_GLOBAL_NAME, "//a", 0),
      activeRequestExpression(MALICIOUS_GLOBAL_NAME),
      `(function() { ${nodeIdSnippet()}${findParentByIdSnippet(MALICIOUS_GLOBAL_NAME, 1)} })()`,
      `(function() { ${nodeIdSnippet()}${findLeafByIdSnippet(MALICIOUS_GLOBAL_NAME, 1)} })()`,
    ];
    const globals = globalThis as Record<string, unknown>;

    try {
      for (const expression of expressions) {
        try {
          new Function("window", `return ${expression}`)({});
        } catch {
          // Missing FoQuery instance is fine; only injected code execution matters.
        }
      }

      expect(globals.__foqueryInjected).toBeUndefined();
    } finally {
      delete globals.__foqueryInjected;
    }
  });

  test("keeps tree node ids stable when earlier siblings are added", () => {
    const leaf = (names: string[]) => ({ names, element: { isConnected: true } });
    const parent = (name: string, children: unknown[] = [], leafs: unknown[] = []) => ({
      name,
      children,
      leafs,
      xmlElement: { children: [] },
    });
    const target = parent("Target", [], [leaf(["Item"])]);
    const root = parent("Root", [target]);
    const win: Record<string, unknown> = { foquery: { root, history: () => [] } };
    const serialize = () =>
      new Function("window", `return ${serializeTreeExpression("foquery")}`)(win) as {
        children: { name: string; parentId: number; children: { leafId: number }[] }[];
      };
    const findTarget = (tree: ReturnType<typeof serialize>) =>
      tree.children.find((child) => child.name === "Target")!;

    const before = findTarget(serialize());
    root.children.unshift(parent("Inserted", [], [leaf(["Other"])]));
    const after = findTarget(serialize());

    expect(after.parentId).toBe(before.parentId);
    expect(after.children[0].leafId).toBe(before.children[0].leafId);

    const query = new Function(
      "window",
      `return (function() { ${nodeIdSnippet()}${findParentByIdSnippet("foquery", after.parentId)} return contextNode; })()`,
    )(win);
    expect(query).toBe(target);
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
