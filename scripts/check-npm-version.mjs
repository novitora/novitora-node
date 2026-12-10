#!/usr/bin/env node
// Usage: node scripts/check-npm-version.mjs
// Fails unless the npm on PATH is 11.5.1 or later, the first npm that publishes through trusted publishing
// (OIDC). The release workflow runs it before publishing so an older npm fails loudly instead of quietly
// falling back to a token.
import { execFileSync } from "node:child_process";

const version = execFileSync("npm", ["--version"], { encoding: "utf8" }).trim();
const [major, minor, patch] = version.split(".").map(Number);
const ok = major > 11 || (major === 11 && (minor > 5 || (minor === 5 && patch >= 1)));
if (!ok) {
  console.error(`check-npm-version: npm ${version} is older than 11.5.1, which trusted publishing needs`);
  process.exit(1);
}
console.log(`check-npm-version: npm ${version}`);
