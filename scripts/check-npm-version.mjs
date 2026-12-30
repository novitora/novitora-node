#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Usage: node scripts/check-npm-version.mjs
// Fails unless the npm on PATH can put a package into npm's waiting room: 11.15.0 or newer.
import { execFileSync } from "node:child_process";

const version = execFileSync("npm", ["--version"], { encoding: "utf8" }).trim();
const [major, minor] = version.split(".").map(Number);
if (major < 11 || (major === 11 && minor < 15)) {
  console.error(`check-npm-version: npm ${version} is older than 11.15.0, which staged publishing needs`);
  process.exit(1);
}
console.log(`check-npm-version: npm ${version}`);
