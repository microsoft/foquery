/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { execPath } from "node:process";
import { fileURLToPath } from "node:url";

const tsc = fileURLToPath(import.meta.resolve("typescript/bin/tsc"));
function compile(...args) {
  execFileSync(execPath, [tsc, "--project", "tsconfig.build.json", ...args], {
    stdio: "inherit",
  });
}

compile();
compile(
  "--module",
  "commonjs",
  "--outDir",
  "dist/cjs",
  "--tsBuildInfoFile",
  "dist/tsconfig.cjs.tsbuildinfo",
  "--importHelpers",
  "false",
);
// Keep relative .js specifiers intact and mark both JS and declarations as CommonJS.
writeFileSync("dist/cjs/package.json", '{"type":"commonjs"}\n');
