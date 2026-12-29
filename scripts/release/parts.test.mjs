// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import assert from "node:assert/strict";
import { test } from "node:test";
import { listOfParts, partsInside } from "./parts.mjs";

const release = { package: "@novitora/sdk", version: "1.8.0", commit: "c".repeat(40) };

test("reads the packages from the licences that the build wrote", () => {
  const text =
    "@a/b 1.2.3 (MIT)\n\nCopyright (c) 2020 Somebody\n\n-----\n\nc-d 4.5.6-rc.1 (BSD-3-Clause)\n\ne 7.8.9 ((MIT OR Apache-2.0))\n\ntext 1.0 (x)\n";
  assert.deepEqual(partsInside(text), [
    { name: "@a/b", version: "1.2.3", license: "MIT" },
    { name: "c-d", version: "4.5.6-rc.1", license: "BSD-3-Clause" },
    { name: "e", version: "7.8.9", license: "(MIT OR Apache-2.0)" },
  ]);
});

test("the list names the files, what is inside and what comes along", () => {
  const make = () =>
    listOfParts({
      release,
      created: "2027-01-02T03:04:05Z",
      repository: "novitora/novitora-node",
      files: [{ name: "a.tgz", bytes: Buffer.from("abc") }],
      inside: [{ name: "@a/b", version: "1.2.3", license: "MIT", integrity: "sha512-AAEC" }],
      needs: [{ name: "c", version: "2.0.0", license: "ISC" }],
    });
  const list = make();
  assert.deepEqual(list, make());
  assert.equal(list.packages[0].versionInfo, "1.8.0");
  assert.match(list.packages[0].downloadLocation, /novitora-node\.git@c{40}$/);
  assert.equal(list.packages[1].checksums[0].checksumValue, "000102");
  assert.equal(list.packages[2].checksums, undefined);
  assert.equal(
    list.files[0].checksums[1].checksumValue,
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  assert.deepEqual(
    list.relationships.map((one) => one.relationshipType),
    ["DESCRIBES", "GENERATES", "CONTAINS", "DEPENDS_ON"],
  );
  const ids = [...list.packages, ...list.files].map((one) => one.SPDXID);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.match(id, /^SPDXRef-[A-Za-z0-9.-]+$/);
});

test("a package that is there in several ways stands in the list once", () => {
  const one = { name: "a", version: "1.0.0", license: "MIT" };
  const list = listOfParts({
    release,
    created: "2027-01-02T03:04:05Z",
    repository: "novitora/novitora-node",
    files: [],
    inside: [one, one],
    needs: [one],
  });
  assert.equal(list.packages.length, 2);
  assert.deepEqual(
    list.relationships.map((relation) => relation.relationshipType),
    ["DESCRIBES", "CONTAINS", "DEPENDS_ON"],
  );
});
