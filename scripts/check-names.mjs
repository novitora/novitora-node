#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).

// Usage: node scripts/check-names.mjs [ref]
//   Compares the public names of this library with those of the last release: names.json, what the entries export, and
//   the tools and their batches with their fields. A name that is gone breaks somebody's code, so it needs a new first number (a commit
//   with a line "BREAKING CHANGE: …"). `ref` is another commit or tag to compare with. Needs `npm run build` first.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const git = (...args) =>
  execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const at = (ref, path) => {
  try {
    return git("show", `${ref}:${path}`);
  } catch {
    return undefined;
  }
};
const lastTag = () => {
  try {
    return git("describe", "--tags", "--abbrev=0", "--match", "v*");
  } catch {
    return undefined;
  }
};

const namesOf = (read) => {
  const table = JSON.parse(read("names.json"));
  const names = [
    ...table.helpers,
    ...table.options.map((one) => `option ${one}`),
    ...(table.events ?? []).map((one) => `event ${one}`),
    ...Object.values(table.calls).filter(Boolean),
  ];
  for (const file of ["src/index.ts", "src/page.ts", "src/node.ts", "src/webhook-handlers.ts"]) {
    for (const [, list] of (read(file) ?? "").matchAll(/export (?:type )?\{([^}]*)\}/g))
      names.push(
        ...list
          .split(",")
          .map((one) =>
            one
              .trim()
              .split(/\s+as\s+/)
              .pop(),
          )
          .filter(Boolean),
      );
    for (const [, one] of (read(file) ?? "").matchAll(/^export const (\w+)/gm)) names.push(one);
  }
  const spec = JSON.parse(read("openapi/openapi.json"));
  for (const [path, { post }] of Object.entries(spec.paths)) {
    if (!post || !/^\/v1\/(tools|batches)\/[a-z0-9-]+$/.test(path)) continue;
    const schema = post.requestBody.content["application/json"].schema.$ref.split("/").pop();
    for (const field of Object.keys(spec.components.schemas[schema].properties))
      names.push(`${path.replace(/^\/v1\/(tools\/)?/, "")} ${field}`);
  }
  return new Set(names);
};

const ref = process.argv[2] ?? lastTag();
if (!ref || at(ref, "names.json") === undefined) {
  console.log(`check-names: ${ref ?? "no release"} has no names.json, so there is nothing to compare with`);
  process.exit(0);
}
const now = namesOf((path) => readFileSync(path, "utf8"));
const before = namesOf((path) => at(ref, path));
const gone = [...before].filter((name) => !now.has(name));
const added = [...now].filter((name) => !before.has(name));
if (added.length) console.log(`check-names: new since ${ref}: ${added.join(", ")}`);
if (gone.length) {
  // As the release reads it: only at the beginning of a line, and with a colon.
  const breaking = /^(\w*(\(.*\))?!: |(\* +)?BREAKING[ -]CHANGE:)/m.test(git("log", "--format=%B", `${ref}..HEAD`));
  console.error(`check-names: gone since ${ref}: ${gone.join(", ")}`);
  if (!breaking) process.exit(1);
}
console.log(`check-names: ${now.size} names, ${gone.length} gone since ${ref}`);
