// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Converts a real file on the production API. Needs NOVITORA_API_KEY; run with `npm run test:live`.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import Novitora, { AuthenticationError, NotFoundError } from "../../src/index.js";

const fixture = new URL("../fixtures/sample.png", import.meta.url).pathname;

describe.runIf(process.env.NOVITORA_API_KEY)("production API", () => {
  const novitora = new Novitora();

  it("lists the conversions", async () => {
    const { conversions } = await novitora.formats.list();
    expect(conversions.some((c) => c.source === "png" && c.target === "webp")).toBe(true);
  });

  it("converts a PNG to WebP and saves it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "novitora-live-"));
    try {
      const result = await novitora.convert({ file: fixture, to: "webp" });
      expect(result.status).toBe("completed");
      const out = await result.saveTo(join(dir, "sample.webp"));
      const bytes = await readFile(out);
      // RIFF....WEBP
      expect(bytes.subarray(0, 4).toString("latin1")).toBe("RIFF");
      expect(bytes.subarray(8, 12).toString("latin1")).toBe("WEBP");
      const status = await novitora.jobs.retrieve(result.fileId);
      expect(status.status).toBe("completed");
      const deleted = await novitora.jobs.deleteFiles(result.fileId);
      expect(["DELETED", "ALREADY_GONE"]).toContain(deleted.status);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("converts through a signed URL without the key", async () => {
    const signed = await novitora.sign({ from: "png", to: "webp", expiresIn: 300 });
    const keyless = new Novitora({ apiKey: null });
    const result = await keyless.convert({ file: fixture, signedUrl: signed.url });
    expect((await result.bytes()).subarray(8, 12)).toEqual(new TextEncoder().encode("WEBP"));
  });

  it("refuses a wrong key and an unknown pair with typed errors", async () => {
    const wrong = new Novitora({ apiKey: "ak_not_a_real_key", maxRetries: 0 });
    await expect(wrong.convert({ file: fixture, to: "webp" })).rejects.toBeInstanceOf(AuthenticationError);
    await expect(novitora.convert({ file: fixture, to: "notaformat" })).rejects.toBeInstanceOf(NotFoundError);
  });
});
