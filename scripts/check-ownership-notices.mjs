#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Usage:
//   node scripts/check-ownership-notices.mjs --verify-vendored notices/ownership-notice.json --repo-dir . --checks notices/surface-checks.json
//
// Verifies the vendored SDK ownership notice manifest's SHA-256 digest and confirms every registered
// repository surface still carries the required canonical ownership and licence-boundary text.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Recursively sort object keys so JSON hashing is deterministic across formatters. */
export function canonicalStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalStringify(value[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Deterministic SHA-256 hex digest of any JSON-serialisable value. */
export function computeCanonicalHash(value) {
  return createHash("sha256").update(canonicalStringify(value), "utf8").digest("hex");
}

/** Canonical digest covering both owner metadata and channel wording. */
export function computeChannelDigest(owner, notice) {
  return computeCanonicalHash({ owner, notice });
}

function resolveExpectedStrings(check, channelNotice) {
  const expected = [];
  if (Array.isArray(check.requiredSubstrings)) {
    expected.push(...check.requiredSubstrings);
  }
  if (Array.isArray(check.requiredFromChannel)) {
    for (const field of check.requiredFromChannel) {
      const val = channelNotice?.[field];
      if (typeof val === "string") {
        expected.push(val);
      } else if (Array.isArray(val)) {
        expected.push(...val.filter((item) => typeof item === "string"));
      } else {
        throw new Error(`check references missing channel field "${field}"`);
      }
    }
  }
  return expected;
}

function listFilesWithExtensions(rootDir, dirRelative, extensions, ignoreDirs = new Set()) {
  const start = path.join(rootDir, dirRelative);
  if (!existsSync(start)) return [];
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      if (ignoreDirs.has(entry)) continue;
      const full = path.join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (extensions.some((ext) => entry.endsWith(ext))) {
        found.push(full);
      }
    }
  };
  walk(start);
  return found.sort();
}

export function checkSurfaceFiles(repoDir, checks, channelNotice, surfaceId) {
  const errors = [];
  for (const check of checks ?? []) {
    const expected = resolveExpectedStrings(check, channelNotice);
    if (check.file) {
      const target = path.join(repoDir, check.file);
      if (!existsSync(target)) {
        errors.push(`${surfaceId}: missing required file ${check.file}`);
        continue;
      }
      const content = readFileSync(target, "utf8");
      for (const snippet of expected) {
        if (!content.includes(snippet)) {
          const preview = snippet.length > 80 ? `${snippet.slice(0, 77)}...` : snippet;
          errors.push(`${surfaceId}: ${check.file} is missing required notice text (${JSON.stringify(preview)})`);
        }
      }
    } else if (check.headerDir && Array.isArray(check.extensions)) {
      const ignore = new Set(check.ignoreDirs ?? ["node_modules", "dist", ".git", ".build"]);
      const files = listFilesWithExtensions(repoDir, check.headerDir, check.extensions, ignore);
      if (files.length === 0) {
        errors.push(
          `${surfaceId}: headerDir "${check.headerDir}" matched 0 files for extensions ${check.extensions.join(",")}`,
        );
        continue;
      }
      for (const file of files) {
        const head = readFileSync(file, "utf8").slice(0, 1024);
        for (const snippet of expected) {
          if (!head.includes(snippet)) {
            const rel = path.relative(repoDir, file);
            errors.push(`${surfaceId}: ${rel} is missing source copyright header line ${JSON.stringify(snippet)}`);
          }
        }
      }
    }
  }
  return errors;
}

export function verifyVendoredManifest(manifest, repoDir, checks = []) {
  const errors = [];
  if (!manifest || typeof manifest !== "object") {
    return ["vendored manifest must be a JSON object"];
  }
  if (manifest.schemaVersion !== 1) {
    errors.push(`unsupported schemaVersion: ${JSON.stringify(manifest.schemaVersion)} (expected 1)`);
  }
  if (manifest.channel !== "sdk") {
    errors.push(`expected channel "sdk", got ${JSON.stringify(manifest.channel)}`);
    return errors;
  }
  if (manifest.owner?.legalName !== "Uptraff Ltd" || manifest.owner?.companyNumber !== "16153901") {
    errors.push("owner must specify Uptraff Ltd and company number 16153901");
  }
  if (manifest.notice?.spdxLicense !== "MIT") {
    errors.push("notice.spdxLicense must be MIT");
  }
  const actualHash = computeChannelDigest(manifest.owner, manifest.notice);
  if (manifest.sha256 !== actualHash) {
    errors.push(`vendored manifest sha256 mismatch: recorded ${manifest.sha256}, computed ${actualHash}`);
  }
  if (repoDir && checks.length > 0) {
    errors.push(...checkSurfaceFiles(repoDir, checks, manifest.notice, manifest.channel));
  }
  return errors;
}

function main() {
  const args = process.argv.slice(2);
  const argValue = (flag) => {
    const idx = args.indexOf(flag);
    return idx !== -1 ? args[idx + 1] : undefined;
  };

  if (!args.includes("--verify-vendored")) {
    console.error(
      "Usage: node scripts/check-ownership-notices.mjs --verify-vendored <manifest.json> --repo-dir <dir> [--checks <checks.json>]",
    );
    process.exit(2);
  }

  const manifestPath = argValue("--verify-vendored");
  const repoDir = argValue("--repo-dir") ?? process.cwd();
  const checksPath = argValue("--checks");
  if (!manifestPath) {
    console.error("Missing path after --verify-vendored");
    process.exit(2);
  }

  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const checks = checksPath ? JSON.parse(readFileSync(checksPath, "utf8")) : [];
  const errors = verifyVendoredManifest(manifest, repoDir, checks);
  if (errors.length > 0) {
    for (const error of errors) console.error(`ERROR: ${error}`);
    process.exit(1);
  }
  console.log(`ownership-notices: verified vendored ${manifest.channel} manifest (${manifest.sha256.slice(0, 12)})`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
