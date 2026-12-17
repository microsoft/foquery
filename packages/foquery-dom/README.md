# foquery-dom

Vanilla DOM bindings for FoQuery. Provides an imperative API to build the FoQuery XML tree without any framework, using `appendParent`/`appendLeaf`/`remove`.

## API

### FoQueryDOMRoot

Creates a root node bound to a container element. Derives the `window` reference from the element's `ownerDocument.defaultView`. Uses `MutationObserver` to automatically clean up parent nodes when their DOM elements are removed.

```ts
const domRoot = new FoQueryDOMRoot(container, "Root");
domRoot.query("//main/SelectedItem");
domRoot.getParentForElement(document.activeElement); // innermost owner, even without a leaf
domRoot.history("//main", true); // live targets in main and its descendants, newest first
domRoot.requestFocus("//main/SelectedItem");
domRoot.dispose(); // cancel pending focus requests and detach this root's bindings and observer
```

The container element must be attached to a document with a window (throws if `ownerDocument.defaultView` is null).

### FoQueryDOMParent

Parent node bound to a DOM element. Created via `appendParent` on root or another parent.

```ts
const header = domRoot.appendParent(headerEl, "header");
const nav = header.appendParent(navEl, "nav", "./SelectedItem"); // with string focus

nav.rename("navigation");
nav.history(); // direct visits only
nav.remove();
```

Pass `{ historyLimit: 30, allowHistoryDuplicates: false }` as the third argument of `new FoQueryDOMRoot` or the fourth argument of `appendParent` to configure history. Parent settings override root defaults. `domRoot.requestFocus("history(//header, true)[1]")` restores the most recent live target in the header subtree.

### FoQueryDOMLeaf

Leaf node bound to a DOM element. Created via `appendLeaf` on a parent.

```ts
const leaf = header.appendLeaf(btnEl, ["SelectedItem", "DefaultItem"]);

leaf.rename(["FocusedItem"]);
leaf.remove();
```

A custom synchronous focus function can be provided:

```ts
const leaf = header.appendLeaf(btnEl, ["Item"], () => {
  btnEl.scrollIntoView();
  btnEl.focus();
  return true; // signal focus was handled
});
```

## DOM attributes

Nodes are tagged with data attributes for identification:

- `data-foquery-root` on the root container
- `data-foquery-parent` on parent elements
- `data-foquery-leaf` on leaf elements

## Auto-cleanup

Calling `remove()` on a DOM parent also tears down its logical descendants, including leaves and iframe bindings, even if their elements remain mounted.

When an element leaves the root container, the root's `MutationObserver` calls `remove()` on all its bindings and those of its DOM descendants. Elements moved within the same root and bindings owned by a separate nested root are left attached. The observer rechecks membership before each removal so a subscriber can reinsert a sibling without losing its binding. Registering a moved element in a new root immediately releases all of its registrations in roots it left, without waiting for their observers.

## Optional iframe API

Iframe support is available from `foquery-dom/iframe` so the default DOM binding stays tree-shakeable.

```ts
import { FoQueryDOMRoot } from "foquery-dom";
import { appendIFrameParent, connectFoQueryDOMChildFrame } from "foquery-dom/iframe";

const domRoot = new FoQueryDOMRoot(container);
const message = domRoot.appendParent(messageEl, "message");
const cardFrame = appendIFrameParent(message, iframe, "CardInIframe", {
  targetOrigin: "https://card.example",
});

domRoot.requestFocus("//message/CardInIframe//Card/DefaultFocusable");
cardFrame.frameId; // adopted from the child document unless passed explicitly
cardFrame.remove();
```

Inside an iframe:

```ts
const childRoot = new FoQueryDOMRoot(document.body, "FrameRoot");
connectFoQueryDOMChildFrame(childRoot, { parentOrigin: "https://app.example" });
```

`targetOrigin` and `parentOrigin` are required. Messages from other origins are ignored. `"*"` is allowed and accepts any origin, so only use it when every document on the other side is trusted.
