/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
// Use native package resolution, not the source aliases used by Vite and TypeScript.
import assert from "node:assert/strict";
import { FoQueryParentNode } from "foquery";
import { FoQueryIFrameParentNode } from "foquery/iframe";
import "foquery/devtools";
import "foquery-dom";
import "foquery-dom/iframe";
import "foquery-react";
import "foquery-react/iframe";

assert.ok(FoQueryIFrameParentNode.prototype instanceof FoQueryParentNode);
assert.equal(
  typeof FoQueryIFrameParentNode.onImportElement,
  process.execArgv.includes("--conditions=development") ? "function" : "undefined",
);
