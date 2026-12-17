# foquery-react

React bindings for FoQuery. Provides components and hooks to build the FoQuery XML tree declaratively within a React application.

Compatible with React 17+ and React Concurrent Mode (StrictMode safe).

## API

### FoQueryProvider

Root provider. Creates the `FoQueryRootNode` and provides context to the tree. Changing `window` or `rootName` creates a new root and re-registers the mounted subtree. Replacing or unmounting the provider cancels pending requests on its old root. History settings apply before children receive autofocus in the same commit.

```tsx
<FoQueryProvider window={window} rootName="Root">
  {children}
</FoQueryProvider>
```

Props:

- `window` — **required**. The `Window` object to use for document access and event listeners. Enables iframe and testing scenarios.
- `rootName` — XML root element name (default: `"Root"`)
- `historyLimit` — default number of visits retained per parent (`30`, or `0` to disable)
- `allowHistoryDuplicates` — keep repeated visits rather than just the most recent visit per element (default `false`)
- `devtools` — development-only. When the `"development"` conditional export is active, `true` exposes the root as `window.__FOQUERY_ROOT__` for the FoQuery DevTools panel, or pass a custom global name string. Production builds ignore this prop and do not include devtools runtime code.

### FoQueryParent

Declares a parent node in the FoQuery tree. Nesting `FoQueryParent` components builds the tree hierarchy.

```tsx
<FoQueryParent name="content" focus=".//SelectedItem" arbiter={(candidates) => candidates[0]}>
  {children}
</FoQueryParent>
```

Props:

- `name` — parent node name (becomes the XML element tag)
- `elementRef` — optional DOM container ref. When provided, only that container and its descendants are automatically associated with this parent. A null `current` disables automatic binding until the container mounts.
- `historyLimit`, `allowHistoryDuplicates` — override the provider's history settings for this parent
- `focus` — optional string (relative XPath). When this parent is matched by a focus request, the XPath is evaluated to find focusable leaves underneath. Changing it re-evaluates pending focus requests after descendants update their refs and leaf names.
- `arbiter` — optional function to resolve multiple candidates under this parent's focus query

Parents track focus even in controls without a `useFoQuery` registration. No wrapper elements are added. On React 19.3+, Fragment refs cover the DOM rendered by custom children. On earlier React versions, FoQuery binds direct native children (such as `<section>` and `<button>`) and preserves their existing refs. For a container rendered inside a custom component, pass the same ref to the parent and the container:

```tsx
const panelRef = React.useRef<HTMLDivElement>(null);

<FoQueryParent name="chat" elementRef={panelRef}>
  <ChatPanel containerRef={panelRef} />
</FoQueryParent>;
```

`ChatPanel` attaches `containerRef` to its DOM element. FoQuery reads the current ref at lookup time, so it follows replacements without requiring `FoQueryParent` to render again. Explicitly registered leaves retain their logical parent, including in portals.

### useFoQuery

Hook that registers a leaf node. Returns a `RefCallback` to attach to the DOM element.

```tsx
function Leaf() {
  const ref = useFoQuery<HTMLButtonElement>(["SelectedItem", "DefaultItem"]);
  return <button ref={ref}>Click me</button>;
}
```

Parameters:

- `names` — array of leaf name strings (each becomes an XML element)
- `focus` — optional synchronous custom focus function `() => boolean`. Return `true` to signal focus was handled, `false` to fall back to `element.focus()`.

### FoQueryContext

React context providing access to the current parent node, root, and tree manipulation methods. Useful for calling `requestFocus` imperatively.

```tsx
const ctx = useContext(FoQueryContext);
ctx.requestFocus("//main/SelectedItem", { timeout: 5000 });
```

`ctx.getParentForElement(document.activeElement)` or `ctx.getParentForElement(event.target)` returns the innermost owning parent in this root, or `undefined`. Follow `.parent` for its ancestors. Focus updates `lastFocused` and `lastFocusedElement` on the owner and its ancestors, without adding XPath leaves or changing how `requestFocus` selects targets. `parent.lastFocusedElement?.deref()` is historical: check that the element is still mounted and belongs to the intended region before using it.

### Focus history

Only the closest parent stores a visit. `ctx.history()` returns its live DOM elements, newest first. Include descendants with `ctx.history(".", true)` or restore focus with a relative expression:

```tsx
<FoQueryParent name="Chat" focus="history(., true)[1]">
  <FoQueryParent name="Messages" historyLimit={50}>
    <section>{children}</section>
  </FoQueryParent>
</FoQueryParent>
```

`ctx.requestFocus("//Chat")` now targets the most recent control in Chat, including Messages. `ctx.query("history(//Chat/Messages, false, true, 10)[2]")` returns the second newest direct Messages control, if present. Entries are weakly held, and stale entries are removed when read.

## Concurrent Mode

All components are function components using `useLayoutEffect` for tree mutations (commit phase only). No side effects during render. Safe with `<StrictMode>` and concurrent features.

## Optional iframe API

Iframe support is available from `foquery-react/iframe` so apps that do not import it do not include cross-frame messaging code.

```tsx
import { FoQueryProvider, FoQueryParent, useFoQuery } from "foquery-react";
import { FoQueryIFrameParent, FoQueryFrameProvider } from "foquery-react/iframe";

function ParentApp() {
  const iframeRef = React.useRef<HTMLIFrameElement>(null);

  return (
    <FoQueryProvider window={window} rootName="Root">
      <FoQueryParent name="message">
        <FoQueryIFrameParent
          name="CardInIframe"
          iframeRef={iframeRef}
          targetOrigin="https://card.example"
        >
          <iframe ref={iframeRef} src="https://card.example/card.html" />
        </FoQueryIFrameParent>
      </FoQueryParent>
    </FoQueryProvider>
  );
}

function FrameLeaf() {
  const ref = useFoQuery<HTMLButtonElement>(["DefaultFocusable"]);
  return <button ref={ref}>Default focus target</button>;
}

function ChildFrameApp() {
  return (
    <FoQueryFrameProvider window={window} rootName="FrameRoot" parentOrigin="https://app.example">
      <FoQueryParent name="Card">
        <FrameLeaf />
      </FoQueryParent>
    </FoQueryFrameProvider>
  );
}
```

`iframeRef` is re-read after every render of `FoQueryIFrameParent`: when the iframe element mounts later, is replaced (for example, by a `key` change), or unmounts, the iframe node is recreated or removed accordingly. A ref doesn't trigger renders, so the iframe should be rendered by a component that re-renders `FoQueryIFrameParent` when the iframe changes (for example, as its child).

The parent can focus into the iframe with `//message/CardInIframe//Card/DefaultFocusable`. Requests made inside the child frame are posted upward to the owning FoQuery app root and routed back down without exposing the parent tree to the child.

`targetOrigin` and `parentOrigin` are required. Messages from other origins are ignored. `"*"` is allowed and accepts any origin, so only use it when every document on the other side is trusted.

`frameId` is optional on both sides: `FoQueryIFrameParent` adopts the frameId announced by the document in its iframe.

When the parent app renders the child React tree into a same-origin iframe itself (one JavaScript realm for both frames), set `verifySource={false}` and the same explicit `frameId` on both `FoQueryIFrameParent` and `FoQueryFrameProvider`.
