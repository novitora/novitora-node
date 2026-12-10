#!/usr/bin/env node
// Usage: node scripts/set-version.mjs <version> — writes the release version into package.json and
// src/version.ts before a release is built. semantic-release runs it; nothing commits the result.
import { readFileSync, writeFileSync } from "node:fs";

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version ?? "")) {
  console.error(`set-version: "${version}" is not a version`);
  process.exit(1);
}
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
pkg.version = version;
writeFileSync("package.json", `${JSON.stringify(pkg, null, 2)}\n`);
writeFileSync(
  "src/version.ts",
  `// Set by scripts/set-version.mjs when a release is built; "0.0.0-development" in the repository.\nexport const VERSION = ${JSON.stringify(version)};\n`,
);
console.log(`set-version: ${version}`);
