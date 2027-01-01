// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { contentDigest } from "../src/checksum.js";
import { AbortError, APITimeoutError, fromStream, Novitora, save } from "../src/node.js";
import { etagOf, type Seen, store } from "./server.js";

const MB = 1024 * 1024;
let folder: string;
let close: (() => Promise<void>) | undefined;
/** Pauses between two tries: as short as this part of what they are. */
let quick = 100;
beforeEach(async () => {
  quick = 100;
  const real = globalThis.setTimeout;
  vi.stubGlobal("setTimeout", ((run: () => void, ms = 0, ...more: []) =>
    real(run, ms > 500 && ms < 6_000 ? ms / quick : ms, ...more)) as typeof setTimeout);
  folder = await mkdtemp(join(tmpdir(), "novitora-test-"));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.resetModules();
  await close?.();
  close = undefined;
  await rm(folder, { recursive: true, force: true });
});
const client = (server: { url: string; close: () => Promise<void> }) => {
  close = server.close;
  return new Novitora({ apiKey: "nvt_live_eu_x", baseURL: server.url });
};
const sha = (bytes: Uint8Array): Uint8Array => new Uint8Array(createHash("sha256").update(bytes).digest());
const bytes = (size: number, first = 0): Uint8Array<ArrayBuffer> => {
  const all = new Uint8Array(size);
  for (let i = 0; i < size; i += 4096) all[i] = (i / 4096 + first) % 251;
  return all;
};
const filmOf = (all: Uint8Array<ArrayBuffer>) =>
  fromStream(new Blob([all]).stream(), { name: "film.mov", size: all.length });
const isPart = ({ method }: Seen) => method === "PUT";

it("each part of a stream names its checksum", async () => {
  const server = await store();
  const all = bytes(21 * MB);
  await client(server).run("convert", { file: filmOf(all), to: "mp4" });
  const parts = server.seen.filter(isPart);
  expect(parts).toHaveLength(3);
  for (const { headers, body } of parts) expect(headers["content-digest"]).toBe(contentDigest(sha(body)));
});

it("a stream that arrived with other bytes starts no job, and the error says what to do", async () => {
  const server = await store((request) => {
    if (isPart(request) && request.path.endsWith("/2")) request.body = Buffer.from(request.body).fill(7, 0, 10);
    return false;
  });
  const novitora = client(server);
  const work = novitora.run("convert", { file: filmOf(bytes(21 * MB)), to: "mp4" });
  await expect(work).rejects.toThrow("Make a new stream and try again with a new idempotencyKey.");
  expect(server.starts).toHaveLength(0);
  await novitora.jobs.get("job_1").catch(() => {});
  expect(server.seen.at(-1)?.headers["novitora-last-call"]).toMatch(/upload;end=damaged/);
});

it("with a key that was used already, a stream is compared with what was sent then", async () => {
  const server = await store();
  const novitora = client(server);
  const all = bytes(21 * MB);
  const first = await novitora.files.upload(filmOf(all), { idempotencyKey: "one" });
  const sent = server.seen.filter(isPart).length;
  const again = await novitora.files.upload(filmOf(all), { idempotencyKey: "one" });
  expect(again.id).toBe(first.id);
  const other = novitora.files.upload(filmOf(bytes(21 * MB, 1)), { idempotencyKey: "one" });
  await expect(other).rejects.toThrow("did not match its checksum");
  expect(server.seen.filter(isPart)).toHaveLength(sent);
});

/** Gives the result of a job with a wrong byte the first `times` times. */
const damaged = (times: number) => {
  const good = Buffer.from("the result");
  let asked = 0;
  return store((request, response) => {
    if (!request.path.startsWith("/d/")) return false;
    const sent = Buffer.from(good);
    if (asked++ < times) sent[3] = 1;
    response.writeHead(200, {
      "content-length": good.length,
      etag: etagOf(good),
      "repr-digest": contentDigest(sha(good)),
    });
    response.end(sent);
    return true;
  });
};

it("thenDelete waits for the download that is whole, and deletes nothing when none is", async () => {
  const server = await damaged(1);
  const novitora = client(server);
  const done = await novitora.run("convert", { file: new Uint8Array([1]), to: "pdf" });
  const path = await save(novitora.download(done), folder, { thenDelete: true });
  expect(await readFile(path, "utf8")).toBe("the result");
  const asked = server.seen.filter(({ path, method }) => path.startsWith("/d/") || method === "DELETE");
  expect(asked.map(({ method }) => method)).toEqual(["GET", "GET", "DELETE"]);
  await server.close();

  const broken = await damaged(9);
  const other = client(broken);
  const job = await other.run("convert", { file: new Uint8Array([1]), to: "pdf" });
  const work = save(other.download(job), join(folder, "b.pdf"), { thenDelete: true });
  await expect(work).rejects.toThrow("did not match its checksum");
  expect(broken.seen.filter(({ method }) => method === "DELETE")).toHaveLength(0);
  expect(await readdir(folder)).toEqual([path.slice(folder.length + 1)]);
});

it("a save that waits to fetch a damaged result again ends when its time is over, or when it is stopped", async () => {
  quick = 1; // the pause is a real one, of about a second
  const server = await damaged(9);
  const novitora = client(server);
  const done = await novitora.run("convert", { file: new Uint8Array([1]), to: "pdf" });
  const target = join(folder, "a.pdf");
  const began = performance.now();
  await expect(save(novitora.download(done), target, { maxTotal: 300 })).rejects.toBeInstanceOf(APITimeoutError);
  await expect(save(novitora.download(done), target, { signal: AbortSignal.timeout(300) })).rejects.toBeInstanceOf(
    AbortError,
  );
  await expect(save(novitora.download(done, { maxTotal: 300 }), target)).rejects.toBeInstanceOf(APITimeoutError);
  expect(performance.now() - began).toBeLessThan(1500);
  expect(server.seen.filter(({ path }) => path.startsWith("/d/"))).toHaveLength(3);
  expect(await readdir(folder)).toEqual([]);
  await novitora.jobs.get(done.id);
  const told = server.seen.at(-1)?.headers["novitora-last-call"];
  expect(String(told).match(/download;end=\w+/g)).toEqual([
    "download;end=late",
    "download;end=stopped",
    "download;end=late",
  ]);
});

it("the entry for web pages does the same work, and the one for everything else tells how calls ended", async () => {
  const server = await store();
  close = server.close;
  const make = { apiKey: "nvt_live_eu_x", baseURL: server.url };
  vi.resetModules();
  const page = await import("../src/page.js");
  const { runtime } = await import("../src/runtime.js");
  expect(runtime.calls).toBeUndefined();
  const all = bytes(21 * MB);
  const film = page.fromStream(new Blob([all]).stream(), { name: "film.mov", size: all.length });
  const done = await new page.Novitora(make).run("convert", { file: film, to: "mp4" });
  expect(done.status).toBe("succeeded");
  expect(server.seen.some(({ headers }) => headers["novitora-last-call"])).toBe(false);

  const index = await import("../src/index.js");
  expect(Object.keys(index).sort()).toEqual(Object.keys(page).sort());
  await new index.Novitora(make).run("convert", { file: new Uint8Array(21 * MB), to: "mp4" });
  expect(server.seen.at(-1)?.headers["novitora-last-call"]).toMatch(/upload;end=ok/);
  expect(server.seen.at(-1)?.headers["user-agent"]).toMatch(/^novitora-node\/\S+ \(Node\.js\//);
});
