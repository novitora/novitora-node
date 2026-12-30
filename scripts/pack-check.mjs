#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Usage: npm run build && node scripts/pack-check.mjs
//        node scripts/pack-check.mjs <tarball>
// Packs the library as npm would publish it, or takes the tarball of a release, checks the file list, then installs the tarball into an empty
// project and loads it through both `import` and `require`. Fails loudly on anything missing or extra.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const fail = (message) => {
  console.error(`pack-check: ${message}`);
  process.exit(1);
};
const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

const scratch = mkdtempSync(join(tmpdir(), "novitora-pack-"));
try {
  const given = process.argv[2] ? [resolve(process.argv[2])] : [];
  const [packed] = JSON.parse(run("npm", ["pack", "--json", "--pack-destination", scratch, ...given]));
  const files = packed.files.map((f) => f.path).sort();

  const required = [
    "LICENSE",
    "NOTICE",
    "README.md",
    "package.json",
    "dist/esm/index.js",
    "dist/esm/index.d.ts",
    "dist/esm/package.json",
    "dist/cjs/index.js",
    "dist/cjs/index.d.ts",
    "dist/cjs/package.json",
    ...["node", "node-main", "webhook-handlers"].flatMap((name) =>
      ["esm", "cjs"].flatMap((kind) => [`dist/${kind}/${name}.js`, `dist/${kind}/${name}.d.ts`]),
    ),
  ];
  for (const path of required) if (!files.includes(path)) fail(`${path} is missing from the package`);
  const stray = files.filter((path) => !/^(LICENSE|NOTICE|README\.md|package\.json|dist\/.+)$/.test(path));
  if (stray.length) fail(`files that should not ship: ${stray.join(", ")}`);
  // They would lead to the sources, which are not in the package.
  if (files.some((path) => path.endsWith(".map"))) fail("source maps are in the package");
  if (files.some((path) => /\.test\.|\/test\//.test(path))) fail("tests are in the package");

  const project = join(scratch, "project");
  run("mkdir", ["-p", project]);
  writeFileSync(join(project, "package.json"), '{ "name": "pack-check", "private": true }\n');
  run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", join(scratch, packed.filename)], project);

  const esm = run(
    "node",
    [
      "--input-type=module",
      "-e",
      'import N, { Novitora, APIError, VERSION } from "@novitora/sdk"; if (N !== Novitora || typeof APIError !== "function") process.exit(2); console.log(VERSION);',
    ],
    project,
  ).trim();
  const cjs = run(
    "node",
    [
      "-e",
      'const m = require("@novitora/sdk"); if (typeof m.Novitora !== "function" || m.default !== m.Novitora) process.exit(2); console.log(m.VERSION);',
    ],
    project,
  ).trim();
  if (esm !== packed.version || cjs !== packed.version)
    fail(`VERSION is ${esm} / ${cjs}, package is ${packed.version}`);

  for (const program of [
    [
      "--input-type=module",
      "-e",
      'import { fromPath, Novitora, save } from "@novitora/sdk/node"; if (![fromPath, Novitora, save].every((one) => typeof one === "function")) process.exit(2);',
    ],
    [
      "-e",
      'const { fromPath, Novitora, save } = require("@novitora/sdk/node"); if (![fromPath, Novitora, save].every((one) => typeof one === "function")) process.exit(2);',
    ],
    [
      "--input-type=module",
      "-e",
      'import { webhookHandler } from "@novitora/sdk/webhooks"; if (typeof webhookHandler !== "function") process.exit(2);',
    ],
    [
      "-e",
      'const { nodeWebhookHandler } = require("@novitora/sdk/webhooks"); if (typeof nodeWebhookHandler !== "function") process.exit(2);',
    ],
  ])
    run("node", program, project);

  console.log(
    `pack-check: ${packed.filename} ok, ${files.length} files, ${packed.size} bytes, loads as ESM and CommonJS`,
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
