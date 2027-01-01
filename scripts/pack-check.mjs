#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Usage: npm run build && node scripts/pack-check.mjs
//        node scripts/pack-check.mjs <tarball>
// Packs the library as npm would publish it, or takes the tarball of a release, checks the file list, then installs it
// into an empty project and loads it through both `import` and `require`. Fails loudly on anything missing, extra or too
// big. Without a tarball it also weighs what a web page loads and loads the part for OpenTelemetry. Both take packages of
// others, which the job that builds a release does not have. That tarball is tried with them in the release's "Everywhere".
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";

/** Bytes, zipped, of a page that uses the client, without `@novitora/sdk/events`. */
const MOST_FOR_A_PAGE = 15 * 1024;

const fail = (message) => {
  console.error(`pack-check: ${message}`);
  process.exit(1);
};
const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

/** Gives the bytes that a web page loads. */
const withPackagesOfOthers = async (project) => {
  // Loads only where its one package is, which the library itself never needs.
  cpSync("node_modules/@opentelemetry/api", join(project, "node_modules/@opentelemetry/api"), { recursive: true });
  const isThere = 'if (typeof openTelemetry() !== "function") process.exit(2);';
  run("node", ["--input-type=module", "-e", `import { openTelemetry } from "@novitora/sdk/otel"; ${isThere}`], project);
  run("node", ["-e", `const { openTelemetry } = require("@novitora/sdk/otel"); ${isThere}`], project);

  const { rolldown } = await import("rolldown");
  const page = join(project, "page.mjs");
  writeFileSync(
    page,
    'import { Novitora } from "@novitora/sdk"; globalThis.novitora = new Novitora({ apiKey: "x" });\n',
  );
  /** With the conditions that a place to run in looks for, as its bundler gives them. */
  const packed = async (platform, ...conditionNames) => {
    const bundle = await rolldown({ input: page, platform, resolve: { conditionNames } });
    const { output } = await bundle.generate({ minify: true });
    await bundle.close();
    return output;
  };
  const output = await packed("browser", "browser", "import");
  // A Worker's bundler looks for `browser` too, and a Worker tells how its calls ended.
  const tells = ([{ code }]) => code.includes(";end=");
  if (tells(output)) fail("a page loads what only others need");
  for (const place of ["workerd", "worker", "edge-light"])
    if (!tells(await packed("browser", place, "browser", "import"))) fail(`${place} gets what is made for web pages`);
  if (!tells(await packed("neutral", "import"))) fail("whoever names no place gets what is made for web pages");
  if (output.length !== 1) fail(`a page loads ${output.length} files instead of one`);
  // A bundler that makes one plain script, such as Rollup with `iife`, refuses a part that is fetched later.
  if (/\bimport\(/.test(output[0].code)) fail("a page would fetch a part of the library later");
  const weight = gzipSync(output[0].code, { level: 9 }).length;
  if (weight > MOST_FOR_A_PAGE) fail(`a page loads ${weight} bytes, and ${MOST_FOR_A_PAGE} is the most`);
  return weight;
};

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
    ...["page", "node", "node-main", "web-events", "otel", "webhook-handlers"].flatMap((name) =>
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

  const weight = given.length ? undefined : await withPackagesOfOthers(project);

  console.log(
    `pack-check: ${packed.filename} ok, ${files.length} files, ${packed.size} bytes, loads as ESM and CommonJS, ` +
      (weight === undefined ? "not weighed as a web page" : `${weight} bytes in a web page`),
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
