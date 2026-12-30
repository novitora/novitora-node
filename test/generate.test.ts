// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
let copy: string;
beforeAll(async () => {
  copy = await mkdtemp(join(tmpdir(), "novitora-generate-"));
  await mkdir(join(copy, "openapi"));
  for (const one of ["scripts/generate.mjs", "names.json", "notices/ownership-notice.json", "src/generated"])
    await cp(join(ROOT, one), join(copy, one), { recursive: true });
  await symlink(join(ROOT, "node_modules"), join(copy, "node_modules"), "junction");
});
afterAll(() => rm(copy, { recursive: true, force: true }));

/** Checks the generated files against a document, as `npm run generate:check` does. */
const check = async (change: (text: string) => string) => {
  const text = await readFile(join(ROOT, "openapi/openapi.json"), "utf8");
  const changed = change(text);
  await writeFile(join(copy, "openapi/openapi.json"), changed);
  const { status, stderr } = spawnSync(process.execPath, [join(copy, "scripts/generate.mjs"), "--check"], {
    encoding: "utf8",
  });
  return { isChanged: changed !== text, status, stderr };
};

// Windows checks our files out with other line ends, so nothing is up to date there. The generator is only for us.
it.skipIf(process.platform === "win32")(
  "takes only plain names out of the API's document, because they become names in the code",
  async () => {
    expect(await check((text) => text)).toEqual({ isChanged: false, status: 0, stderr: "" });
    const code = "x`;globalThis.x=1;`";
    for (const [from, to] of [
      ['"/v1/jobs/{id}"', `"/v1/jobs/{id}${code}"`],
      [/"ConvertInput"|(?<=schemas\/)ConvertInput(?=")/g, (one: string) => one.replace("Input", `Input${code}`)],
      ['"name": "limit"', `"name": "${code}"`],
      [/"#\/components\/schemas\/Job"/, '"https://example.com/x.json"'],
      [
        '"schemas": {',
        '"schemas": { "Other": { "discriminator": { "mapping": { "a": "https://example.com/x.json" } } },',
      ],
    ] as [string | RegExp, string][]) {
      const { isChanged, status, stderr } = await check((text) => text.replace(from, to));
      expect({ from, isChanged, status, stderr }).toEqual({
        from,
        isChanged: true,
        status: 1,
        stderr: expect.stringContaining("that is no plain name"),
      });
    }
  },
);
