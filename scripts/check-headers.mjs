#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Usage:
//   node scripts/check-headers.mjs --check   fail unless every source file carries the canonical SPDX/copyright header
//   node scripts/check-headers.mjs --write   idempotently insert missing headers into authored source files
//
// Reads the canonical header lines from notices/ownership-notice.json. Never edits src/generated/ directly;
// regenerate generated files with `npm run generate`.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const manifestPath = path.join(root, "notices/ownership-notice.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const spdx = manifest.notice?.spdxLicense;
const headerLines = manifest.notice?.sourceHeaderLines;

if (typeof spdx !== "string" || !Array.isArray(headerLines) || headerLines.length === 0) {
  console.error("check-headers: notices/ownership-notice.json is missing spdxLicense or sourceHeaderLines");
  process.exit(1);
}

const rawLines = [`SPDX-License-Identifier: ${spdx}`, ...headerLines];
const GENERATED_PREFIX = "src/generated/";
const IGNORE_DIRS = new Set(["node_modules", "dist", "coverage", ".git", ".release", "release"]);

const TARGET_DIRS = [
  { dir: "src", extensions: [".ts"] },
  { dir: "scripts", extensions: [".mjs", ".sh"] },
  { dir: "test", extensions: [".ts"] },
];
const ROOT_FILES = ["vitest.config.ts", "vitest.live.config.ts"];

function collectFiles() {
  const files = [];
  const walk = (dir, extensions) => {
    for (const entry of readdirSync(dir)) {
      if (IGNORE_DIRS.has(entry)) continue;
      const full = path.join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full, extensions);
      } else if (extensions.some((ext) => entry.endsWith(ext))) {
        files.push(path.relative(root, full).split(path.sep).join("/"));
      }
    }
  };
  for (const target of TARGET_DIRS) {
    const abs = path.join(root, target.dir);
    if (existsSync(abs)) walk(abs, target.extensions);
  }
  for (const rel of ROOT_FILES) {
    if (existsSync(path.join(root, rel))) files.push(rel);
  }
  return files.sort();
}

function commentPrefixFor(relPath) {
  if (relPath.endsWith(".sh")) return "# ";
  return "// ";
}

function expectedBlock(relPath) {
  const prefix = commentPrefixFor(relPath);
  return rawLines.map((line) => `${prefix}${line}`).join("\n");
}

function hasHeaderAtTop(content, block) {
  const normalized = content.replace(/\r\n/g, "\n");
  if (normalized.startsWith("#!")) {
    const nl = normalized.indexOf("\n");
    const rest = nl === -1 ? "" : normalized.slice(nl + 1);
    return rest.startsWith(`${block}\n`) || rest === block;
  }
  return normalized.startsWith(`${block}\n`) || normalized === block;
}

function stripExistingHeader(rest, prefix) {
  const spdxPrefix = `${prefix}SPDX-License-Identifier:`;
  if (!rest.startsWith(spdxPrefix)) return rest;
  const lines = rest.split("\n");
  let idx = 1;
  while (
    idx < lines.length &&
    (lines[idx].startsWith(`${prefix}Copyright (c) `) || lines[idx].startsWith(`${prefix}MIT applies to `))
  ) {
    idx += 1;
  }
  return lines.slice(idx).join("\n");
}

function insertHeader(content, block, relPath) {
  const prefix = commentPrefixFor(relPath);
  const normalized = content.replace(/\r\n/g, "\n");
  if (normalized.startsWith("#!")) {
    const nl = normalized.indexOf("\n");
    if (nl === -1) return `${normalized}\n${block}\n`;
    const shebang = normalized.slice(0, nl + 1);
    const rest = stripExistingHeader(normalized.slice(nl + 1), prefix);
    return `${shebang}${block}\n${rest}`;
  }
  const rest = stripExistingHeader(normalized, prefix);
  return `${block}\n${rest}`;
}

const args = new Set(process.argv.slice(2));
const writeMode = args.has("--write");
const files = collectFiles();
const missing = [];
const updated = [];
const skippedGenerated = [];

for (const rel of files) {
  const abs = path.join(root, rel);
  const content = readFileSync(abs, "utf8");
  const block = expectedBlock(rel);
  if (hasHeaderAtTop(content, block)) continue;
  if (writeMode) {
    if (rel.startsWith(GENERATED_PREFIX)) {
      skippedGenerated.push(rel);
      continue;
    }
    writeFileSync(abs, insertHeader(content, block, rel), "utf8");
    updated.push(rel);
  } else {
    missing.push(rel);
  }
}

if (writeMode) {
  console.log(`check-headers: updated ${updated.length} file(s) (${files.length} checked)`);
  if (skippedGenerated.length > 0) {
    console.log(
      `check-headers: skipped generated file(s) (${skippedGenerated.join(", ")}); run \`npm run generate\` to regenerate`,
    );
  }
  process.exit(0);
}

if (missing.length > 0) {
  for (const rel of missing) {
    console.error(`ERROR: ${rel} is missing the canonical SPDX/copyright header`);
  }
  console.error("Run `node scripts/check-headers.mjs --write` (and `npm run generate` for src/generated/).");
  process.exit(1);
}

console.log(`check-headers: all ${files.length} source files carry the canonical header`);
