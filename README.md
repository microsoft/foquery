# FoQuery

A library for building and querying a parallel XML tree that mirrors a UI component hierarchy. Enables XPath-based element discovery and programmatic focus management.

## Packages

| Package                                          | Description                                                           |
| ------------------------------------------------ | --------------------------------------------------------------------- |
| [`foquery`](packages/foquery/)                   | Core library — XML tree, node classes, XPath querying, focus requests |
| [`foquery-react`](packages/foquery-react/)       | React bindings — provider, parent component, leaf hook                |
| [`foquery-dom`](packages/foquery-dom/)           | Vanilla DOM bindings — imperative API with MutationObserver cleanup   |
| [`foquery-devtools`](packages/foquery-devtools/) | Chrome DevTools extension for inspecting FoQuery trees                |
| [`example`](packages/example/)                   | React example app demonstrating all features                          |

`foquery`, `foquery-react`, and `foquery-dom` support both ES modules (`import`) and CommonJS (`require`), including their optional subpaths. CommonJS Jest tests can load them without transforming FoQuery in `node_modules`.

Both formats target ES2022 and use native private fields and methods (`#`). If your runtime cannot parse this syntax, include the FoQuery packages in your transpilation step. Focus tracking also requires `WeakRef`.

## Iframe support

Iframe messaging and focus delegation live in optional `/iframe` entry points. The default packages do not load them. A pending request can start before the first iframe mounts and delegate focus when its snapshot arrives:

```ts
import { FoQueryIFrameParentNode, connectFoQueryChildFrame } from "foquery/iframe";
```

An iframe is represented as a normal parent node in the outer tree, while the iframe runs its own FoQuery root and publishes a serialized child tree upward with `postMessage`. Parent-to-child communication only sends delegated focus requests and request results; the parent tree is never sent to children.

```ts
const frameNode = new FoQueryIFrameParentNode("CardInIframe", root.root, iframe, {
  targetOrigin: "https://child.example",
});
message.appendParent(frameNode);

root.requestFocus("//content/messages/message/CardInIframe//Card/DefaultFocusable");
```

Sibling iframes and nested iframe levels are addressed as normal FoQuery path segments:

```ts
root.requestFocus("//message/SecondaryCardInIframe//Card/SecondaryFocusable");
root.requestFocus("//message/CardInIframe//NestedCardInIframe//NestedCard/DeepFocusable");
```

Inside the iframe:

```ts
const childRoot = new FoQueryRootNode(window, "FrameRoot");
connectFoQueryChildFrame(childRoot, { parentOrigin: "https://app.example" });
```

`targetOrigin` and `parentOrigin` are required. `"*"` is allowed and accepts any origin, so only use it when every document on the other side is trusted.

Child-originated `requestFocus()` calls are forwarded to the owning FoQuery app root. Public focus requests share one app-wide transaction within that root window and its iframe subtree; if a new request arrives while an iframe is reporting the final delegated focus result, FoQuery waits briefly for that result before starting the next transaction.

Local child paths are scoped through the source iframe:

```ts
// Called inside CardInIframe.
childRoot.requestFocus("//Card/DefaultFocusable");

// Coordinated by the owning FoQuery app root as:
root.requestFocus("//content/messages/message/CardInIframe//Card/DefaultFocusable");
```

Root-level paths outside the child snapshot can target the parent app or sibling frames:

```ts
// Also called inside CardInIframe.
childRoot.requestFocus("//header/SelectedItem");
childRoot.requestFocus("//content/messages/message/SecondaryCardInIframe//Card/DefaultFocusable");
```

## How it works

FoQuery maintains an XML document that mirrors your UI's logical focus structure. Parent nodes define regions, leaf nodes define focusable elements. The XML tree can be queried with XPath to find and focus elements programmatically.

```
Root
├── header
│   ├── ◆ DefaultItem (Home button)
│   └── ◆ SelectedItem (Search button)
├── sidebar
│   └── ◆ SelectedItem (Inbox)
├── content [focus=".//SelectedItem"]
│   ├── messages [focus="./thread/SelectedItem"]
│   │   ├── thread
│   │   │   └── ◆ SelectedItem (Message 1)
│   │   └── compose
│   │       └── ◆ SelectedItem (Send)
│   └── details
│       └── ◆ SelectedItem (Edit)
└── footer
    └── ◆ DefaultItem (Action)
```

Query with XPath:

```ts
root.query("//content//SelectedItem"); // all SelectedItems under content
root.query("//compose/SelectedItem"); // Send button
root.requestFocus("//content/messages/compose/SelectedItem"); // focus the Send button
```

### Focus history

Each parent remembers its 30 most recently focused distinct DOM elements by default, even without named leaves. Only the closest parent stores each visit. To include child regions, pass `true` as the second argument.

```ts
root.history("//Chat/Messages", false, true, 10); // newest 10 direct targets
root.query("history(//Chat/Messages, false, true, 10)[2]"); // second newest DOM element
root.requestFocus("history(//Chat, true)[1]"); // restore the most recent target in Chat
```

`history()` must be the outermost expression. To combine regions, use `history(//Messages | //items)`, not `history(//Messages) | history(//items)`. See [focus history](packages/foquery/README.md#focus-history) for settings, ordering, and [XPath limitations](packages/foquery/README.md#history-expression-limitations).

## Quick start

### React

```tsx
import { FoQueryProvider, FoQueryParent, useFoQuery } from "foquery-react";

function Leaf({ names, children }) {
  const ref = useFoQuery(names);
  return <button ref={ref}>{children}</button>;
}

function App() {
  return (
    <FoQueryProvider window={window} rootName="Root">
      <FoQueryParent name="main" focus="./SelectedItem">
        <Leaf names={["SelectedItem"]}>Click me</Leaf>
        <Leaf names={["DefaultItem"]}>Other</Leaf>
      </FoQueryParent>
    </FoQueryProvider>
  );
}
```

### Vanilla DOM

```ts
import { FoQueryDOMRoot } from "foquery-dom";

const domRoot = new FoQueryDOMRoot(container);
const main = domRoot.appendParent(mainEl, "main");
const leaf = main.appendLeaf(btnEl, ["SelectedItem"]);

domRoot.requestFocus("//main/SelectedItem");
```

### Core (no framework)

```ts
import { FoQueryRootNode, FoQueryParentNode, FoQueryLeafNode } from "foquery";

const rootNode = new FoQueryRootNode(window, "Root");
const main = new FoQueryParentNode("main", rootNode.root, { focus: "./SelectedItem" });
rootNode.appendParent(main);

const leaf = new FoQueryLeafNode(["SelectedItem"], rootNode.root);
main.appendLeaf(leaf, document.getElementById("btn")!);

rootNode.requestFocus("//main/SelectedItem");
```

## Development

Use Node.js 24 or newer and the pnpm version pinned in `package.json`.
TypeScript stays on 6.0 until typescript-eslint supports TypeScript 7.
The lockfile uses the configured registry (public npm by default). To use a mirror, put `registry=<mirror URL>` in the ignored root `.npmrc`.

```sh
corepack enable
pnpm install
pnpm exec playwright install chromium
pnpm dev          # start example app
pnpm all          # format → lint → typecheck → build → test
pnpm test         # run all tests
pnpm release      # prepare a local version commit and tag (does not publish)
pnpm graph        # Nx dependency graph
```

## Releases

For each of `foquery`, `foquery-react`, and `foquery-dom`, configure an [npm trusted publisher](https://docs.npmjs.com/trusted-publishers/) for GitHub Actions: owner `microsoft`, repository `foquery`, workflow `release.yml`, environment `npm`. Allow direct `npm publish`. No npm token is needed. Restrict the GitHub `npm` environment to release tags and protect `v*` tags against unauthorized creation or changes.

1. Run `npm run release` in a clean checkout to bump all three packages and the DevTools manifest, commit, and create a local `vX.Y.Z` tag. This step needs only Node.js and Git; GitHub Actions handles installation and packaging.
2. Get the version commit onto `main`. If the change was squashed or rebased, recreate the **local** tag on the merged commit before pushing it.
3. Push just that tag with `git push origin refs/tags/vX.Y.Z`, substituting the release version.

The [release workflow](.github/workflows/release.yml) verifies the tag and versions, builds and tests the tagged commit, and publishes the three packages with npm provenance. It then creates a GitHub Release with generated notes and the DevTools ZIP. If publishing stops partway through, rerun the failed jobs: packages already published with identical contents are skipped.

## Contributing

This project welcomes contributions and suggestions. Most contributions require you to agree to a
Contributor License Agreement (CLA) declaring that you have the right to, and actually do, grant us
the rights to use your contribution. For details, visit [Contributor License Agreements](https://cla.opensource.microsoft.com).

When you submit a pull request, a CLA bot will automatically determine whether you need to provide
a CLA and decorate the PR appropriately (e.g., status check, comment). Simply follow the instructions
provided by the bot. You will only need to do this once across all repos using our CLA.

This project has adopted the [Microsoft Open Source Code of Conduct](https://opensource.microsoft.com/codeofconduct/).
For more information see the [Code of Conduct FAQ](https://opensource.microsoft.com/codeofconduct/faq/) or
contact [opencode@microsoft.com](mailto:opencode@microsoft.com) with any additional questions or comments.

## Trademarks

This project may contain trademarks or logos for projects, products, or services. Authorized use of Microsoft
trademarks or logos is subject to and must follow
[Microsoft's Trademark & Brand Guidelines](https://www.microsoft.com/legal/intellectualproperty/trademarks/usage/general).
Use of Microsoft trademarks or logos in modified versions of this project must not cause confusion or imply Microsoft sponsorship.
Any use of third-party trademarks or logos are subject to those third-party's policies.
