/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import type * as Types from "./types.js";
import { recordFocus } from "./focus-history.js";

const roots = new WeakMap<Document, DomOwnership>();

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
  private _elements = new WeakMap<Node, Types.ParentNode[]>();
  private _regions = new Set<{ parent: Types.ParentNode; contains: (target: Node) => boolean }>();
  private _bindings = 0;

  private _history = new WeakMap<Types.ParentNode, HistoryEntry[]>();
  private _recorded = new WeakSet<Event>();
  private _order = 0;

  constructor(readonly root: Types.RootNode) {}

  private _limit(parent: Types.ParentNode): number {
    const limit = parent.historyLimit ?? this.root.historyLimit ?? 30;
    return Number.isSafeInteger(limit) && limit >= 0 ? limit : 30;
  }

  remember(parent: Types.ParentNode, element: Element, event?: Event): void {
    // The document and one or more registered leaves can observe the same visit.
    if (event) {
      if (this._recorded.has(event)) return;
      this._recorded.add(event);
    }
    const limit = this._limit(parent);
    if (!limit) {
      this._history.delete(parent);
      return;
    }
    const entries = this._history.get(parent) ?? [];
    const repeats = parent.allowHistoryDuplicates ?? this.root.allowHistoryDuplicates;
    for (let i = entries.length - 1; i >= 0; i--) {
      const previous = entries[i].target.deref();
      if (!previous?.isConnected || (!repeats && previous === element)) entries.splice(i, 1);
    }
    entries.unshift({ target: new WeakRef(element), order: ++this._order });
    if (entries.length > limit) entries.length = limit;
    this._history.set(parent, entries);
  }

  history(
    parents: Set<Types.ParentNode>,
    includeChildren: boolean,
    descending: boolean,
    limit: number,
  ): Element[] {
    const results: { element: Element; order: number }[] = [];
    for (const parent of parents) {
      // A Set also prevents double counting descendants matched by the selector itself.
      if (includeChildren) parent.children.forEach((child) => parents.add(child));
      const entries = this._history.get(parent);
      if (!entries) continue;
      const retained: HistoryEntry[] = [];
      const capacity = this._limit(parent);
      const seen = new Set<Element>();
      const repeats = parent.allowHistoryDuplicates ?? this.root.allowHistoryDuplicates;
      for (const entry of entries) {
        if (retained.length >= capacity) break;
        const element = entry.target.deref();
        if (!element?.isConnected || seen.has(element) || this.find(element) !== parent) continue;
        if (!repeats) seen.add(element);
        retained.push(entry);
        results.push({ element, order: entry.order });
      }
      this._history.set(parent, retained);
    }
    results.sort((a, b) => (descending ? b.order - a.order : a.order - b.order));
    return results.slice(0, Math.max(0, limit)).map(({ element }) => element);
  }

  bindElement(element: Element, parent: Types.ParentNode): () => void {
    // Multiple leaves and a parent can share an element.
    const entries = this._elements.get(element) ?? [];
    this._elements.set(element, entries);
    entries.push(parent);
    return () => {
      entries.splice(entries.indexOf(parent), 1);
      if (!entries.length) this._elements.delete(element);
    };
  }

  bindRegion(parent: Types.ParentNode, region: Element | ((target: Node) => boolean)): () => void {
    let unbind: () => void;
    if (typeof region === "function") {
      const entry = { parent, contains: region };
      this._regions.add(entry);
      unbind = () => this._regions.delete(entry);
    } else {
      unbind = this.bindElement(region, parent);
    }

    const doc = this.root.window.document;
    if (this._bindings++ === 0) doc.addEventListener("focusin", this._onFocus, true);
    // React autoFocus may have fired before the binding's layout effect.
    const active = doc.activeElement;
    if (
      active &&
      parent.lastFocusedElement?.deref() !== active &&
      (typeof region === "function" ? region(active) : region.contains(active))
    ) {
      recordFocus(parent, active);
      this.remember(parent, active);
    }
    let bound = true;
    return () => {
      if (!bound) return;
      bound = false;
      unbind();
      if (--this._bindings === 0) this.dispose();
    };
  }

  find(target: EventTarget | null): Types.ParentNode | undefined {
    if (!target || !("nodeType" in target)) return undefined;
    const node = target as Node;
    let owner: Types.ParentNode | undefined;
    for (let current: Node | null = node; current && !owner; current = current.parentNode) {
      const entries = this._elements.get(current);
      if (!entries) continue;
      for (const parent of entries) {
        if (parent.xmlElement.getRootNode() !== this.root.xmlDoc) continue;
        if (!owner || owner.xmlElement.contains(parent.xmlElement)) owner = parent;
      }
    }
    if (owner && !owner.children.size) return owner;
    // A Fragment has no single element; an explicit ref can change without a parent render.
    for (const { parent, contains } of this._regions) {
      if (owner && (owner === parent || !owner.xmlElement.contains(parent.xmlElement))) continue;
      if (parent.xmlElement.getRootNode() === this.root.xmlDoc && contains(node)) owner = parent;
    }
    return owner;
  }

  private _onFocus = (event: FocusEvent) => {
    const target = event.composedPath()[0] ?? event.target;
    const owner = this.find(target);
    if (owner && target instanceof this.root.window.Element) {
      recordFocus(owner, target);
      this.remember(owner, target, event);
    }
  };

  dispose(): void {
    this.root.window.document.removeEventListener("focusin", this._onFocus, true);
  }
}
