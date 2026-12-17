/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import type * as Types from "./types.js";
import { recordFocus } from "./focus-history.js";

const roots = new WeakMap<Document, DomOwnership>();

export function composedContains(container: Element | undefined, target: Element): boolean {
  while (container) {
    if (container.contains(target)) return true;
    const root = target.getRootNode();
    if (!("host" in root)) break;
    target = (root as ShadowRoot).host;
  }
  return false;
}

export function rootForDocument(doc: Document): Types.RootNode | undefined {
  return roots.get(doc)?.root;
}

export function ownership(root: Types.RootNode): DomOwnership {
  let current = roots.get(root.xmlDoc);
  if (!current) {
    current = new DomOwnership(root);
    roots.set(root.xmlDoc, current);
  }
  return current;
}

interface HistoryEntry {
  target: WeakRef<Element>;
  order: number;
}

class DomOwnership {
  #elements = new WeakMap<Node, Types.ParentNode[]>();
  #regions = new Set<{ parent: Types.ParentNode; contains: (target: Node) => boolean }>();
  #bindings = 0;
  #listeners?: AbortController;
  #pending?: { target: WeakRef<Element>; owner: Types.ParentNode };
  readonly historyListeners = new Set<() => void>();
  #historyScheduled = false;

  #history = new WeakMap<Types.ParentNode, HistoryEntry[]>();
  #recorded = new WeakSet<Event>();
  #order = 0;

  constructor(readonly root: Types.RootNode) {}

  get signal(): AbortSignal {
    return (this.#listeners ??= new this.root.window.AbortController()).signal;
  }

  #limit(parent: Types.ParentNode): number {
    const limit = parent.historyLimit ?? this.root.historyLimit ?? 30;
    return Number.isSafeInteger(limit) && limit >= 0 ? limit : 30;
  }

  remember(parent: Types.ParentNode, element: Element, event?: Event): void {
    // The document and one or more registered leaves can observe the same visit.
    if (event) {
      if (this.#recorded.has(event)) return;
      this.#recorded.add(event);
    }
    if (this.#pending?.target.deref() === element) this.#pending = undefined;
    const limit = this.#limit(parent);
    if (!limit) {
      this.#history.delete(parent);
      return;
    }
    const entries = this.#history.get(parent) ?? [];
    const repeats = parent.allowHistoryDuplicates ?? this.root.allowHistoryDuplicates;
    for (let i = entries.length - 1; i >= 0; i--) {
      const previous = entries[i].target.deref();
      if (
        !previous?.isConnected ||
        (!repeats && previous === element) ||
        (entries.length >= limit && parent.xmlElement.isConnected && this.find(previous) !== parent)
      )
        entries.splice(i, 1);
    }
    entries.unshift({ target: new WeakRef(element), order: ++this.#order });
    if (entries.length > limit) entries.length = limit;
    this.#history.set(parent, entries);
    // Let interaction cancellation and the current focus attempt settle first.
    if (this.historyListeners.size && !this.#historyScheduled) {
      this.#historyScheduled = true;
      this.root.window.queueMicrotask(() => {
        this.#historyScheduled = false;
        for (const listener of [...this.historyListeners]) listener();
      });
    }
  }

  history(
    parents: Set<Types.ParentNode>,
    includeChildren: boolean,
    descending: boolean,
    limit: number,
  ): Element[] {
    const pending = this.#pending?.target.deref();
    const pendingOwner = pending && this.#pendingOwner(pending);
    const results: { element: Element; order: number }[] = [];
    for (const parent of parents) {
      // A Set also prevents double counting descendants matched by the selector itself.
      if (includeChildren) parent.children.forEach((child) => parents.add(child));
      const capacity = this.#limit(parent);
      const seen = new Set<Element>();
      const repeats = parent.allowHistoryDuplicates ?? this.root.allowHistoryDuplicates;
      // Expose autofocus synchronously without evicting a committed visit until refs settle.
      const provisional = pendingOwner === parent && capacity > 0 ? pending : undefined;
      let remaining = capacity;
      if (provisional) {
        results.push({ element: provisional, order: this.#order + 1 });
        remaining--;
      }
      const entries = this.#history.get(parent);
      if (!entries) continue;
      const retained: HistoryEntry[] = [];
      for (const entry of entries) {
        if (retained.length >= capacity) break;
        const element = entry.target.deref();
        if (!element?.isConnected || seen.has(element) || this.find(element) !== parent) continue;
        if (!repeats) seen.add(element);
        retained.push(entry);
        if (remaining && (repeats || element !== provisional)) {
          results.push({ element, order: entry.order });
          remaining--;
        }
      }
      this.#history.set(parent, retained);
    }
    results.sort((a, b) => (descending ? b.order - a.order : a.order - b.order));
    return results.slice(0, Math.max(0, limit)).map(({ element }) => element);
  }

  bindElement(element: Element, parent: Types.ParentNode): () => void {
    // Multiple leaves and a parent can share an element.
    const entries = this.#elements.get(element) ?? [];
    this.#elements.set(element, entries);
    entries.push(parent);
    // Do not capture the weak map key in the leaf's cleanup callback.
    return () => {
      entries.splice(entries.indexOf(parent), 1);
    };
  }

  bindRegion(parent: Types.ParentNode, region: Element | ((target: Node) => boolean)): () => void {
    let unbind: () => void;
    if (typeof region === "function") {
      const entry = { parent, contains: region };
      this.#regions.add(entry);
      unbind = () => this.#regions.delete(entry);
    } else {
      unbind = this.bindElement(region, parent);
    }

    const doc = this.root.window.document;
    if (this.#bindings++ === 0) doc.addEventListener("focusin", this.#onFocus, true);
    // React autoFocus may have fired before the binding's layout effect.
    const active = this.#activeElement();
    if (
      active &&
      !this.hasVisit(parent, active) &&
      (parent.xmlElement.isConnected
        ? this.find(active) === parent
        : typeof region === "function"
          ? region(active)
          : composedContains(region, active))
    ) {
      this.observeShadow(active);
      recordFocus(parent, active);
      this.remember(parent, active);
    }
    let bound = true;
    return () => {
      if (!bound) return;
      bound = false;
      unbind();
      if (--this.#bindings === 0) doc.removeEventListener("focusin", this.#onFocus, true);
    };
  }

  hasVisit(parent: Types.ParentNode, target: Element): boolean {
    return this.#history.get(parent)?.[0]?.target.deref() === target;
  }

  #activeElement(): Element | null {
    let active = this.root.window.document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active;
  }

  // A transition within one shadow tree doesn't cross its host.
  observeShadow(target: Element): void {
    let root = target.getRootNode();
    while (root instanceof this.root.window.ShadowRoot) {
      root.addEventListener("focusin", this.#onFocus, { capture: true, signal: this.signal });
      root = root.host.getRootNode();
    }
  }

  find(target: EventTarget | null): Types.ParentNode | undefined {
    if (!target || !("nodeType" in target)) return undefined;
    const node = target as Node;
    if (node.ownerDocument !== this.root.window.document) return undefined;
    let owner: Types.ParentNode | undefined;
    const hosts: Node[] = [];
    for (let current: Node | null = node; current; current = current.parentNode) {
      if (current instanceof this.root.window.ShadowRoot) {
        current = current.host;
        hosts.push(current);
      }
      if (owner) continue;
      const entries = this.#elements.get(current);
      if (!entries) continue;
      for (const parent of entries) {
        if (parent.xmlElement.getRootNode() !== this.root.xmlDoc) continue;
        if (!owner || owner.xmlElement.contains(parent.xmlElement)) owner = parent;
      }
    }
    if (owner && !owner.children.size) return owner;
    // A Fragment has no single element; an explicit ref can change without a parent render.
    for (const { parent, contains } of this.#regions) {
      if (owner && (owner === parent || !owner.xmlElement.contains(parent.xmlElement))) continue;
      if (
        parent.xmlElement.getRootNode() === this.root.xmlDoc &&
        (contains(node) || hosts.some(contains))
      )
        owner = parent;
    }
    return owner;
  }

  #onFocus = (event: Event) => {
    if (this.#recorded.has(event)) return;
    this.#commitFocus();
    const target = event.composedPath()[0] ?? event.target;
    if (!(target instanceof this.root.window.Element)) return;
    this.#recorded.add(event);
    const owner = this.find(target);
    if (!owner) return;
    this.observeShadow(target);
    recordFocus(owner, target);
    this.#pending = { target: new WeakRef(target), owner };
    this.root.window.queueMicrotask(this.#commitFocus);
  };

  #pendingOwner(target: Element): Types.ParentNode | undefined {
    const original = this.#pending?.owner;
    const owner = target.isConnected && this.find(target);
    // A newly attached inner ref may claim autofocus, but never transfer a visit
    // to an ancestor or sibling when the original owner goes away.
    if (
      owner &&
      (owner === original ||
        (original?.xmlElement.contains(owner.xmlElement) && this.#activeElement() === target))
    )
      return owner;
    this.#pending = undefined;
    return undefined;
  }

  #commitFocus = () => {
    const target = this.#pending?.target.deref();
    const owner = target && this.#pendingOwner(target);
    this.#pending = undefined;
    if (!target || !owner) return;
    if (owner.lastFocusedElement?.deref() !== target) recordFocus(owner, target);
    this.remember(owner, target);
  };

  dispose(): void {
    this.#listeners?.abort();
    this.#listeners = undefined;
    this.#pending = undefined;
    this.root.window.document.removeEventListener("focusin", this.#onFocus, true);
  }
}
