/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
// Use native package resolution, not the source aliases used by Vite and TypeScript.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { execArgv } from "node:process";
import { isModuleNamespaceObject } from "node:util/types";

const require = createRequire(import.meta.url);
for (const name of [
  "foquery",
  "foquery/iframe",
  "foquery/devtools",
  "foquery-dom",
  "foquery-dom/iframe",
  "foquery-react",
  "foquery-react/iframe",
]) {
  const esm = await import(name);
  const cjs = require(name);
  // Node 24 can require ESM directly, unlike CommonJS-only test runners.
  assert.ok(!isModuleNamespaceObject(cjs), `${name} must provide native CommonJS`);
  assert.deepEqual(Object.keys(cjs).sort(), Object.keys(esm).sort(), name);
}

for (const load of [(name) => import(name), require]) {
  const { FoQueryParentNode } = await load("foquery");
  const { FoQueryIFrameParentNode } = await load("foquery/iframe");
  assert.ok(FoQueryIFrameParentNode.prototype instanceof FoQueryParentNode);
  assert.equal(
    typeof FoQueryIFrameParentNode.onImportElement,
    execArgv.includes("--conditions=development") ? "function" : "undefined",
  );
}
