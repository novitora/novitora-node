#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Usage: node scripts/build.mjs — builds dist/esm (ES modules) and dist/cjs (CommonJS) with tsc.
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

rmSync("dist", { recursive: true, force: true });
const compiler = fileURLToPath(import.meta.resolve("typescript/bin/tsc"));
const tsc = (project) => execFileSync(process.execPath, [compiler, "-p", project], { stdio: "inherit" });
tsc("tsconfig.json");
tsc("tsconfig.cjs.json");
// Each half says what kind of module it holds, whatever the package's own "type" is.
writeFileSync("dist/esm/package.json", `${JSON.stringify({ type: "module" })}\n`);
writeFileSync("dist/cjs/package.json", `${JSON.stringify({ type: "commonjs" })}\n`);
// The types of the whole API are most of the package. Tabs at the beginning of a line make them an eighth smaller.
for (const kind of ["esm", "cjs"]) {
  const types = `dist/${kind}/generated/openapi.d.ts`;
  const text = readFileSync(types, "utf8");
  writeFileSync(
    types,
    text.replace(/^(?: {4})+/gm, (space) => "\t".repeat(space.length / 4)),
  );
}
console.log("build: dist/esm and dist/cjs written");
