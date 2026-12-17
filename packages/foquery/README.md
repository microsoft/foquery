# foquery

Core library for building and querying a parallel XML tree. Framework-agnostic — use `foquery-react` or `foquery-dom` for framework bindings.

The ESM and CommonJS builds target ES2022 and use native private fields and methods (`#`). Older runtimes need transpilation and support for `WeakRef`.

## Concepts

- **RootNode** — creates the XML document and root element. Requires a `window` reference (no global access). Provides `subscribe`, `notify`, `query`, and `requestFocus`.
- **ParentNode** — named container in the tree. Can have `focus` (string xpath for sub-query resolution) and `arbiter` (resolves multiple candidates).
- **LeafNode** — focusable endpoint. Its read-only `element` getter returns the registered `HTMLElement` or `undefined` after removal or garbage collection. FoQuery holds the element weakly and tracks `lastFocused` timestamps via `focusin` events. Optional synchronous `focus` function to override default `element.focus()`.
- **FoQueryRequest** — XPath-based focus request with progressive matching, check callback polling, diagnostics, timeout, and single-active-request enforcement.

## API

```ts
import { FoQueryRootNode, FoQueryParentNode, FoQueryLeafNode, FoQueryRequest } from "foquery";
import type { Types } from "foquery";

// Create tree — window is required (no global document/window usage)
const rootNode = new FoQueryRootNode(window, "Root");
const header = new FoQueryParentNode("header", rootNode.root);
rootNode.appendParent(header);

const leaf = new FoQueryLeafNode(["SelectedItem"], rootNode.root);
header.appendLeaf(leaf, document.getElementById("btn")!);

// Query
const [item] = rootNode.query("//header/SelectedItem"); // Types.FoQueryXmlElement[]
const button = item?.foQueryLeafNode?.element; // HTMLElement | undefined

// Focus
rootNode.requestFocus("//header/SelectedItem", { timeout: 5000 });

// A queried parent supports the same relative operations as header.
const parent = rootNode.query("//header")[0]?.foQueryParentNode;
parent?.query("./SelectedItem");
parent?.history();
parent?.requestFocus("./SelectedItem");
```

Relative XPaths are evaluated from the node's XML element: `rootNode.query("header")` and `rootNode.requestFocus("header/SelectedItem")` both start at the root element. Names must be valid XML names; constructors and `rename()` throw on an invalid name without changing the tree.

`query()` filters out leaf matches whose DOM elements have been collected or disconnected. A still-registered leaf becomes visible again when its element reconnects. This filtering happens after native XPath evaluation, so positional predicates refer to the XML tree. `history()` prunes invalid visits before applying its limit or index.

Create parents and leaves with the root they will be attached to. Attaching a node to another root or creating a cycle throws without changing the tree.

`const unbind = header.bindRegion(container)` associates a DOM container with a parent. Call `unbind()` when the container unmounts. `rootNode.getParentForElement(document.activeElement)` resolves the innermost parent of a bound region or registered leaf. Focus in a region updates the parent and its ancestors' `lastFocused` timestamps and `lastFocusedElement` weak references, even when the target is not a leaf.

Leaf constructors and `rename()` accept readonly arrays (including `as const` tuples). Names are copied and deduplicated. Registering an already-focused element, including one inside a shadow root, sets `lastFocused` immediately.

`rootNode.dispose()` stops region and leaf focus listeners and cancels outstanding requests belonging to that root, including queued requests and requests made on its parents. It doesn't remove registrations or clear history. Unbind regions and remove nodes when unmounting; dispose iframe connections separately. Other roots in the same window are unaffected.

Requests can start before a parent mounts. They cannot focus its subtree while the parent is detached. A registered leaf must be connected to the root's host document before checks or custom focus callbacks run. A live alternative takes precedence over a detached registration; otherwise the request can wait for reconnection.

Tree subscribers are isolated from each other: an exception thrown by one is reported via `window.reportError()` and doesn't stop the other subscribers or the tree change that triggered it. Re-registering a subscriber or check from its own callback doesn't invoke it twice in the same pass.

If a callback throws during matching or polling, FoQuery reports the error via `window.reportError()` once per callback per request. A throwing check counts as failing, a throwing `arbiter` falls back to the most recently focused candidate, and a throwing leaf `focus` callback falls back to `element.focus()`. If the element's own `focus()` throws, polling retries it. A callback that changes the tree schedules a fresh match instead of recursively calling itself.

## Focus history

Each focus visit belongs only to the closest FoQuery parent. Ancestors still receive the `lastFocused` timestamp. History stores weak references, not extra XML nodes. Reading it returns live DOM elements and prunes collected elements, detached elements, and elements that no longer belong to their recorded parent.

```ts
const root = new FoQueryRootNode(window, "Root", { historyLimit: 30 });
const chat = new FoQueryParentNode("Chat", root.root, {
  historyLimit: 50,
  allowHistoryDuplicates: true,
  focus: "history(., true)[1]",
});
root.appendParent(chat);

chat.history(); // direct visits to Chat
root.history("//Chat/Messages", false, true, 10); // up to 10 DOM elements
root.query("history(//Chat/Messages, false, true, 10)[2]"); // second newest, if present
root.requestFocus("//Chat"); // use Chat's relative history expression
```

`historyLimit` sets the number of entries **per parent** (default `30`, `0` disables storage). By default refocusing an element moves it to the front. Set `allowHistoryDuplicates: true` to retain each visit instead. A successful request that leaves focus unchanged does not add a visit. Root settings supply defaults; individual parents can override them.

During autofocus, `history()` can show the new visit before a nested region finishes mounting. Reading it does not evict the previous visit from the outer parent. Once the nested region takes ownership, only its history includes the new visit. Removing a region does not transfer pending visits to its ancestor.

Both roots and parents expose `history(xpath = ".", includeChildren = false, descending = true, limit = Infinity)`. The first argument selects parents relative to the caller. `includeChildren` includes all descendants. Results from overlapping selections are merged in visit order, newest first (`false` for oldest first), then limited. The result limit is independent of storage capacity.

Progressive matching also works for history. For example, a pending `history(//Chat/Messages)[2]` can report `//Chat`, then `//Chat/Messages`, then `history(//Chat/Messages)` as partial matches. Only the full expression can move focus. If the chosen visit disappears while checks are pending, the request evaluates the position again. Normal user interaction still cancels a pending request. Completed diagnostics hold history targets weakly, so collected targets can disappear from a later diagnostic read.

### History expression limitations

The browser's XPath API cannot register custom functions. In `query`, `requestFocus`, and a parent's `focus` path, FoQuery recognizes **one top-level `history()` call** and passes only its first argument to the browser's XPath evaluator. The selector can use predicates, functions, and unions to select parents.

```xpath
history(//Messages[@lastFocused] | //items, false, true, 10)[2]
```

This merges the selected parents' direct histories, keeps the ten newest visits, then selects the second. The arguments after the selector are optional. Use `true` or `false` (also `true()` or `false()`) for the flags and a nonnegative integer for the limit.

- **Combine selectors, not calls.** Use `history(//Messages | //items)` instead of `history(//Messages) | history(//items)`.
- **Keep `history()` outside predicates and other functions.** `//Chat[history(./Messages)]` and `count(history(//Messages))` are unsupported.
- **Only one one-based integer index can follow the call.** `history(//Messages)[2]` works, but `history(//Messages)[position() < 3]` does not. To get the first two results, use `history(//Messages, false, true, 2)`.

Unlike ordinary XPath queries, history queries return DOM elements, not XML nodes. For further filtering, use the array returned by `.history()`. History is local to the root and is not serialized into iframe snapshots.

## Optional iframe API

Iframe support lives in `foquery/iframe` and is not imported by the default `foquery` entrypoint.

```ts
import { FoQueryRootNode, FoQueryParentNode, FoQueryLeafNode } from "foquery";
import { FoQueryIFrameParentNode, connectFoQueryChildFrame } from "foquery/iframe";
```

### Parent window

Use `FoQueryIFrameParentNode` when a logical FoQuery parent is backed by an `HTMLIFrameElement`.

```ts
const rootNode = new FoQueryRootNode(window, "Root");
const content = new FoQueryParentNode("content", rootNode.root);
const message = new FoQueryParentNode("message", rootNode.root);
const cardFrame = new FoQueryIFrameParentNode("CardInIframe", rootNode.root, iframe, {
  targetOrigin: "https://card.example",
});

rootNode.appendParent(content);
content.appendParent(message);
message.appendParent(cardFrame);

rootNode.requestFocus("//content/message/CardInIframe//Card/DefaultFocusable");
```

The iframe node receives serialized child tree snapshots through `postMessage` and imports them under its XML element. Queries can return local `Types.FoQueryXmlElement` objects and remote iframe-backed XML elements in the same result array.

Disconnected registrations keep their positions in the snapshot but aren't focus candidates. The child watches DOM attachment and rechecks unavailable targets, including controls inserted into a previously unobserved shadow root.

When `frameId` is omitted, the node adopts the frameId announced by the document loaded in its iframe (messages whose `source` is `iframe.contentWindow`), so several iframes work without coordinating ids. Generated default frameIds include a random part, so they don't repeat across child documents. If the iframe loads a document with a different frameId, the old snapshot is dropped and pending requests are re-delegated to the new document. With `verifySource: false` the sender can't be identified, so pass the same explicit `frameId` to both sides.

`remove()` detaches the node and stops listening; appending it again reconnects and asks the child for a fresh snapshot. `dispose()` disconnects permanently.

### Child iframe

Inside the iframe, create a normal FoQuery root and connect it to its parent:

```ts
const childRoot = new FoQueryRootNode(window, "FrameRoot");
connectFoQueryChildFrame(childRoot, { parentOrigin: "https://app.example" });

const card = new FoQueryParentNode("Card", childRoot.root);
childRoot.appendParent(card);
card.appendLeaf(new FoQueryLeafNode(["DefaultFocusable"], childRoot.root), button);
```

The child posts its current tree upward whenever it changes (synchronous bursts of changes are coalesced into one message), after focus moves inside it (so the parent ranks its candidates by fresh `lastFocused` values), and whenever the parent node asks for it. Child-originated `requestFocus()` calls are forwarded upward to the owning FoQuery app root so it can preserve single-active-request behavior within that root window and its iframe subtree while routing through nested iframe boundaries. Only requests made on the child root are forwarded; `requestFocus()` on a parent node inside the child (relative to it) runs in the child window and is coordinated with app-wide requests only through focus events (a request that sees focus move elsewhere is canceled). Children never receive the parent tree. A forwarded request's `timeout` is also enforced in the child, so it settles as `TimedOut` even if the parent never answers. When the page isn't embedded (`window.parent === window`), requests run locally and nothing is posted.

Disposing the child connection cancels outstanding forwarded requests in the parent, sends an empty tree and answers pending delegations as `Canceled`. Calls through the disposed connection return `Canceled`; the child root itself resumes local operation.

Origins are required: `targetOrigin` on the parent side and `parentOrigin` on the child side. Messages from other origins are ignored and messages are only posted to that origin. `"*"` is allowed and accepts any origin, so only use it when every document on the other side is trusted.

The child only accepts messages whose `source` is `window.parent`. If the parent frame's code drives the iframe from its own JavaScript realm (for example, rendering into a same-origin iframe), pass `verifySource: false` to both `connectFoQueryChildFrame()` and the parent `FoQueryIFrameParentNode`.

When a child frame requests focus, FoQuery scopes each branch of an XPath union separately, including inside groups such as `(//Item | //Default)[1]`. A path starting with the child root or `/*` maps that root to the iframe element. A `//Name` path searches inside the iframe if its snapshot contains `Name` or the snapshot is still empty.

```ts
// Child query with a descendant search:
childRoot.requestFocus("//Card/DefaultFocusable");
// Coordinated as:
rootNode.requestFocus("/Root/content/message/CardInIframe//Card/DefaultFocusable");

// Child query with direct steps:
childRoot.requestFocus("/FrameRoot/Card/DefaultFocusable");
// Coordinated as:
rootNode.requestFocus("/Root/content/message/CardInIframe/Card/DefaultFocusable");
```

The iframe's own path is absolute and gets position predicates for same-named siblings (`/Root/Frame[2]//...`). The path the parent delegates to a child selects the chosen remote element in the snapshot (`/*/Card/Item[2]`). The child also checks the registration's identity: if a different item moves into that position, the parent must select it again. If an ancestor check fails on a later match, the parent withdraws the outstanding delegation.

For a child `history()` request the parent coordinates access to the requesting frame, not its sibling position. The child evaluates the history expression locally, so removing an earlier sibling doesn't redirect or invalidate the restore.

Absolute paths outside the child snapshot are forwarded unchanged, which lets a child request focus in the parent app or a sibling iframe without seeing the parent tree:

```ts
// Called inside CardInIframe. `header` and `SecondaryCardInIframe` are not in
// CardInIframe's child snapshot, so these paths are treated as root-level paths.
childRoot.requestFocus("//header/SelectedItem");
childRoot.requestFocus("//content/message/SecondaryCardInIframe//Card/DefaultFocusable");
```

### Message protocol

Iframe messages use a versioned FoQuery namespace and are ignored when the namespace, version, source window, or configured origin does not match. The protocol includes `child-ready`, `tree-state`, `request-tree-state`, `request-focus`, `delegate-focus`, `focus-result`, and `cancel-focus` messages. The parent sends `request-tree-state` when it connects; the child answers with its `tree-state` whatever frameId the request carries. An invalid snapshot does not replace the last valid tree or its frameId.

Canceling or timing out a forwarded request sends `cancel-focus`. Return delegations carry the originating request ID so the child rejects them if that request has already ended. Clicks and focus changes in the requesting document can cancel it even before the parent delegates focus. When a new request supersedes a delegated request, the parent sends cancellation immediately and waits briefly for `focus-result` before handing off.

Disconnecting the parent node cancels outstanding child requests and replies to the child. A `child-ready` from a reloaded iframe discards the previous snapshot and cancels the previous document's requests without sending their results to the new document, even when the frameId stays the same.

A delegated request that the child cancels because the user clicked or moved focus inside the iframe cancels the parent request with the same reason (`focus-result` carries `cancelReason`) instead of retrying. While a request is delegated, focus moving into the delegated iframe is expected; focus moving to any other element, including another candidate iframe, cancels the request. A frame target that answers with no focus candidates is not delegated to again until that frame sends a new tree; other candidates are tried meanwhile.

## Focus request features

- **Progressive matching** — full paths are checked synchronously on every tree change. When there's no winner, diagnostics check simplified paths (predicates stripped, then path steps removed) once per 25ms batch.
- **Check callbacks** — register validation functions on root, parent, or leaf nodes. A candidate must pass all applicable checks (leaf's own + all ancestor parents + root) before being focused. If checks fail, the request polls at 50ms intervals until a candidate passes or the request is canceled/timed out. When polling, the arbiter's choice is tried first.
- **Focus verification** — a request succeeds only once focus actually lands on the leaf element (or inside it). A candidate that can't take focus (hidden, disabled, detached, not focusable) is treated like one failing its checks: other candidates are tried and polling retries it until the request times out. A leaf `focus()` callback that returns `true` is trusted to have moved focus.
- **Diagnostics** — `request.diagnostics` exposes a unified `events` timeline with all progressive matches, check states, and resolution events. Also exposes `matchedElements`, `candidates`, `winner` (the candidate that received focus), and `cancelReason`.
- **Cancel reasons** — canceled requests include a reason: `superseded` (new request replaced it), `user-click` (mousedown on page), `focus-moved` (focusin on another element), or `api` (explicit `cancel()` call).
- **lastFocused sorting** — candidates are sorted by most recent focus before picking a winner or passing them to an arbiter. Local focus changes in the same millisecond retain their event order.
- **Arbiter** — parent-level and root-level functions receive a copy of the ranked candidates. Return one of those elements. If the result isn't a current candidate, FoQuery uses the first ranked candidate. A parent sends its preferred candidate to the next level of arbitration and keeps the alternatives for polling if the winner cannot take focus.
- **Single active request** — public `requestFocus` calls share one app-wide transaction. A new request supersedes the previous one; if the previous request has already delegated final focus into an iframe, the next request waits briefly for the iframe result so the previous transaction can resolve success or cancel cleanly before the next starts.
- **Timeout** — resolves with `TimedOut` if the full query doesn't match within the specified duration.
- **FocusOptions** — pass `{ focusOptions: { focusVisible: true } }` to control how `element.focus()` is called.
- **Cancel on interaction** — requests are automatically canceled when the user clicks or moves focus manually. Elements with `data-foquery-ignore` attribute are excluded from this behavior.

## Check callbacks

Register validation functions that must return `true` before a candidate can be focused:

```ts
// Root-level check — applies to all leaves
rootNode.registerCheck((element) => !element.closest("[aria-hidden=true]"));

// Parent-level check — applies to all leaves under this parent
parent.registerCheck((element) => element.offsetParent !== null);

// Leaf-level check — applies only to this leaf
leaf.registerCheck((element) => !element.disabled);
```

All applicable checks (leaf + ancestor parents + root) must pass. Only the winner is tried immediately. If it fails, polling tries the winner first and then the remaining candidates. A leaf matching multiple names is tried once per tick. Diagnostics record failed attempts without calling checks separately. `registerCheck()` returns an unregister function:

```ts
const unregister = parent.registerCheck(myCheck);
unregister(); // removes the check
```

## Types

All type interfaces live in `types.ts`, imported via `import type { Types } from "foquery"`:

- `Types.RootNode`, `Types.ParentNode`, `Types.LeafNode`, `Types.FoQueryXmlElement`
- `Types.Request`, `Types.RequestStatus`, `Types.RequestDiagnostics`, `Types.DiagnosticEvent`
- `Types.CheckCallback`, `Types.CancelReason`, `Types.RequestFocusOptions`

Const values live in `consts.ts`:

- `RequestStatus.Waiting`, `.Succeeded`, `.Canceled`, `.TimedOut`, `.NoCandidates`

## XPath utilities

```ts
import { splitXPathExpressions, generateXPathSimplifications } from "foquery";

splitXPathExpressions("//a | //b[@x]"); // ["//a", "//b[@x]"]
generateXPathSimplifications("//a[@x]/b[@y]"); // [["//a[@x]/b[@y]", "//a[@x]/b", "//a/b"]]
```
