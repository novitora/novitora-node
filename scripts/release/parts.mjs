#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Usage: node scripts/release/parts.mjs <release.json> <folder with the files that go out>
// Writes the list of parts (SPDX 2.3, JSON) of a release into that folder: the files with their checksums, the packages
// of others that are inside them (dist/licenses.txt, which the build wrote), and the packages that come along when
// somebody installs it. The same commit gives the same list. It needs only Node.js.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

const idOf = (name, version) => `SPDXRef-Package-${`${name}-${version}`.replace(/[^A-Za-z0-9.-]+/g, "-")}`;
const purlOf = (name, version) => `pkg:npm/${name.replaceAll("@", "%40")}@${version}`;

/** The lines "name version (licence)" that a build wrote above each licence. */
export const partsInside = (text) =>
  [...text.matchAll(/^((?:@[^/\s]+\/)?[^/\s]+) (\d+\.\d+\.\d+\S*) \((.+)\)$/gm)].map(([, name, version, license]) => ({
    name,
    version,
    license,
  }));

const packageOf = ({ name, version, license, integrity }) => ({
  SPDXID: idOf(name, version),
  name,
  versionInfo: version,
  downloadLocation: "NOASSERTION",
  filesAnalyzed: false,
  licenseConcluded: "NOASSERTION",
  licenseDeclared: license ?? "NOASSERTION",
  copyrightText: "NOASSERTION",
  ...(integrity?.startsWith("sha512-") && {
    checksums: [{ algorithm: "SHA512", checksumValue: Buffer.from(integrity.slice(7), "base64").toString("hex") }],
  }),
  externalRefs: [
    { referenceCategory: "PACKAGE-MANAGER", referenceType: "purl", referenceLocator: purlOf(name, version) },
  ],
});

/** The licences of what is inside: a file beside the others, or one in the npm package. Empty when there is none. */
function licensesIn(folder) {
  const names = readdirSync(folder);
  if (names.includes("licenses.txt")) return readFileSync(join(folder, "licenses.txt"), "utf8");
  const tarball = names.find((one) => one.endsWith(".tgz"));
  const tar = (how, ...rest) => execFileSync("tar", [how, join(folder, tarball), ...rest], { encoding: "utf8" });
  const file = "package/dist/licenses.txt";
  return tarball && tar("-tzf").split("\n").includes(file) ? tar("-xOzf", file) : "";
}

/** `files` are { name, bytes }, `inside` and `needs` are { name, version, license, integrity }. */
export function listOfParts({ release, created, repository, files, inside, needs }) {
  const { package: name, version, commit } = release;
  const digest = (algorithm, bytes) => createHash(algorithm).update(bytes).digest("hex");
  const own = {
    ...packageOf({ name, version, license: "MIT" }),
    downloadLocation: `git+https://github.com/${repository}.git@${commit}`,
    supplier: "Organization: Uptraff Ltd (api@novitora.com)",
    copyrightText: "Copyright (c) 2026 Uptraff Ltd",
  };
  if (repository.endsWith("-action")) {
    own.externalRefs[0].referenceLocator = `pkg:github/${repository}@v${version}`;
  }
  // The same package can be inside in two ways, or be inside and come along as well: it stands in the list once.
  const others = new Map([...inside, ...needs].map((one) => [idOf(one.name, one.version), packageOf(one)]));
  const listed = files.map(({ name: fileName, bytes }, index) => ({
    SPDXID: `SPDXRef-File-${index + 1}`,
    fileName: `./${fileName}`,
    checksums: ["sha1", "sha256", "sha512"].map((one) => ({
      algorithm: one.toUpperCase(),
      checksumValue: digest(one, bytes),
    })),
    licenseConcluded: "NOASSERTION",
    copyrightText: "NOASSERTION",
  }));
  const relation = (from, relationshipType, to) => ({
    spdxElementId: from,
    relationshipType,
    relatedSpdxElement: to,
  });
  return {
    spdxVersion: "SPDX-2.3",
    dataLicense: "CC0-1.0",
    SPDXID: "SPDXRef-DOCUMENT",
    name: `${name}-${version}`,
    documentNamespace: `https://github.com/${repository}/releases/tag/v${version}/parts/${commit}`,
    creationInfo: { created, creators: ["Organization: Uptraff Ltd", "Tool: scripts/release/parts.mjs"] },
    packages: [own, ...others.values()],
    files: listed,
    relationships: [
      relation("SPDXRef-DOCUMENT", "DESCRIBES", own.SPDXID),
      ...listed.map((one) => relation(own.SPDXID, "GENERATES", one.SPDXID)),
      ...[...new Set(inside.map((one) => idOf(one.name, one.version)))].map((id) =>
        relation(own.SPDXID, "CONTAINS", id),
      ),
      ...needs.map((one) => relation(own.SPDXID, "DEPENDS_ON", idOf(one.name, one.version))),
    ],
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [releaseFile, folder] = process.argv.slice(2);
  if (!folder) {
    console.error("usage: parts.mjs <release.json> <folder with the files that go out>");
    process.exit(1);
  }
  const release = JSON.parse(readFileSync(releaseFile, "utf8"));
  const { VERSION: expected = release.version } = process.env;
  if (!release.version || release.version !== expected) {
    console.error(`parts: ${releaseFile} plans ${release.version}, and this run makes ${expected}`);
    process.exit(1);
  }
  const about = JSON.parse(readFileSync("scripts/release/about.json", "utf8"));
  const manifest = JSON.parse(readFileSync("package.json", "utf8"));
  const lock = JSON.parse(readFileSync("package-lock.json", "utf8")).packages;
  const locked = ({ name, version }) => {
    const entry = Object.entries(lock).find(
      ([path, one]) => path.endsWith(`node_modules/${name}`) && one.version === version,
    )?.[1];
    return { name, version, license: entry?.license, integrity: entry?.integrity };
  };
  const needs = Object.keys(manifest.dependencies ?? {}).map((name) =>
    locked({ name, version: lock[`node_modules/${name}`].version }),
  );
  const inside = partsInside(licensesIn(folder));
  const list = listOfParts({
    release,
    created: `${new Date(release.commit_time * 1000).toISOString().slice(0, 19)}Z`,
    repository: about.repository,
    files: readdirSync(folder)
      .sort()
      .map((name) => ({ name, bytes: readFileSync(join(folder, name)) })),
    inside: inside.map((one) => ({ ...locked(one), license: one.license })),
    needs,
  });
  const name = `${basename(about.repository)}-${release.version}.spdx.json`;
  writeFileSync(join(folder, name), `${JSON.stringify(list, null, 2)}\n`);
  console.log(`parts: ${name}, ${inside.length} packages inside, ${needs.length} come along`);
}
