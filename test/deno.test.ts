// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fromPath, Novitora } from "../src/node.js";
import { type Answer, failure, json, serve } from "./server.js";

// Deno's `openAsBlob` reads the whole file into memory, and Deno before 2.7 has none. So nobody may call it there.
vi.mock("node:fs", async (real) => ({ ...(await real<typeof import("node:fs")>()), openAsBlob: undefined }));

const MB = 1024 * 1024;
const SIZE = 21 * MB;
const PART = 8 * MB;
let folder: string;
let film: string;
let close: (() => Promise<void>) | undefined;
beforeEach(async () => {
  vi.stubGlobal("navigator", { userAgent: "Deno/2.9.10" });
  folder = await mkdtemp(join(tmpdir(), "novitora-test-"));
  film = join(folder, "film.mov");
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await close?.();
  await rm(folder, { recursive: true, force: true });
});
const setup = async (answer: Answer) => {
  const server = await serve(answer);
  close = server.close;
  return { ...server, novitora: new Novitora({ apiKey: "nvt_live_eu_x", baseURL: server.url }) };
};
const inParts = (url: string) => ({
  id: "file_1",
  upload: {
    headers: {},
    parts: [0, PART, 2 * PART].map((offset, place) => ({
      number: place + 1,
      offset,
      size: Math.min(PART, SIZE - offset),
      url: `${url}/part/${offset}`,
      received: false,
    })),
  },
});

it("a big file is read part by part", async () => {
  const bytes = Buffer.alloc(SIZE);
  for (let at = 0; at < SIZE; at += 4096) bytes.writeUInt32LE(at, at);
  await writeFile(film, bytes);
  const came = Buffer.alloc(SIZE);
  const { novitora, url } = await setup((request, response) => {
    if (request.path.startsWith("/part/")) came.set(request.body, Number(request.path.slice(6)));
    json(response, 200, request.path === "/v1/files/start-upload" ? inParts(url) : { id: "file_1" });
  });
  expect((await novitora.files.upload(fromPath(film))).id).toBe("file_1");
  expect(came.equals(bytes)).toBe(true);
});

it("a big file that the API refuses is not read at all, also in a batch", async () => {
  await writeFile(film, Buffer.alloc(SIZE));
  const { novitora, seen } = await setup((_, response) => json(response, 413, failure("file_too_large")));
  await expect(novitora.files.upload(fromPath(film))).rejects.toThrow("file_too_large");
  await expect(novitora.batches.start("convert", { files: [fromPath(film)], to: "mp4" })).rejects.toThrow("too_large");
  expect(seen).toHaveLength(2);
});

it("a small file, and what a caller asks for, is a Blob as everywhere", async () => {
  await writeFile(film, "small");
  const { novitora, seen } = await setup((_, response) => json(response, 201, { id: "file_1" }));
  const file = fromPath(film);
  expect(await (await file.blob()).text()).toBe("small");
  expect(await file.check?.()).toBeUndefined();
  await novitora.files.upload(file);
  expect(seen[0]?.body.toString()).toContain("\r\nsmall\r\n");
  // A file of somebody else's program can have an `open` of its own.
  const other = { name: "a.pdf", open: true, blob: async () => new Blob(["other"]) };
  await novitora.files.upload(other);
  expect(seen[1]?.body.toString()).toContain("\r\nother\r\n");
});

it("a file that changes on the way never arrives as a mix of both", async () => {
  await writeFile(film, Buffer.alloc(SIZE));
  const { novitora, url } = await setup(async (request, response) => {
    if (request.path !== "/v1/files/start-upload") return json(response, 200, { id: "file_1" });
    await writeFile(film, "a new one");
    json(response, 200, inParts(url));
  });
  await expect(novitora.files.upload(fromPath(film))).rejects.toThrow("was changed while it was being sent");
});
