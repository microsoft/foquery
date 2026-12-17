/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */

export const DEVTOOLS_BRIDGE_VERSION = 2;

export type ParentId = number | string;

export function serializeTreeExpression(globalName: string): string {
  return `(function() {
    var inst = window[${JSON.stringify(globalName)}];
    if (!inst) return null;
    var root = inst.root;
    // Unversioned history builds already implement the v2 node contract.
    var version = inst.__FOQUERY_DEVTOOLS_VERSION__ ?? (typeof inst.history === "function" ? 2 : 1);
    if (version !== ${DEVTOOLS_BRIDGE_VERSION}) return { incompatible: true };
    ${nodeIdSnippet()}
    ${leafElementSnippet()}
    ${serializeElSnippet()}

    function serializeParent(node) {
      var focusType = null;
      if (typeof node.focus === "function") focusType = "function";
      else if (typeof node.focus === "string") focusType = node.focus;

      var result = {
        type: "parent",
        name: node.name,
        parentId: nodeId(node),
        lastFocused: node.lastFocused,
        hasFocus: node.focus !== undefined,
        focusType: focusType,
        hasArbiter: !!node.arbiter
      };
      var children = [];

      node.children.forEach(function(child) {
        children.push(serializeParent(child));
      });

      node.leafs.forEach(function(leaf) {
        if (!leafElement(leaf)) return;
        children.push({
          type: "leaf",
          name: leaf.names.join(", "),
          lastFocused: leaf.lastFocused,
          leafId: nodeId(leaf)
        });
      });

      Array.prototype.forEach.call(node.xmlElement.children, function(childEl) {
        if (childEl.foQueryRemoteFrameRef) {
          var remote = serializeRemoteElement(childEl);
          if (remote) children.push(remote);
        }
      });

      result.children = children;
      return result;
    }

    function serializeRemoteElement(el) {
      var ref = el.foQueryRemoteFrameRef;
      if (ref.unavailable || !ref.iframeElement.deref()?.isConnected) return null;
      var result = serializeEl(el);
      if (result.type === "parent") {
        result.children = Array.prototype.map.call(el.children, serializeRemoteElement).filter(Boolean);
      }
      return result;
    }

    return serializeParent(root);
  })()`;
}

/**
 * Defines `nodeId(obj)`, which returns an id that stays the same for a parent or leaf node
 * object across evaluations (unlike tree positions, which shift when siblings mount).
 */
export function nodeIdSnippet(): string {
  return `
    var __nodeIds = window.__FOQUERY_DEVTOOLS_NODE_IDS__;
    if (!__nodeIds) {
      __nodeIds = { map: new WeakMap(), next: 1 };
      Object.defineProperty(window, "__FOQUERY_DEVTOOLS_NODE_IDS__", { value: __nodeIds, configurable: true });
    }
    function nodeId(obj) {
      var id = __nodeIds.map.get(obj);
      if (id === undefined) {
        id = __nodeIds.next++;
        __nodeIds.map.set(obj, id);
      }
      return id;
    }
    function remoteParentId(ref) {
      return JSON.stringify([nodeId(ref.iframeParentNode), ref.frameId, ref.nodeId ?? ref.childXPath]);
    }
  `;
}

export function serializeElSnippet(): string {
  return `
    function serializeEl(el) {
      if (el.ownerDocument && el.ownerDocument !== root.xmlDoc) {
        return { type: "dom", name: "<" + el.localName + (el.id ? ' id="' + el.id + '"' : "") + ">" };
      }
      if (el.foQueryRemoteFrameRef) {
        var ref = el.foQueryRemoteFrameRef;
        return {
          type: ref.leaf ? "leaf" : "parent", name: el.tagName, lastFocused: ref.lastFocused,
          parentId: !ref.leaf && el.__FOQUERY_IFRAME_DEVTOOLS_METADATA__?.getContext ? remoteParentId(ref) : undefined,
          remoteParentId: nodeId(ref.iframeParentNode), remoteFrameId: ref.frameId, remoteXPath: ref.childXPath
        };
      } else if (el.foQueryLeafNode) {
        return { type: "leaf", name: el.foQueryLeafNode.names.join(", "), lastFocused: el.foQueryLeafNode.lastFocused, leafId: nodeId(el.foQueryLeafNode) };
      } else if (el === root.xmlElement || el.foQueryParentNode) {
        var parent = el === root.xmlElement ? root : el.foQueryParentNode;
        return { type: "parent", name: parent.name, lastFocused: parent.lastFocused, parentId: nodeId(parent) };
      }
      return { type: "unknown", name: el.tagName };
    }
  `;
}

/** Requires nodeIdSnippet(); defines `contextNode`. */
export function findParentByIdSnippet(globalName: string, parentId: ParentId): string {
  if (typeof parentId === "string") {
    return `
      var contextNode = null;
      var stack = [window[${JSON.stringify(globalName)}].root.xmlElement];
      while (stack.length) {
        var el = stack.pop();
        var ref = el.foQueryRemoteFrameRef;
        if (ref && !ref.leaf && !ref.unavailable && ref.iframeElement.deref()?.isConnected &&
            remoteParentId(ref) === ${JSON.stringify(parentId)}) {
          contextNode = el.__FOQUERY_IFRAME_DEVTOOLS_METADATA__?.getContext?.(el);
          break;
        }
        Array.prototype.forEach.call(el.children, function(child) { stack.push(child); });
      }
    `;
  }
  return `
    var contextNode = null;
    function findParentById(node) {
      if (nodeId(node) === ${Number(parentId)}) { contextNode = node; return; }
      node.children.forEach(function(child) { if (!contextNode) findParentById(child); });
    }
    findParentById(window[${JSON.stringify(globalName)}].root);
  `;
}

function leafElementSnippet(): string {
  return `
    function leafElement(leaf) {
      var el = leaf.element;
      return el && el.isConnected ? el : null;
    }
  `;
}

/** Requires nodeIdSnippet(); defines `el`. */
export function findLeafByIdSnippet(globalName: string, leafId: number): string {
  return `
    ${leafElementSnippet()}
    var el = null;
    function findLeafById(node) {
      node.leafs.forEach(function(leaf) { if (nodeId(leaf) === ${Number(leafId)}) el = leafElement(leaf); });
      node.children.forEach(function(child) { if (!el) findLeafById(child); });
    }
    findLeafById(window[${JSON.stringify(globalName)}].root);
  `;
}

export function inspectElementExpression(globalName: string, leafId: number): string {
  return `(function() {
    var inst = window[${JSON.stringify(globalName)}];
    if (!inst) return;
    ${nodeIdSnippet()}
    ${findLeafByIdSnippet(globalName, leafId)}
    if (el) inspect(el);
  })()`;
}

export function queryXPathExpression(
  globalName: string,
  xpath: string,
  parentId: ParentId | null,
): string {
  const contextSetup =
    parentId !== null
      ? findParentByIdSnippet(globalName, parentId) +
        "if (!contextNode) return { error: false, results: [] };"
      : "var contextNode = null;";

  return `(function() {
    var inst = window[${JSON.stringify(globalName)}];
    if (!inst || !inst.root) return { error: false, results: [] };
    var root = inst.root;
    ${nodeIdSnippet()}
    ${serializeElSnippet()}
    try {
      ${contextSetup}

      var results = (contextNode || inst).query(${JSON.stringify(xpath)});
      // query() returns [] both for invalid syntax and for valid selectors with no matches.
      if (!results.length) {
        root.xmlDoc.evaluate(${JSON.stringify(nativeSelector(xpath))}, (contextNode || root).xmlElement, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      }
      return { error: false, results: results.map(serializeEl) };
    } catch (e) {
      return { error: true, results: [] };
    }
  })()`;
}

// Validate just the selector of an empty history query, not the FoQuery-only wrapper.
function nativeSelector(xpath: string): string {
  const history =
    /^\s*history\s*\(([\s\S]*?)(?:\s*,\s*(?:true|false)(?:\(\))?(?:\s*,\s*(?:true|false)(?:\(\))?(?:\s*,\s*\d+)?)?)?\s*\)\s*(?:\[\s*\d+\s*\])?\s*$/;
  return history.exec(xpath)?.[1] ?? xpath;
}

export function focusExpression(
  globalName: string,
  xpath: string,
  parentId: ParentId | null,
): string {
  const contextSetup =
    parentId !== null
      ? findParentByIdSnippet(globalName, parentId) + "if (!contextNode) return null;"
      : "var contextNode = null;";

  return `(function() {
    var inst = window[${JSON.stringify(globalName)}];
    if (!inst || !inst.requestFocus) return null;
    var root = inst.root;

    ${nodeIdSnippet()}
    ${serializeElSnippet()}
    ${serializeDiagSnippet()}
    ${contextSetup}

    var target = contextNode && contextNode !== root ? contextNode : inst;
    var req = target.requestFocus(${JSON.stringify(xpath)});
    return serializeDiag(req) || { matched: [], candidates: [], winner: null, status: "waiting", xpath: ${JSON.stringify(xpath)} };
  })()`;
}

function serializeDiagSnippet(): string {
  return `
    function serializeDiag(req) {
      var diag = req.diagnostics;
      if (!diag) return null;
      return {
        matched: diag.matchedElements.map(serializeEl),
        candidates: diag.candidates.map(serializeEl),
        winner: diag.winner ? serializeEl(diag.winner) : null,
        status: req.status === 2 ? "succeeded" : req.status === 3 ? "canceled" : req.status === 4 ? "timed out" : req.status === 5 ? "no candidates" : "waiting",
        xpath: diag.xpath,
        startedAt: diag.startedAt,
        resolvedAt: diag.resolvedAt,
        cancelReason: diag.cancelReason,
        events: diag.events.map(function(e) {
          var r = { type: e.type, timestamp: e.timestamp };
          if (e.xpath !== undefined) r.xpath = e.xpath;
          if (e.leafNames !== undefined) r.leafNames = e.leafNames;
          if (e.reason !== undefined) r.reason = e.reason;
          return r;
        })
      };
    }
  `;
}

export function activeRequestExpression(globalName: string): string {
  return `(function() {
    var req = window.__FOQUERY_ACTIVE_REQUEST__;
    if (!req) return null;

    var inst = window[${JSON.stringify(globalName)}];
    if (!inst || (req._root && req._root !== inst.root)) return null;
    var root = inst.root;

    ${nodeIdSnippet()}
    ${serializeElSnippet()}
    ${serializeDiagSnippet()}
    return serializeDiag(req);
  })()`;
}
