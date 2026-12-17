# foquery-devtools

Chrome DevTools extension for inspecting FoQuery trees.

## Features

- **Live tree view** — polls the inspected page every second, renders the FoQuery tree with parent/leaf distinction and lastFocused timestamps
- **XPath query bar** — evaluates FoQuery selectors as you type, including `history(//Row)[1]`. History returns DOM elements, which count toward results and appear in diagnostics but are not logical tree nodes. Press Enter to trigger Focus.
- **Context-bound queries** — click a parent node to evaluate queries and Focus relative to it (e.g., `..` from a child to query its parent). Imported iframe parents use the inspected page's logical tree, not the frame's private DOM history. If the runtime lacks remote context support, those parents are not selectable.
- **Focus button** — calls `requestFocus(xpath)` on the inspected page, shows diagnostics timeline
- **Diagnostics timeline** — unified event log showing progressive matches, check callback states, and resolution with elapsed times and cancel reasons
- **Active request tracking** — shows status of the current request even if triggered by the app (not the devtools)
- **Parent inspector** — click a parent to see its `focus`, `arbiter`, and `lastFocused` properties. Auto-updates on tree refresh. Clears when the selected node is removed.
- **Element interaction** — hover leaves to highlight on page, click to reveal in Elements panel
- **Active element display** — shows the current `document.activeElement` at the bottom

## Setup

1. Build the extension:

   ```sh
   pnpm exec nx run foquery-devtools:build
   ```

2. Load in Chrome/Edge:
   - Go to `chrome://extensions`
   - Enable "Developer mode"
   - Click "Load unpacked"
   - Select `packages/foquery-devtools/dist/`

3. Open DevTools on a page with FoQuery — the "FoQuery" panel appears in the tab bar.

## Requirements

Use the development build of FoQuery. The inspected page must create a `FoQueryRootNode` with `devtools: true` (or a custom global name):

```ts
// Core
const rootNode = new FoQueryRootNode(window, "Root", { devtools: true });

// React
<FoQueryProvider window={window} rootName="Root" devtools>

// Exposes window.__FOQUERY_ROOT__
```

### Upgrading to bridge v2

Upgrade the runtime and extension together. Rebuild and reload unpacked extensions in `chrome://extensions`, then reopen DevTools and reload the app and its frames. Older extensions expect `element.deref()` and `foQueryParentInst`; they cannot reliably inspect leaves or focus a selected parent on the history runtime. Bridge v2 uses the `element` getter and `query()` / `requestFocus()` on the selected node. An incompatible bridge disables the panel instead of issuing requests against the wrong API.

For cross-origin Inspect, each participating frame must use the development iframe entry point. Chrome selects the evaluation context by frame URL, so use distinct iframe `src` URLs matching the loaded documents. If Chrome cannot identify the owning connection (for example after a redirect or with duplicate URLs), Inspect does nothing rather than selecting another frame's element. Hover and query matches are scoped to the owning iframe parent even if frame IDs repeat.

## Build

The extension is built with `tsc` + static asset copy (no bundler). Output goes to `dist/` with:

- `manifest.json` — Chrome MV3 manifest
- `devtools.html/js` — creates the panel
- `panel.html/js/css` — panel UI
- `expressions.js` — shared expression generators (imported by panel.js)
- `icon.svg` — panel tab icon
