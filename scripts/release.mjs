#!/usr/bin/env node
/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import console from "node:console";
import process from "node:process";
import { createInterface } from "node:readline";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

const packages = [
  "packages/foquery/package.json",
  "packages/foquery-react/package.json",
  "packages/foquery-dom/package.json",
];

function readJson(path) {
  return JSON.parse(readFileSync(resolve(root, path), "utf-8"));
}

function writeJson(path, data) {
  writeFileSync(resolve(root, path), JSON.stringify(data, null, 2) + "\n");
}

function run(cmd) {
  console.log(`\n> ${cmd}`);
  execSync(cmd, { cwd: root, stdio: "inherit" });
}

function currentVersion() {
  return readJson(packages[0]).version;
}

function bumpVersion(current, bump) {
  const [major, minor, patch] = current.split(".").map(Number);
  let version = bump;
  if (bump === "patch") version = `${major}.${minor}.${patch + 1}`;
  if (bump === "minor") version = `${major}.${minor + 1}.0`;
  if (bump === "major") version = `${major + 1}.0.0`;

  const [a, b, c] = parseVersion(version);
  if ((a - major || b - minor || c - patch) <= 0) {
    throw new Error(`Version must be greater than ${current}`);
  }
  return version;
}

// The same version must work for both npm and the Chrome extension manifest.
function parseVersion(version) {
  const parts = version.split(".");
  if (
    parts.length !== 3 ||
    parts.some((part) => !/^(0|[1-9]\d*)$/.test(part) || Number(part) > 65535)
  ) {
    throw new Error(`Invalid version: ${version}`);
  }
  return parts.map(Number);
}

const manifest = "packages/foquery-devtools/src/manifest.json";

function checkTag(tag) {
  const version = currentVersion();
  parseVersion(version);
  if (tag !== `v${version}`) {
    throw new Error(`Expected tag v${version}, got ${tag}`);
  }
  for (const path of [...packages, manifest]) {
    if (readJson(path).version !== version) {
      throw new Error(`${path} must have version ${version} for ${tag}`);
    }
  }
}

function updatePackageVersions(newVersion) {
  for (const pkgPath of packages) {
    const pkg = readJson(pkgPath);
    pkg.version = newVersion;

    // Update foquery dependency in foquery-react and foquery-dom
    if (pkg.dependencies?.foquery) {
      pkg.dependencies.foquery = "workspace:^";
    }

    writeJson(pkgPath, pkg);
    console.log(`  ${pkg.name} → ${newVersion}`);
  }

  // Update devtools extension manifest
  const m = readJson(manifest);
  m.version = newVersion;
  writeJson(manifest, m);
  console.log(`  foquery-devtools manifest → ${newVersion}`);
}

async function prompt(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function main() {
  if (process.argv[2] === "--check-tag") {
    checkTag(process.argv[3]);
    return;
  }

  const current = currentVersion();
  console.log(`Current version: ${current}`);

  // Check for clean working tree
  if (execSync("git status --porcelain --untracked-files=normal", { cwd: root }).length) {
    console.error("Error: Working tree has uncommitted changes. Commit or stash them first.");
    process.exit(1);
  }

  // Ask for version bump
  const answer = await prompt("Release type (patch / minor / major) or exact version: ");

  if (!answer) {
    console.log("Aborted.");
    process.exit(0);
  }

  const newVersion = bumpVersion(current, answer);
  console.log(`\nBumping to ${newVersion}:`);
  updatePackageVersions(newVersion);

  run("pnpm install --lockfile-only");
  const releaseFiles = [...packages, manifest, "pnpm-lock.yaml"].join(" ");
  run(`pnpm exec prettier --write ${releaseFiles}`);

  const tag = `v${newVersion}`;
  checkTag(tag);
  run(`git add ${releaseFiles}`);
  run(`git commit -m "${tag}"`);
  run(`git tag ${tag}`);

  console.log(`\nPrepared ${tag} locally. Pushing the tag triggers publication to npm.`);
  console.log(`Once the tagged commit is on origin/main, run: git push origin refs/tags/${tag}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
