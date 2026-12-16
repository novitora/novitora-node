#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Usage: node scripts/check-npm-version.mjs
// Fails unless the npm on PATH meets the minimum version needed by the release workflow:
// 11.5.1 for trusted publishing (OIDC), or 11.15.0 when NPM_STAGE=1 (staged publishing).
import { execFileSync } from "node:child_process";

const version = execFileSync("npm", ["--version"], { encoding: "utf8" }).trim();
const [major, minor, patch] = version.split(".").map(Number);
const staging = process.env.NPM_STAGE === "1";
const [minMajor, minMinor, minPatch] = staging ? [11, 15, 0] : [11, 5, 1];
const ok = major > minMajor || (major === minMajor && (minor > minMinor || (minor === minMinor && patch >= minPatch)));
if (!ok) {
  const needed = `${minMajor}.${minMinor}.${minPatch}`;
  const reason = staging ? "staged publishing" : "trusted publishing";
  console.error(`check-npm-version: npm ${version} is older than ${needed}, which ${reason} needs`);
  process.exit(1);
}
console.log(`check-npm-version: npm ${version}`);
