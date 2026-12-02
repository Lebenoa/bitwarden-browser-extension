#!/usr/bin/env node
/**
 * Keeps the fork limited to the browser extension.
 *
 * Deletes the non-browser apps and license tree, trims CI workflows to the
 * browser scope, and removes every build, test and workspace reference that
 * points at the removed code. Idempotent: running it after each upstream
 * merge removes the files upstream reintroduced.
 *
 * Usage: node scripts/fork/prune-non-browser.mjs [--dry-run]
 */
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DRY_RUN = process.argv.includes("--dry-run");

/** Directories removed wholesale. */
const REMOVED_DIRS = [
  "apps/cli",
  "apps/desktop",
  "apps/web",
  "bitwarden_license",
  "e2e/tests/web",
  "e2e/tests/desktop",
  "e2e/src/web",
  "e2e/src/desktop",
];

/** Single files removed wholesale. */
const REMOVED_FILES = ["e2e/playwright.web.config.ts", "e2e/playwright.desktop.config.ts"];

/** Workflows kept; everything else under .github/workflows is removed. */
const KEPT_WORKFLOWS = ["lint.yml", "test.yml"];

/** Prefixes used to detect references to removed code. */
const REMOVED_APP_PREFIXES = ["apps/cli", "apps/desktop", "apps/web", "bitwarden_license"];
const REMOVED_WORKSPACES = [
  "@bitwarden/cli",
  "@bitwarden/desktop",
  "@bitwarden/desktop-native",
  "@bitwarden/web-vault",
  "@bitwarden/bit-",
];
const REMOVED_E2E_SCRIPTS = [
  "test:web",
  "test:desktop",
  "test:shared",
  "test:e2e:web",
  "test:e2e:desktop",
  "test:e2e:shared",
  "test:e2e:all",
];

const removed = [];
const rewritten = [];

/** Normalizes a repo-relative path for prefix comparison. */
function normalize(value) {
  return String(value).replace(/^\.\//, "").replace(/\/+$/, "");
}

/** Reports whether a repo-relative path lives under removed code. */
function pointsAtRemovedCode(value) {
  if (typeof value !== "string" || value === "") return false;
  const path = normalize(value);
  if (path.startsWith("node_modules/")) return false;
  return REMOVED_APP_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`),
  );
}

/** Reports whether a package name belongs to a removed workspace. */
function isRemovedWorkspace(value) {
  if (typeof value !== "string") return false;
  return REMOVED_WORKSPACES.some((prefix) =>
    prefix.endsWith("-") ? value.startsWith(prefix) : value === prefix || value.startsWith(`${prefix}/`),
  );
}

/** Reports whether a script command depends on removed code. */
function scriptTouchesRemovedCode(command) {
  if (typeof command !== "string") return false;
  if (REMOVED_APP_PREFIXES.some((prefix) => command.includes(prefix))) return true;
  if (REMOVED_E2E_SCRIPTS.some((name) => command.includes(name))) return true;
  return REMOVED_WORKSPACES.some((prefix) => {
    const pattern = prefix.endsWith("-") ? prefix : `${prefix}(?![\\w-])`;
    return new RegExp(pattern).test(command);
  });
}

/** Deletes a repo-relative path when present. */
function removePath(relativePath) {
  const absolute = join(ROOT, relativePath);
  if (!existsSync(absolute)) return false;
  removed.push(relativePath);
  if (!DRY_RUN) rmSync(absolute, { recursive: true, force: true });
  return true;
}

/** Reads and parses a JSON file from the repo root. */
function readJson(relativePath) {
  return JSON.parse(readFileSync(join(ROOT, relativePath), "utf8"));
}

/** Serializes JSON in the repository's two-space style with a trailing newline. */
function writeJson(relativePath, value) {
  rewritten.push(relativePath);
  if (!DRY_RUN) writeFileSync(join(ROOT, relativePath), `${JSON.stringify(value, null, 2)}\n`);
}

// 1. Trees and files.
for (const directory of REMOVED_DIRS) removePath(directory);
for (const file of REMOVED_FILES) removePath(file);

// 2. CI workflows outside the browser scope.
const workflowsDirectory = join(ROOT, ".github/workflows");
if (existsSync(workflowsDirectory)) {
  for (const entry of readdirSync(workflowsDirectory)) {
    if (!/\.ya?ml$/.test(entry)) continue;
    if (KEPT_WORKFLOWS.includes(entry)) continue;
    removePath(`.github/workflows/${entry}`);
  }
}

// 3. Angular projects.
const angularPath = "angular.json";
if (existsSync(join(ROOT, angularPath))) {
  const angular = readJson(angularPath);
  let changed = false;
  for (const [name, project] of Object.entries(angular.projects ?? {})) {
    if (
      pointsAtRemovedCode(project?.root) ||
      pointsAtRemovedCode(project?.sourceRoot) ||
      pointsAtRemovedCode(project?.architect?.build?.options?.main)
    ) {
      delete angular.projects[name];
      rewritten.push(`angular.json:${name}`);
      changed = true;
    }
  }
  if (changed) writeJson(angularPath, angular);
}

// 4. Jest projects (text edit keeps the existing comment layout).
const jestPath = "jest.config.js";
if (existsSync(join(ROOT, jestPath))) {
  const source = readFileSync(join(ROOT, jestPath), "utf8");
  const kept = source
    .split("\n")
    .filter((line) => {
      const match = line.match(/<rootDir>\/([^"']+)\/jest\.config\.js/);
      return !(match && pointsAtRemovedCode(match[1]));
    })
    .join("\n");
  if (kept !== source) {
    rewritten.push("jest.config.js");
    if (!DRY_RUN) writeFileSync(join(ROOT, jestPath), kept);
  }
}

// 5. tsconfig path aliases and project references.
for (const tsconfigPath of ["tsconfig.base.json", "tsconfig.json"]) {
  if (!existsSync(join(ROOT, tsconfigPath))) continue;
  const tsconfig = readJson(tsconfigPath);
  let changed = false;
  const paths = tsconfig.compilerOptions?.paths ?? {};
  for (const [alias, targets] of Object.entries(paths)) {
    const list = Array.isArray(targets) ? targets : [targets];
    if (list.some((target) => pointsAtRemovedCode(target)) || isRemovedWorkspace(alias)) {
      delete paths[alias];
      rewritten.push(`${tsconfigPath}:paths.${alias}`);
      changed = true;
    }
  }
  if (Array.isArray(tsconfig.references)) {
    const kept = tsconfig.references.filter((reference) => !pointsAtRemovedCode(reference?.path));
    if (kept.length !== tsconfig.references.length) {
      tsconfig.references = kept;
      rewritten.push(`${tsconfigPath}:references`);
      changed = true;
    }
  }
  if (changed && !DRY_RUN) writeFileSync(join(ROOT, tsconfigPath), `${JSON.stringify(tsconfig, null, 2)}\n`);
  else if (changed) rewritten.push(tsconfigPath);
}

// 6. Root package.json: workspaces and scripts.
const packagePath = "package.json";
if (existsSync(join(ROOT, packagePath))) {
  const manifest = readJson(packagePath);
  let changed = false;
  if (Array.isArray(manifest.workspaces)) {
    const kept = manifest.workspaces.filter((entry) => !pointsAtRemovedCode(entry));
    if (kept.length !== manifest.workspaces.length) {
      manifest.workspaces = kept;
      rewritten.push("package.json:workspaces");
      changed = true;
    }
  }
  for (const [name, command] of Object.entries(manifest.scripts ?? {})) {
    if (scriptTouchesRemovedCode(command)) {
      delete manifest.scripts[name];
      rewritten.push(`package.json:scripts.${name}`);
      changed = true;
    }
  }
  if (changed) writeJson(packagePath, manifest);
}

// 7. e2e package scripts for other clients.
const e2ePackagePath = "e2e/package.json";
if (existsSync(join(ROOT, e2ePackagePath))) {
  const manifest = readJson(e2ePackagePath);
  let changed = false;
  for (const [name, command] of Object.entries(manifest.scripts ?? {})) {
    if (scriptTouchesRemovedCode(command) || REMOVED_E2E_SCRIPTS.includes(name)) {
      delete manifest.scripts[name];
      rewritten.push(`e2e/package.json:scripts.${name}`);
      changed = true;
    }
  }
  if (changed) writeJson(e2ePackagePath, manifest);
}

const summary = [
  `prune${DRY_RUN ? " (dry run)" : ""}: removed ${removed.length} paths, rewrote ${rewritten.length} references`,
  ...removed.map((path) => `  - ${path}`),
  ...rewritten.map((path) => `  ~ ${path}`),
].join("\n");
console.log(summary);
