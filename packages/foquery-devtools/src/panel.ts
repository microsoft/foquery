/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import {
  DEVTOOLS_BRIDGE_VERSION,
  type ParentId,
  serializeTreeExpression,
  queryXPathExpression,
  focusExpression,
  activeRequestExpression,
  findLeafByIdSnippet,
  findParentByIdSnippet,
  nodeIdSnippet,
} from "./expressions.js";

const statusEl = document.getElementById("status")!;
const globalNameInput = document.getElementById("global-name") as HTMLInputElement;
const connectBtn = document.getElementById("connect-btn")!;
const xpathStatusEl = document.getElementById("xpath-status")!;
const xpathContextEl = document.getElementById("xpath-context")!;
const xpathInput = document.getElementById("xpath-input") as HTMLInputElement;
const xpathResults = document.getElementById("xpath-results")!;
const focusBtn = document.getElementById("focus-btn") as HTMLButtonElement;
const treeEl = document.getElementById("tree")!;
const diagnosticsEl = document.getElementById("diagnostics")!;
const parentInfoEl = document.getElementById("parent-info")!;
const activeElementEl = document.getElementById("active-element")!;

let pollInterval: ReturnType<typeof setInterval> | null = null;
let queryDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let lastQueryMatchKeys: Set<string> = new Set();
let lastQueryValid = false;
let selectedParentName: string | null = null;
let selectedParentId: ParentId | null = null;

const HIGHLIGHT_KEY = "__FOQUERY_DEVTOOLS_HIGHLIGHT__";

function evalInPage(expression: string, frameURL?: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    chrome.devtools.inspectedWindow.eval(
      expression,
      frameURL ? { frameURL } : {},
      (result, exceptionInfo) => {
        if (exceptionInfo?.isException || exceptionInfo?.isError)
          reject(exceptionInfo.value ?? exceptionInfo.description);
        else resolve(result);
      },
    );
  });
}

// --- Types ---

interface RemoteTarget {
  remoteParentId: number;
  remoteFrameId: string;
  remoteXPath: string;
}

function isRemoteTarget(target: Partial<RemoteTarget> | null): target is RemoteTarget {
  return (
    target?.remoteParentId !== undefined &&
    target.remoteFrameId !== undefined &&
    !!target.remoteXPath
  );
}

interface SerializedNode extends DiagEl {
  type: "parent" | "leaf";
  hasFocus?: boolean;
  focusType?: string;
  hasArbiter?: boolean;
  children?: SerializedNode[];
}

interface DiagEl extends Partial<RemoteTarget> {
  type: string;
  name: string;
  lastFocused?: number;
  leafId?: number;
  parentId?: ParentId;
}

interface DiagEvent {
  type: string;
  timestamp: number;
  xpath?: string;
  leafNames?: string[];
  reason?: string;
}

interface DiagnosticsResult {
  matched: DiagEl[];
  candidates: DiagEl[];
  winner: DiagEl | null;
  status: string;
  xpath?: string;
  startedAt?: number;
  resolvedAt?: number;
  cancelReason?: string;
  events?: DiagEvent[];
}

interface ActiveElementInfo extends Partial<RemoteTarget> {
  tag: string;
  id?: string;
  className?: string;
  text?: string;
}

let currentActiveElementInfo: ActiveElementInfo | null = null;

// --- Page expressions (remaining, not in expressions.ts) ---

function activeElementExpression(globalName: string): string {
  return `(function() {
    var el = document.activeElement;
    if (!el || el === document.body) return null;
    var inst = window[${JSON.stringify(globalName)}];
    ${nodeIdSnippet()}

    function findRemoteActiveElement(iframe) {
      if (!inst || !inst.root) return null;

      var best = null;
      var stack = [inst.root.xmlElement];
      while (stack.length) {
        var xmlEl = stack.shift();
        var ref = xmlEl.foQueryRemoteFrameRef;
        var metadata = xmlEl.__FOQUERY_IFRAME_DEVTOOLS_METADATA__;
        var activeElement = metadata && metadata.activeElement;
        if (ref && !ref.unavailable && activeElement && ref.iframeElement.deref() === iframe) {
          if (!best || ref.childXPath.length > best.remoteXPath.length) {
            best = Object.assign({}, activeElement, {
              remoteParentId: nodeId(ref.iframeParentNode),
              remoteFrameId: ref.frameId,
              remoteXPath: ref.childXPath
            });
          }
        }
        Array.prototype.forEach.call(xmlEl.children || [], function(child) { stack.push(child); });
      }
      return best;
    }

    if (el instanceof HTMLIFrameElement) {
      var remoteActive = findRemoteActiveElement(el);
      if (remoteActive) return remoteActive;
    }

    var tag = el.tagName.toLowerCase();
    var id = el.id || undefined;
    var cn = el.className || undefined;
    var text = (el.textContent || "").trim().substring(0, 40) || undefined;
    return { tag: tag, id: id, className: cn, text: text };
  })()`;
}

function highlightSnippet(): string {
  return `
    ${clearHighlightExpression()};
    window["${HIGHLIGHT_KEY}"] = el.animate({
      outline: "2px solid #38bdf8", outlineOffset: "2px", boxShadow: "0 0 0 4px rgba(56, 189, 248, 0.25)"
    }, { duration: 0, fill: "forwards" });
    el.scrollIntoView({ block: "nearest", behavior: "smooth" });
  `;
}

function highlightActiveElementExpression(): string {
  return `(function() {
    var el = document.activeElement;
    if (!el || el === document.body) return;
    ${highlightSnippet()}
  })()`;
}

function inspectActiveElementExpression(): string {
  return `(function() {
    var el = document.activeElement;
    if (el && el !== document.body) inspect(el);
  })()`;
}

function highlightElementExpression(globalName: string, leafId: number): string {
  return `(function() {
    var inst = window[${JSON.stringify(globalName)}];
    if (!inst) return;
    var root = inst.root;
    ${nodeIdSnippet()}
    ${findLeafByIdSnippet(globalName, leafId)}
    if (!el) return;

    ${highlightSnippet()}
  })()`;
}

function remoteElementResolverSnippet(globalName: string, target: RemoteTarget): string {
  return `
    var inst = window[${JSON.stringify(globalName)}];
    if (!inst || !inst.root) return null;
    ${nodeIdSnippet()}
    ${findParentByIdSnippet(globalName, target.remoteParentId)}
    if (!contextNode) return null;
    var stack = [contextNode.xmlElement];
    var remoteEl = null;
    while (stack.length) {
      var el = stack.pop();
      var ref = el.foQueryRemoteFrameRef;
      if (ref && ref.iframeParentNode === contextNode &&
          ref.frameId === ${JSON.stringify(target.remoteFrameId)} &&
          ref.childXPath === ${JSON.stringify(target.remoteXPath)}) {
        remoteEl = el;
        break;
      }
      Array.prototype.forEach.call(el.children, function(child) { stack.push(child); });
    }
    if (!remoteEl) return null;
  `;
}

function highlightRemoteElementExpression(globalName: string, target: RemoteTarget): string {
  return `(function() {
    ${remoteElementResolverSnippet(globalName, target)}
    var ref = remoteEl.foQueryRemoteFrameRef;
    var iframe = ref.iframeElement.deref();
    if (!iframe?.isConnected || !iframe.contentWindow) return;

    ${clearHighlightExpression()};
    var child = iframe.contentWindow;
    var origin = ref.targetOrigin;
    var message = {
      source: "foquery",
      version: 1,
      type: "devtools-highlight",
      frameId: ref.frameId,
      xpath: ref.childXPath
    };
    child.postMessage(message, origin);
    // The path may no longer exist in the next imported snapshot.
    window["${HIGHLIGHT_KEY}"] = {
      cancel() {
        child.postMessage({ ...message, type: "devtools-clear-highlight" }, origin);
      }
    };
  })()`;
}

function clearHighlightExpression(): string {
  return `(function() {
    var highlightKey = "${HIGHLIGHT_KEY}";
    var prev = window[highlightKey];
    if (prev && prev.cancel) prev.cancel();
    window[highlightKey] = null;
  })()`;
}

function inspectElementExpression(globalName: string, leafId: number): string {
  return `(function() {
    var inst = window[${JSON.stringify(globalName)}];
    if (!inst) return;
    var root = inst.root;
    ${nodeIdSnippet()}
    ${findLeafByIdSnippet(globalName, leafId)}
    if (el) inspect(el);
  })()`;
}

interface InspectRoute {
  frameURL: string;
  frameKey: string;
  xpath: string;
}

async function inspectRemoteElement(target: RemoteTarget): Promise<void> {
  // inspect() is a DevTools command-line helper, not a global in a message handler.
  // Resolve each hop in its own frame without exposing child URLs to ancestor pages.
  const nextRoute = `
    var ref = remoteEl?.foQueryRemoteFrameRef;
    var iframe = ref?.iframeElement.deref();
    var frameKey = remoteEl?.__FOQUERY_IFRAME_DEVTOOLS_METADATA__?.frameKey;
    if (!iframe?.isConnected || !iframe.src || !frameKey || ref.unavailable) return null;
    return { frameURL: iframe.src, frameKey, xpath: ref.childXPath };
  `;
  try {
    let route = (await evalInPage(`(function() {
      ${remoteElementResolverSnippet(globalNameInput.value, target)}
      ${nextRoute}
    })()`)) as InspectRoute | null;
    const visited = new Set<string>();
    while (route && !visited.has(route.frameKey)) {
      visited.add(route.frameKey);
      route = (await evalInPage(
        `(function() {
        var resolve = window.__FOQUERY_DEVTOOLS_FRAMES_V2__?.get(${JSON.stringify(route.frameKey)});
        var remoteEl = resolve?.(${JSON.stringify(route.xpath)});
        var element = remoteEl?.foQueryLeafNode?.element;
        if (element?.isConnected) {
          inspect(element);
          return null;
        }
        ${nextRoute}
      })()`,
        route.frameURL,
      )) as InspectRoute | null;
    }
  } catch {
    // A frame may have navigated or disappeared between evaluations.
  }
}

// --- Tree rendering ---

let highlightSource: HTMLElement | null = null;

function clearHighlight(container: HTMLElement): void {
  if (!highlightSource || !container.contains(highlightSource)) return;
  highlightSource = null;
  void evalInPage(clearHighlightExpression());
}

function bindHighlight(label: HTMLElement, expression: () => string): void {
  label.addEventListener("mouseenter", () => {
    highlightSource = label;
    void evalInPage(expression());
  });
  label.addEventListener("mouseleave", () => clearHighlight(label));
}

function bindLeafActions(label: HTMLElement, node: DiagEl): void {
  if (node.type !== "leaf") return;
  if (node.leafId !== undefined) {
    const leafId = node.leafId;
    bindHighlight(label, () => highlightElementExpression(globalNameInput.value, leafId));
    label.addEventListener("click", () => {
      void evalInPage(inspectElementExpression(globalNameInput.value, leafId));
    });
  } else if (isRemoteTarget(node)) {
    bindHighlight(label, () => highlightRemoteElementExpression(globalNameInput.value, node));
    label.addEventListener("click", () => {
      void inspectRemoteElement(node);
    });
  }
}

function renderTree(node: SerializedNode, container: HTMLElement): void {
  const div = document.createElement("div");
  div.className = `tree-node tree-${node.type}`;

  const matchKey = getNodeMatchKey(node);
  div.setAttribute("data-match-key", matchKey);
  if (node.parentId !== undefined) {
    div.setAttribute("data-parent-id", String(node.parentId));
  }

  if (node.type === "parent" && node.parentId === selectedParentId) {
    div.classList.add("selected");
  }

  const label = document.createElement("span");
  label.className = "tree-node-label";
  label.setAttribute("data-name", node.name);

  const tag = node.type === "parent" ? `<${node.name}>` : node.name;
  label.textContent = tag;

  if (node.lastFocused) {
    const meta = document.createElement("span");
    meta.className = "node-meta";
    meta.textContent = `focused ${formatTime(node.lastFocused)}`;
    label.appendChild(meta);
  }

  bindLeafActions(label, node);

  if (node.type === "parent" && node.parentId === undefined) {
    label.setAttribute("aria-disabled", "true");
    label.title = "Update the FoQuery runtime to use this remote parent as a query context.";
  } else if (node.type === "parent") {
    label.addEventListener("click", () => {
      const deselecting = selectedParentId === node.parentId;
      selectParent(deselecting ? null : node.name, deselecting ? undefined : node);
    });
  }

  div.appendChild(label);

  if (node.children) {
    for (const child of node.children) {
      renderTree(child, div);
    }
  }

  container.appendChild(div);
}

function getNodeMatchKey(node: DiagEl): string {
  if (node.type === "leaf" && node.leafId !== undefined) return `leaf:${node.leafId}`;
  if (isRemoteTarget(node)) {
    return `remote:${node.remoteParentId}:${node.remoteFrameId}:${node.remoteXPath}`;
  }
  if (node.parentId !== undefined) return `parent:${node.parentId}`;
  return `${node.type}:${node.name}`;
}

function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString();
}

function applyHighlights(): void {
  treeEl.querySelectorAll(".xpath-match").forEach((el) => el.classList.remove("xpath-match"));
  if (lastQueryMatchKeys.size === 0) return;
  treeEl.querySelectorAll(".tree-node[data-match-key]").forEach((el) => {
    const key = el.getAttribute("data-match-key");
    if (key && lastQueryMatchKeys.has(key)) el.classList.add("xpath-match");
  });
}

function applyParentSelection(): void {
  treeEl.querySelectorAll(".tree-parent.selected").forEach((el) => el.classList.remove("selected"));
  if (selectedParentId === null) return;
  const el = treeEl.querySelector(
    `.tree-parent[data-parent-id="${CSS.escape(String(selectedParentId))}"]`,
  );
  if (el) el.classList.add("selected");
}

function findSerializedNode(node: SerializedNode, parentId: ParentId): SerializedNode | undefined {
  if (node.parentId === parentId) return node;
  if (node.children) {
    for (const child of node.children) {
      const found = findSerializedNode(child, parentId);
      if (found) return found;
    }
  }
  return undefined;
}

// --- Parent selection ---

function selectParent(name: string | null, node?: SerializedNode): void {
  selectedParentName = name;
  selectedParentId = node?.parentId ?? null;
  applyParentSelection();
  renderParentInfo(name ? (node ?? null) : null);
  updateContextLabel();
  // Re-run query in new context
  void runQuery();
}

function updateContextLabel(): void {
  if (selectedParentName) {
    xpathContextEl.textContent = `<${selectedParentName}>`;
  } else {
    xpathContextEl.textContent = "";
  }
}

function renderParentInfo(node: SerializedNode | null): void {
  parentInfoEl.innerHTML = "";
  if (!node) return;

  const header = document.createElement("div");
  header.className = "parent-info-header";

  const title = document.createElement("h3");
  title.textContent = `<${node.name}>`;
  header.appendChild(title);

  const closeBtn = document.createElement("button");
  closeBtn.className = "parent-info-close";
  closeBtn.textContent = "\u00D7";
  closeBtn.addEventListener("click", () => selectParent(null));
  header.appendChild(closeBtn);

  parentInfoEl.appendChild(header);

  // Focus prop
  const focusProp = document.createElement("div");
  focusProp.className = "parent-prop";
  const focusLabel = document.createElement("span");
  focusLabel.className = "parent-prop-name";
  focusLabel.textContent = "focus: ";
  focusProp.appendChild(focusLabel);
  const focusValue = document.createElement("span");
  if (node.hasFocus) {
    focusValue.className = "parent-prop-value";
    focusValue.textContent = node.focusType === "function" ? "() => ..." : `"${node.focusType}"`;
  } else {
    focusValue.className = "parent-prop-value none";
    focusValue.textContent = "undefined";
  }
  focusProp.appendChild(focusValue);
  parentInfoEl.appendChild(focusProp);

  // Arbiter prop
  const arbiterProp = document.createElement("div");
  arbiterProp.className = "parent-prop";
  const arbiterLabel = document.createElement("span");
  arbiterLabel.className = "parent-prop-name";
  arbiterLabel.textContent = "arbiter: ";
  arbiterProp.appendChild(arbiterLabel);
  const arbiterValue = document.createElement("span");
  arbiterValue.className = node.hasArbiter ? "parent-prop-value" : "parent-prop-value none";
  arbiterValue.textContent = node.hasArbiter ? "() => ..." : "undefined";
  arbiterProp.appendChild(arbiterValue);
  parentInfoEl.appendChild(arbiterProp);

  // lastFocused
  if (node.lastFocused) {
    const lfProp = document.createElement("div");
    lfProp.className = "parent-prop";
    const lfLabel = document.createElement("span");
    lfLabel.className = "parent-prop-name";
    lfLabel.textContent = "lastFocused: ";
    lfProp.appendChild(lfLabel);
    const lfValue = document.createElement("span");
    lfValue.className = "parent-prop-value";
    lfValue.textContent = formatTime(node.lastFocused);
    lfProp.appendChild(lfValue);
    parentInfoEl.appendChild(lfProp);
  }
}

// --- Diagnostics rendering ---

function createDiagItem(el: DiagEl, extraClass?: string): HTMLElement {
  const item = document.createElement("div");
  item.className = "diag-item" + (extraClass ? " " + extraClass : "");
  item.textContent = el.type === "parent" ? `<${el.name}>` : el.name;

  if (el.lastFocused) {
    const metaSpan = document.createElement("span");
    metaSpan.className = "diag-meta";
    metaSpan.textContent = ` focused ${formatTime(el.lastFocused)}`;
    item.appendChild(metaSpan);
  }

  if (el.type === "leaf") item.style.cursor = "pointer";
  bindLeafActions(item, el);

  return item;
}

function renderDiagnostics(diag: DiagnosticsResult): void {
  clearHighlight(diagnosticsEl);
  diagnosticsEl.innerHTML = "";

  const startedAt = diag.startedAt ?? Date.now();
  const elapsed = (diag.resolvedAt ?? Date.now()) - startedAt;

  // Status header
  const statusSection = createDiagSection("Status");
  const statusItem = document.createElement("div");
  statusItem.className = "diag-item";
  const statusLabel = diag.cancelReason
    ? `${diag.status}: ${diag.cancelReason} (${elapsed}ms)`
    : `${diag.status} (${elapsed}ms)`;
  statusItem.textContent = statusLabel;
  statusItem.style.color = diag.status === "succeeded" ? "#4ec9b0" : "#f44747";
  statusSection.appendChild(statusItem);
  if (diag.xpath) {
    const requestItem = document.createElement("div");
    requestItem.className = "diag-item diag-request";
    requestItem.textContent = `request: ${diag.xpath}`;
    requestItem.title = "Put request into XPath input";
    requestItem.addEventListener("click", () => {
      xpathInput.value = diag.xpath!;
      void runQuery();
      xpathInput.focus();
    });
    statusSection.appendChild(requestItem);
  }
  diagnosticsEl.appendChild(statusSection);

  // Event timeline
  if (diag.events && diag.events.length > 0) {
    const eventColors: Record<string, string> = {
      "partial-match": "#808080",
      degraded: "#f44747",
      "lost-match": "#f44747",
      "matched-pending-checks": "#dcdcaa",
      "checks-passed": "#4ec9b0",
      succeeded: "#4ec9b0",
      canceled: "#f44747",
      "timed-out": "#f44747",
      "no-candidates": "#f44747",
    };

    const eventSection = createDiagSection("Events");
    for (const evt of diag.events) {
      const item = document.createElement("div");
      item.className = "diag-item";
      const dt = evt.timestamp - startedAt;
      let label = evt.type;
      if (evt.reason) label += ` (${evt.reason})`;
      if (evt.xpath) label += `: ${evt.xpath}`;
      if (evt.leafNames) label += `: ${evt.leafNames.join(", ")}`;
      item.textContent = `+${dt}ms ${label}`;
      item.style.color = eventColors[evt.type] ?? "#808080";
      eventSection.appendChild(item);
    }
    diagnosticsEl.appendChild(eventSection);
  }

  // Matched / Candidates / Winner
  const matchedSection = createDiagSection(`Matched (${diag.matched.length})`);
  for (const el of diag.matched) matchedSection.appendChild(createDiagItem(el));
  diagnosticsEl.appendChild(matchedSection);

  const candidatesSection = createDiagSection(`Candidates (${diag.candidates.length})`);
  for (const el of diag.candidates) candidatesSection.appendChild(createDiagItem(el));
  diagnosticsEl.appendChild(candidatesSection);

  const winnerSection = createDiagSection("Winner");
  if (diag.winner) {
    winnerSection.appendChild(createDiagItem(diag.winner, "winner"));
  } else {
    const noneItem = document.createElement("div");
    noneItem.className = "diag-item";
    noneItem.textContent = "none";
    noneItem.style.color = "#808080";
    winnerSection.appendChild(noneItem);
  }
  diagnosticsEl.appendChild(winnerSection);
}

function createDiagSection(title: string): HTMLElement {
  const section = document.createElement("div");
  section.className = "diag-section";
  const h3 = document.createElement("h3");
  h3.textContent = title;
  section.appendChild(h3);
  return section;
}

// --- Active element ---

async function refreshActiveElement(generation: number): Promise<void> {
  try {
    const info = (await evalInPage(
      activeElementExpression(globalNameInput.value),
    )) as ActiveElementInfo | null;
    if (generation !== treeGeneration) return;
    currentActiveElementInfo = info;
    if (info) {
      let html = `<${info.tag}`;
      if (info.id) html += ` id="${info.id}"`;
      if (info.className) html += ` class="${info.className.split(" ").slice(0, 2).join(" ")}"`;
      html += ">";
      if (info.text) html += info.text.substring(0, 30);
      activeElementEl.textContent = html;
    } else {
      activeElementEl.textContent = "<body>";
    }
  } catch {
    if (generation !== treeGeneration) return;
    currentActiveElementInfo = null;
    activeElementEl.textContent = "—";
  }
}

// --- Refresh & Query ---

// Evals resolve asynchronously; these counters drop responses superseded by newer calls.
let treeGeneration = 0;
let queryGeneration = 0;

function clearQuery(): void {
  queryGeneration++;
  if (queryDebounceTimer) clearTimeout(queryDebounceTimer);
  queryDebounceTimer = null;
  xpathStatusEl.className = "";
  xpathInput.className = "";
  xpathResults.textContent = "";
  lastQueryMatchKeys.clear();
  lastQueryValid = false;
  focusBtn.disabled = true;
  applyHighlights();
}

function clearRoot(): void {
  treeGeneration++;
  clearHighlight(document.body);
  statusEl.className = "";
  treeEl.textContent = "";
  diagnosticsEl.textContent = "";
  currentActiveElementInfo = null;
  activeElementEl.textContent = "—";
  selectedParentId = null;
  selectedParentName = null;
  updateContextLabel();
  renderParentInfo(null);
  clearQuery();
}

async function refreshTree(): Promise<void> {
  const globalName = globalNameInput.value;
  const generation = ++treeGeneration;
  try {
    const tree = (await evalInPage(serializeTreeExpression(globalName))) as
      SerializedNode | { incompatible: true } | null;
    if (generation !== treeGeneration) return;
    if (tree && "incompatible" in tree) {
      clearRoot();
      treeEl.textContent = `Incompatible FoQuery bridge. Upgrade the runtime and extension together (v${DEVTOOLS_BRIDGE_VERSION}).`;
      return;
    }
    if (tree) {
      statusEl.className = "connected";
      // Removing a hovered label does not dispatch mouseleave.
      clearHighlight(treeEl);
      treeEl.innerHTML = "";
      renderTree(tree, treeEl);
      applyHighlights();

      // Re-run query to reflect tree changes
      if (xpathInput.value.trim() && !queryDebounceTimer) {
        void runQuery();
      }

      // Update or clear selection based on whether the selected parent still exists
      if (selectedParentId !== null) {
        const selectedNode = findSerializedNode(tree, selectedParentId);
        if (selectedNode) {
          selectedParentName = selectedNode.name;
          updateContextLabel();
          renderParentInfo(selectedNode);
        } else {
          selectParent(null);
        }
      }
    } else {
      clearRoot();
      treeEl.innerHTML = '<span style="color:#808080">No FoQuery root found</span>';
      return;
    }
  } catch {
    if (generation !== treeGeneration) return;
    clearRoot();
    treeEl.innerHTML = '<span style="color:#f44747">Error connecting</span>';
    return;
  }
  await Promise.all([refreshActiveElement(generation), checkActiveRequest(generation)]);
}

async function checkActiveRequest(generation: number): Promise<void> {
  const globalName = globalNameInput.value;
  try {
    const diag = (await evalInPage(
      activeRequestExpression(globalName),
    )) as DiagnosticsResult | null;
    if (generation === treeGeneration && diag) renderDiagnostics(diag);
  } catch {
    // No active request or error — ignore
  }
}

async function runQuery(): Promise<boolean> {
  const globalName = globalNameInput.value;
  const xpath = xpathInput.value.trim();
  const generation = ++queryGeneration;

  if (!xpath || !statusEl.classList.contains("connected")) {
    clearQuery();
    return false;
  }

  try {
    const response = (await evalInPage(
      queryXPathExpression(globalName, xpath, selectedParentId),
    )) as {
      error: boolean;
      results: DiagEl[];
    };
    if (generation !== queryGeneration) return false;

    if (response.error) {
      xpathStatusEl.className = "invalid";
      xpathInput.className = "invalid";
      xpathResults.textContent = "invalid";
      lastQueryMatchKeys = new Set();
      lastQueryValid = false;
      focusBtn.disabled = true;
    } else {
      const count = response.results.length;
      xpathStatusEl.className = "valid";
      xpathInput.className = "valid";
      xpathResults.textContent = `${count} result${count !== 1 ? "s" : ""}`;
      lastQueryMatchKeys = new Set(
        response.results.filter((r) => r.type !== "dom").map(getNodeMatchKey),
      );
      lastQueryValid = true;
      focusBtn.disabled = false;
    }
    applyHighlights();
  } catch {
    if (generation !== queryGeneration) return false;
    xpathStatusEl.className = "invalid";
    xpathInput.className = "invalid";
    xpathResults.textContent = "error";
    lastQueryMatchKeys = new Set();
    lastQueryValid = false;
    focusBtn.disabled = true;
    applyHighlights();
  }
  return lastQueryValid;
}

async function runFocus(): Promise<void> {
  const globalName = globalNameInput.value;
  const xpath = xpathInput.value.trim();
  if (!xpath) return;
  if (!lastQueryValid) {
    if (queryDebounceTimer) clearTimeout(queryDebounceTimer);
    queryDebounceTimer = null;
    if (!(await runQuery())) return;
  }

  const generation = ++treeGeneration;
  try {
    const diag = (await evalInPage(
      focusExpression(globalName, xpath, selectedParentId),
    )) as DiagnosticsResult | null;
    if (generation !== treeGeneration) return;
    if (diag) renderDiagnostics(diag);

    await refreshTree();
  } catch {
    if (generation !== treeGeneration) return;
    diagnosticsEl.innerHTML = '<span style="color:#f44747">Focus failed</span>';
  }
}

// --- Connection ---

function connect(): void {
  if (pollInterval) clearInterval(pollInterval);
  refreshTree();
  pollInterval = setInterval(refreshTree, 1000);
}

function disconnect(): void {
  clearHighlight(document.body);
  if (pollInterval) {
    clearInterval(pollInterval);
    pollInterval = null;
  }
  treeGeneration++;
  queryGeneration++;
  if (queryDebounceTimer) clearTimeout(queryDebounceTimer);
  queryDebounceTimer = null;
  statusEl.className = "";
  lastQueryValid = false;
  focusBtn.disabled = true;
}

// --- Event listeners ---

connectBtn.addEventListener("click", () => {
  if (pollInterval) {
    disconnect();
    connectBtn.textContent = "Connect";
  } else {
    connect();
    connectBtn.textContent = "Disconnect";
  }
});

globalNameInput.addEventListener("input", () => {
  clearRoot();
  if (pollInterval) void refreshTree();
});

xpathInput.addEventListener("input", () => {
  clearQuery();
  queryDebounceTimer = setTimeout(() => {
    queryDebounceTimer = null;
    void runQuery();
  }, 150);
});

xpathInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    void runFocus();
  }
});

focusBtn.addEventListener("click", () => {
  void runFocus();
});

bindHighlight(activeElementEl, () =>
  isRemoteTarget(currentActiveElementInfo)
    ? highlightRemoteElementExpression(globalNameInput.value, currentActiveElementInfo)
    : highlightActiveElementExpression(),
);
activeElementEl.addEventListener("click", () => {
  if (isRemoteTarget(currentActiveElementInfo)) {
    void inspectRemoteElement(currentActiveElementInfo);
    return;
  }
  void evalInPage(inspectActiveElementExpression());
});

// Auto-connect on panel open
connect();
connectBtn.textContent = "Disconnect";
