// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { mkdir, mkdtemp, readdir, readFile, rm, truncate, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  AbortError,
  APIConnectionError,
  APIError,
  type Download,
  fromPath,
  Novitora,
  NovitoraError,
  save,
} from "../src/node.js";
import { type Answer, etagOf, failure, job, json, serve } from "./server.js";

const MB = 1024 * 1024;
let folder: string;
let close: (() => Promise<void>) | undefined;
beforeEach(async () => {
  // Only the pauses between two tries get shorter, not the 10 seconds of a read that does not wait.
  const real = globalThis.setTimeout;
  vi.stubGlobal("setTimeout", ((run: () => void, ms = 0) =>
    real(run, ms > 500 && ms < 20_000 && ms !== 10_000 ? ms / 100 : ms)) as typeof setTimeout);
  folder = await mkdtemp(join(tmpdir(), "novitora-test-"));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await close?.();
  close = undefined;
  await rm(folder, { recursive: true, force: true });
});
const setup = async (answer: Answer) => {
  const server = await serve(answer);
  close = server.close;
  return { ...server, novitora: new Novitora({ apiKey: "nvt_live_eu_x", baseURL: server.url }) };
};
const started = (request: { path: string }) => request.path.startsWith("/v1/tools/");

it("text is never read as a path on the disk", async () => {
  const { novitora, seen } = await setup((_, response) => json(response, 201, job("succeeded")));
  const secret = join(folder, "secret.txt");
  await writeFile(secret, "secret");
  // Nor is it repeated in the error: it can be a link with a secret in it, or what stands in a file.
  const refused = /^(?!.*secret).*neither a link nor an id/;
  for (const file of [secret, "./secret.txt", `file://${secret}`, "example.com/a.docx?sign=secret"]) {
    await expect(novitora.start("convert", { file, to: "pdf" })).rejects.toThrow(refused);
    await expect(novitora.start("merge-pdf", { files: ["file_1", file] })).rejects.toThrow(refused);
  }
  expect(seen).toHaveLength(0);
});

it("a folder, a missing file and a file that this Node.js cannot count are never sent as something else", async () => {
  const { novitora, seen } = await setup((_, response) => json(response, 413, failure("file_too_large")));
  const missing = join(folder, "missing.pdf");
  const error = await novitora.start("convert", { file: fromPath(missing), to: "pdf" }).then(null, (e) => e);
  expect(error).toBeInstanceOf(NovitoraError);
  expect(error).toMatchObject({
    code: "ENOENT",
    message: `The file ${missing} cannot be read: it is not there (ENOENT).`,
  });
  await expect(novitora.start("convert", { file: fromPath(folder), to: "pdf" })).rejects.toThrow("is not a file");
  for (const file of ["file_1", { id: "file_1" }])
    await expect(novitora.files.upload(file as never)).rejects.toThrow("upload() takes a file");
  expect(seen).toHaveLength(0);
  // Takes no room on the disk: nothing was ever written to it.
  const huge = join(folder, "huge.mov");
  await writeFile(huge, "");
  await truncate(huge, 2 ** 32 + 10);
  await expect(novitora.start("convert", { file: fromPath(huge), to: "mp4" })).rejects.toThrow(/too many|too_large/);
  expect(seen.every((one) => JSON.parse(String(one.body)).size === 2 ** 32 + 10)).toBe(true);
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a file that may not be read, and a folder that may not be written to, are no broken connection",
  async () => {
    const { url, novitora, seen } = await setup((_, response) => response.writeHead(200).end("pdf"));
    const closed = join(folder, "closed");
    await mkdir(closed, { mode: 0o500 });
    await writeFile(join(folder, "secret.pdf"), "a", { mode: 0 });
    const read = await novitora.files.upload(fromPath(join(folder, "secret.pdf"))).then(null, (e) => e);
    expect(read).toBeInstanceOf(NovitoraError);
    expect(read).not.toBeInstanceOf(APIConnectionError);
    expect(read.code).toBe("EACCES");
    expect(seen).toHaveLength(0);
    const done = job("succeeded", { output_count: 1, download_url: `${url}/link` });
    const saved = await save(novitora.download(done as never), join(closed, "new", "a.pdf")).then(null, (e) => e);
    expect(saved).toBeInstanceOf(NovitoraError);
    expect(saved).toMatchObject({ code: "EACCES", message: expect.stringContaining(join(closed, "new", "a.pdf")) });
  },
);

it("a result without a place to go is let go of", async () => {
  const { url, novitora } = await setup((_, response) => response.writeHead(200).end("pdf"));
  const done = job("succeeded", { output_count: 1, download_url: `${url}/link` });
  const download = await novitora.download(done as never);
  const cancel = vi.spyOn(download.stream, "cancel");
  await expect(save(download, undefined as never)).rejects.toThrow("save() takes a path");
  expect(cancel).toHaveBeenCalled();
});

it("small files travel in the start itself, with their names and the options", async () => {
  const { novitora, seen } = await setup((_, response) => json(response, 201, job("succeeded")));
  await writeFile(join(folder, "ж 1.pdf"), "first");
  const second = new File(["second"], 'a "b".pdf');
  await novitora.start("merge-pdf", {
    files: [fromPath(join(folder, "ж 1.pdf")), second, new TextEncoder().encode("third")],
    file_name: "all",
  });
  expect(seen).toHaveLength(1);
  const form = await new Response(new Uint8Array(seen[0]?.body as Buffer), {
    headers: { "content-type": seen[0]?.headers["content-type"] as string },
  }).formData();
  const files = form.getAll("files") as File[];
  expect(files.map((file) => file.name)).toEqual(["ж 1.pdf", 'a "b".pdf', "file"]);
  expect(await Promise.all(files.map((file) => file.text()))).toEqual(["first", "second", "third"]);
  expect(form.get("file_name")).toBe("all");
});

it("a font travels in the call that adds it, and a link or an id is only named", async () => {
  const { novitora, seen } = await setup((_, response) => json(response, 201, { id: "font_1", status: "checking" }));
  await novitora.fonts.add({ file: new File(["font"], "Brand.ttf"), licensed: true });
  const form = await new Response(new Uint8Array(seen[0]?.body as Buffer), {
    headers: { "content-type": seen[0]?.headers["content-type"] as string },
  }).formData();
  expect([(form.get("file") as File).name, form.get("licensed")]).toEqual(["Brand.ttf", "true"]);
  const link = { file: "https://example.com/Brand.ttf", licensed: true };
  expect((await novitora.fonts.add(link, { idempotencyKey: "brand" })).id).toBe("font_1");
  expect(JSON.parse(String(seen[1]?.body))).toEqual(link);
  expect(seen[1]?.headers["idempotency-key"]).toBe("brand");
  expect(seen.map((one) => one.path)).toEqual(["/v1/fonts", "/v1/fonts"]);
});

it("files beside links are sent first, each with a key of its own that a second run makes again", async () => {
  let sent = 0;
  const { novitora, seen } = await setup((request, response) =>
    started(request) ? json(response, 201, job("succeeded")) : json(response, 201, { id: `file_${++sent}` }),
  );
  const run = () =>
    novitora.start(
      "merge-pdf",
      { files: [new File(["same"], "a.pdf"), { id: "job_9" }, new File(["same"], "a.pdf")] },
      { idempotencyKey: "order-7" },
    );
  await run();
  await run();
  const uploads = seen.filter((one) => one.path === "/v1/files").map((one) => one.headers["idempotency-key"]);
  expect(uploads).toHaveLength(4);
  expect(new Set(uploads).size).toBe(2);
  const starts = seen.filter(started);
  expect(starts.map((one) => one.headers["idempotency-key"])).toEqual(["order-7", "order-7"]);
  expect(JSON.parse(String(starts[0]?.body)).files[1]).toBe("job_9");
});

it("what an upload took of the caller's time is no longer asked for", async () => {
  const { novitora, seen } = await setup(async (request, response) => {
    if (started(request)) return json(response, 201, job("succeeded"));
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 400));
    json(response, 201, { id: "file_1" });
  });
  await novitora.run("merge-pdf", { files: ["file_0", new Blob(["pdf"])] }, { maxWait: 2900 });
  expect(seen.at(-1)?.path).not.toContain("wait=2");
});

it("a big file goes in parts, four at once, and a repeat sends only what is missing", async () => {
  const size = 48 * MB;
  const part = 8 * MB;
  const got = new Map<number, Buffer>();
  let now = 0;
  let most = 0;
  let asked = 0;
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i += 4096) bytes.writeUInt32LE(i, i);
  const { novitora, seen, url } = await setup(async (request, response) => {
    if (started(request)) return json(response, 201, job("succeeded"));
    if (request.method === "PUT") {
      const number = Number(request.path.split("/").pop());
      most = Math.max(most, ++now);
      await new Promise((resolve) => setTimeout(resolve, 20));
      now--;
      // The addresses of the first round run out before the last two parts went.
      if (request.path.startsWith("/up1/") && number > 4) return json(response, 404, failure("not_found"));
      got.set(number, request.body);
      return void response.writeHead(200).end();
    }
    if (request.path === "/v1/files/start-upload") asked++;
    const parts = Array.from({ length: size / part }, (_, i) => ({
      number: i + 1,
      offset: i * part,
      size: part,
      url: `${url}/up${asked}/${i + 1}`,
      received: got.has(i + 1),
    }));
    const upload =
      got.size === parts.length ? null : { method: "PUT", headers: { "x-part": "yes" }, parts, expires_at: "" };
    json(response, 200, { id: "file_big", upload });
  });
  await writeFile(join(folder, "film.mp4"), bytes);
  await novitora.start("compress-video", { file: fromPath(join(folder, "film.mp4")) });
  expect(asked).toBe(2);
  expect(most).toBeLessThanOrEqual(4);
  expect(most).toBeGreaterThan(1);
  expect(Buffer.concat([...got].sort(([a], [b]) => a - b).map(([, one]) => one)).equals(bytes)).toBe(true);
  const puts = seen.filter((one) => one.method === "PUT");
  expect(puts.every((one) => one.headers.authorization === undefined && one.headers["x-part"] === "yes")).toBe(true);
  expect(puts.filter((one) => one.path.startsWith("/up2/")).length).toBe(2);
  const keys = seen.filter((one) => one.path === "/v1/files/start-upload").map((one) => one.headers["idempotency-key"]);
  expect(new Set(keys).size).toBe(1);
});

it("what has begun when an address runs out goes on to its end, and only the rest gets new addresses", async () => {
  let over = () => {};
  const isOver = new Promise<void>((resolve) => {
    over = resolve;
  });
  const got = new Set<number>();
  let asked = 0;
  const { novitora, seen, url } = await setup(async (request, response) => {
    if (request.method === "PUT") {
      const number = Number(request.path.split("/").pop());
      if (request.path === "/up1/5") {
        json(response, 404, failure("not_found"));
        return over();
      }
      // The second, third and fourth part are still on their way when the address of the fifth is over.
      if (number > 1 && number < 5) await isOver.then(() => new Promise((resolve) => setTimeout(resolve, 300)));
      got.add(number);
      return void response.writeHead(200).end();
    }
    if (request.path !== "/v1/files/start-upload") return json(response, 200, { id: "file_1" });
    asked++;
    const parts = Array.from({ length: 6 }, (_, i) => ({
      number: i + 1,
      offset: i,
      size: 1,
      url: `${url}/up${asked}/${i + 1}`,
      received: got.has(i + 1),
    }));
    json(response, 200, { id: "file_1", upload: { method: "PUT", headers: {}, parts, expires_at: "" } });
  });
  expect((await novitora.files.upload(new Blob([new Uint8Array(21 * MB)]))).id).toBe("file_1");
  const puts = seen.filter((one) => one.method === "PUT").map((one) => one.path);
  expect(puts.sort()).toEqual(["/up1/1", "/up1/2", "/up1/3", "/up1/4", "/up1/5", "/up2/5", "/up2/6"]);
});

it("an upload gets as long as the API gives it on a slow line", async () => {
  const { novitora } = await setup((_, response) => json(response, 201, { id: "file_1" }));
  const timers = vi.spyOn(globalThis, "setTimeout");
  await novitora.files.upload(new Blob([new Uint8Array(16 * MB)]));
  const longest = Math.max(...timers.mock.calls.map(([, ms]) => ms ?? 0));
  timers.mockRestore();
  // The API ends a body that brings less than 16 KB a second, and is patient for 30 seconds more.
  expect(longest).toBeGreaterThan((16 * MB) / 16.384 + 30_000);
});

it("several runs of a client share the four places, and a small upload need not wait for the end of a big one", async () => {
  let now = 0;
  let most = 0;
  const { novitora, seen, url } = await setup(async (request, response) => {
    if (request.method === "PUT") {
      const isFirst = most < 4;
      most = Math.max(most, ++now);
      // The first ones take until the small uploads stand in the line too.
      await new Promise((resolve) => setTimeout(resolve, isFirst ? 400 : 20));
      now--;
      return void response.writeHead(200).end();
    }
    if (request.path !== "/v1/files/start-upload") return json(response, 200, { id: "file_1" });
    const { name } = JSON.parse(String(request.body));
    const parts = Array.from({ length: name === "big" ? 40 : 2 }, (_, i) => ({
      number: i + 1,
      offset: i,
      size: 1,
      url: `${url}/${name}/${i + 1}`,
      received: false,
    }));
    json(response, 200, { id: "file_1", upload: { method: "PUT", headers: {}, parts, expires_at: "" } });
  });
  const send = (name: string) => novitora.files.upload(new File([new Uint8Array(21 * MB)], name));
  // Four big files, so that this run has more to send than there are places, whatever one file takes of them.
  const files = Array.from({ length: 4 }, () => new File([new Uint8Array(21 * MB)], "big"));
  const big = novitora.start("merge-pdf", { files });
  await vi.waitFor(() => expect(most).toBe(4), 20_000);
  await Promise.all([send("small"), send("small"), send("small")]);
  const before = seen.filter((one) => one.path.startsWith("/big/")).length;
  expect(before).toBeLessThan(18); // 22 without a limit of its own for each run
  await big;
  expect(most).toBe(4);
});

it.each([
  ["a Cloudflare Worker", { userAgent: "Cloudflare-Workers" }],
  ["a place that does not say what it is", undefined],
])("in %s no run waits for another one, whose visitor may have left", async (_, navigator) => {
  vi.stubGlobal("navigator", navigator);
  const { novitora, seen, url, close } = await setup((request, response) => {
    if (request.path.startsWith("/left/")) return; // never answers
    if (request.method === "PUT") return void response.writeHead(200).end();
    if (request.path !== "/v1/files/start-upload") return json(response, 200, { id: "file_1" });
    const { name } = JSON.parse(String(request.body));
    const parts = Array.from({ length: 9 }, (_, i) => ({ number: i, offset: i, size: 1, url: `${url}/${name}/${i}` }));
    json(response, 200, { id: "file_1", upload: { method: "PUT", headers: {}, parts, expires_at: "" } });
  });
  const send = (name: string) => novitora.files.upload(new File([new Uint8Array(21 * MB)], name));
  const left = send("left").catch(() => {});
  await vi.waitFor(() => expect(seen).toHaveLength(1 + 4), 20_000);
  expect((await send("new")).id).toBe("file_1");
  await close();
  await left;
});

it("a run that is stopped does not wait until others have sent their files", async () => {
  const { novitora, seen, url } = await setup((request, response) => {
    if (request.method === "PUT") return; // never answers
    const parts = Array.from({ length: 200 }, (_, i) => ({ number: i, offset: i, size: 1, url: `${url}/${i}` }));
    json(response, 200, { id: "file_1", upload: { method: "PUT", headers: {}, parts, expires_at: "" } });
  });
  const warnings: string[] = [];
  const note = (warning: Error) => warnings.push(warning.message);
  process.on("warning", note);
  const stops = [new AbortController(), new AbortController()];
  const runs = stops.map(({ signal }) =>
    novitora.files.upload(new Blob([new Uint8Array(21 * MB)]), { signal }).catch((error) => error),
  );
  await vi.waitFor(() => expect(seen).toHaveLength(2 + 4), 20_000);
  await expect(novitora.files.upload(new Blob(["a"]), { signal: AbortSignal.abort() })).rejects.toBeInstanceOf(
    AbortError,
  );
  for (const at of [1, 0]) {
    stops[at]?.abort();
    expect(await runs[at]).toBeInstanceOf(AbortError);
  }
  expect(seen).toHaveLength(2 + 4);
  process.off("warning", note);
  expect(warnings).toEqual([]);
});

const content = Buffer.from(Array.from({ length: 300_000 }, (_, i) => i % 251));
const result = (url: string) =>
  job("succeeded", { output_count: 1, outputs: [{ name: "r.pdf", label: null }], download_url: `${url}/d/r.pdf` });

/** Set by a server that wants to break off its answer, once so many bytes in all have reached the caller. */
let cut: { at: number; response: { destroy: () => unknown } } | undefined;
const watched = async (pending: Promise<Download>): Promise<Download> => {
  const download = await pending;
  let got = 0;
  const through = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, out) {
      out.enqueue(chunk);
      got += chunk.length;
      if (!cut || got < cut.at) return;
      cut.response.destroy();
      cut = undefined;
    },
  });
  return Object.assign(download, { stream: download.stream.pipeThrough(through) });
};

it.each([
  "goes on where it stopped, as often as it takes",
  "knows from the rest how long the file is, when the server sends less of it than it was asked for",
])("a broken download %s", async (what) => {
  const { novitora, seen, url } = await setup((request, response) => {
    const from = Number(request.headers.range?.match(/^bytes=(\d+)-$/)?.[1] ?? 0);
    const isLess = what.includes("less");
    const rest = content.subarray(from, isLess && from > 0 ? from + 70_000 : undefined);
    const headers: Record<string, string> = { etag: etagOf(content), "content-encoding": "identity, identity" };
    if (from > 0) headers["content-range"] = `bytes ${from}-${from + rest.length - 1}/${content.length}`;
    if (!isLess) headers["content-length"] = String(rest.length);
    response.writeHead(from > 0 ? 206 : 200, headers);
    if (rest.length <= 70_000) return void response.end(rest);
    response.write(rest.subarray(0, 70_000));
    cut = { at: from + 70_000, response };
  });
  const path = await save(watched(novitora.download(result(url) as never)), folder);
  expect(path).toBe(join(folder, "r.pdf"));
  expect((await readFile(path)).equals(content)).toBe(true);
  expect(seen).toHaveLength(5);
  expect(seen[1]?.headers["if-range"]).toBe(etagOf(content));
});

it.each([
  ["three times in all", {}, 0, 3],
  ["three times in all, also when each of them brings a little", {}, 1000, 3],
  ["not at all when repeats are switched off", { retries: false }, 0, 1],
])("a download that breaks for good is asked for %s", async (_, options, little, times) => {
  const { url, seen } = await setup((_request, response, count) => {
    if (count > 1 && !little) return void response.destroy();
    const from = count > 1 ? 70_000 + (count - 2) * little : 0;
    const until = 70_000 + (count - 1) * little;
    const headers = { etag: etagOf(content), "content-range": `bytes ${from}-${content.length - 1}/300000` };
    response.writeHead(from ? 206 : 200, headers);
    response.write(content.subarray(from, until));
    cut = { at: until, response };
  });
  const novitora = new Novitora({ apiKey: "nvt_live_eu_x", baseURL: url, ...options });
  const reading = watched(novitora.download(result(url) as never)).then((one) => one.bytes());
  await expect(reading).rejects.toBeInstanceOf(APIConnectionError);
  expect(seen).toHaveLength(times);
});

it("a download that breaks early is asked for three times in all, the tries before its first byte included", async () => {
  const { novitora, seen, url } = await setup((_, response, count) => {
    if (count !== 2) return json(response, 503, failure("temporarily_unavailable", true));
    response.writeHead(200, { etag: etagOf(content) }).write(content.subarray(0, 1000));
    cut = { at: 1000, response };
  });
  const reading = watched(novitora.download(result(url) as never)).then((one) => one.bytes());
  await expect(reading).rejects.toMatchObject({ status: 503 });
  expect(seen).toHaveLength(3);
});

it.each([200, 206])(
  "a file that changed in the middle is an error, and nothing is left on the disk: %i",
  async (status) => {
    const { novitora, url } = await setup((_, response, count) => {
      const rest = count > 1 && status === 206 ? content.subarray(1000) : content;
      response.writeHead(count > 1 ? status : 200, {
        etag: `"${count}"`,
        "content-length": String(rest.length),
        ...(rest !== content && { "content-range": `bytes 1000-${content.length - 1}/${content.length}` }),
      });
      if (count > 1) return void response.end(rest);
      response.write(content.subarray(0, 1000));
      cut = { at: 1000, response };
    });
    const changed = watched(novitora.download(result(url) as never));
    await expect(save(changed, join(folder, "x.pdf"))).rejects.toThrow("changed");
    expect(await readdir(folder)).toEqual([]);
  },
);

const MARK = { etag: '"1"' };
const PART = { ...MARK, "content-range": "bytes 500-299999/300000" };
const PACKED = { ...MARK, "content-encoding": "gzip" };
const damaged = gzipSync(content);
damaged.writeUInt32LE(1, damaged.length - 8); // its checksum
const thenGood = (response: ServerResponse, count: number) =>
  count === 2 ? response.writeHead(200, PACKED).end(damaged) : response.writeHead(200, MARK).end(content);
const someOf = ({ req }: ServerResponse) => {
  const from = Number(req.headers.range?.match(/\d+/)?.[0]);
  return { ...MARK, "content-range": `bytes ${from}-${from + 3}/*` };
};
it.each([
  ["another file: nothing says which one it is", {}, undefined, "broke off", 1],
  ["one that is much the same", { etag: 'W/"1"' }, undefined, "broke off", 1],
  ["packed bytes", PACKED, undefined, "broke off", 1],
  ["another part", MARK, (r) => r.writeHead(206, PART).write(content.subarray(500)), "another part", 2],
  ["a part of nobody knows how much", MARK, (r) => r.writeHead(206, someOf(r)).end("some"), "how much", 2],
  ["one that is packed and damaged", MARK, thenGood, "broke off", 2],
  ["less than there was", MARK, (r) => r.writeHead(200, MARK).end(content.subarray(0, 500)), "broke off", 3],
] as [
  string,
  Record<string, string>,
  ((response: ServerResponse, count: number) => void) | undefined,
  string,
  number,
][])("a download that broke off never goes on with %s", async (_, headers, next, message, times) => {
  let last: ServerResponse | undefined;
  const { novitora, seen, url } = await setup((_request, response, count) => {
    last = response;
    if (count > 1 && next) return next(response, count);
    response.writeHead(200, headers).write("content-encoding" in headers ? gzipSync(content) : content);
    cut = { at: 1000, response };
  });
  await expect(save(watched(novitora.download(result(url) as never)), folder)).rejects.toThrow(message);
  expect(seen).toHaveLength(times);
  expect(await readdir(folder)).toEqual([]);
  // An answer that nobody reads would keep its connection.
  await vi.waitFor(() => expect(last?.closed).toBe(true), 20_000);
});

const FIRST = "bytes 0-999/300000";
it.each([
  ["goes on when it says how much there is", { ...MARK, "content-range": FIRST }, undefined],
  ["is no result when nothing says what the rest belongs to", { "content-range": FIRST }, "broke off"],
  ["is no result when it does not say which part it is", MARK, "another part"],
  ["is no result when it does not say how much is missing", { ...MARK, "content-range": "bytes 0-999/*" }, "how much"],
] as [string, Record<string, string>, string | undefined][])(
  "a part that nobody asked for %s",
  async (_, headers, message) => {
    const { novitora, url } = await setup((request, response) => {
      const from = Number(request.headers.range?.match(/\d+/)?.[0] ?? 0);
      if (!from) return response.writeHead(206, headers).end(content.subarray(0, 1000));
      const rest = { ...MARK, "content-range": `bytes ${from}-299999/300000` };
      return response.writeHead(206, rest).end(content.subarray(from));
    });
    const saved = save(novitora.download(result(url) as never), join(folder, "r.pdf"));
    if (message) {
      await expect(saved).rejects.toThrow(message);
      expect(await readdir(folder)).toEqual([]);
    } else expect((await readFile(await saved)).equals(content)).toBe(true);
  },
);

it.each([
  ["gzip", gzipSync(content), undefined],
  ["br", brotliCompressSync(content), undefined],
  ["identity, gzip", gzipSync(content), undefined],
  ["gzip", gzipSync(content).subarray(0, -12), APIConnectionError],
  ["compress", content, APIConnectionError],
] as const)(
  "an answer that something on the way packed as %s is unpacked, or an error",
  async (coding, body, error) => {
    const { novitora, url } = await setup((request, response) => {
      response.writeHead(200, { "content-encoding": coding });
      return response.end(request.path.startsWith("/v1/") ? gzipSync('{"id":"job_1"}') : body);
    });
    const saved = save(novitora.download(result(url) as never), join(folder, "r.pdf"));
    if (error) {
      await expect(saved).rejects.toBeInstanceOf(error);
      expect(await readdir(folder)).toEqual([]);
    } else expect((await readFile(await saved)).equals(content)).toBe(true);
    if (coding === "gzip") expect((await novitora.jobs.get("job_1")).id).toBe("job_1");
  },
);

/** A ZIP of one file that is not packed. A big one (ZIP64) has two more records before its last. */
const zipOf = (inside: Buffer, isBig = false): Buffer => {
  const head = Buffer.alloc(30);
  head.write("PK\x03\x04", "latin1");
  const list = Buffer.alloc(46);
  list.write("PK\x01\x02", "latin1");
  const big = Buffer.alloc(isBig ? 76 : 0);
  if (isBig) {
    big.write("PK\x06\x07", 56, "latin1");
    big.writeUInt32LE(head.length + inside.length + list.length, 64);
  }
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", "latin1");
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(isBig ? 0xffffffff : head.length + inside.length, 16);
  return Buffer.concat([head, inside, list, big, end]);
};
it.each([false, true])(
  "a ZIP is whole only when its last record is there, whatever size is named: %s",
  async (isNamed) => {
    const inner = zipOf(content.subarray(0, 1000));
    const whole = zipOf(inner);
    let zip = whole;
    let sent = 0;
    let mark: Record<string, string> = MARK;
    const { novitora, seen, url } = await setup((request, response) => {
      const from = Number(request.headers.range?.match(/\d+/)?.[0] ?? 0);
      if (from) {
        const place = `bytes ${from}-${zip.length - 1}/${zip.length}`;
        return response.writeHead(206, { ...mark, "content-range": place }).end(zip.subarray(from));
      }
      // The end of the connection is the end of the answer, as with old proxies: nothing says that it was cut.
      response.useChunkedEncodingByDefault = false;
      const size = isNamed ? { "content-length": sent } : {}; // of what is left, by whoever cut it
      return response
        .writeHead(200, { "content-type": "application/zip", ...size, ...mark })
        .end(zip.subarray(0, sent));
    });
    const load = () => novitora.download(job("succeeded", { output_count: 2, download_url: `${url}/d` }) as never);
    for (const one of [whole, zipOf(inner, true)]) {
      [zip, sent] = [one, one.length];
      expect(one.equals(await watched(load()).then((it) => it.bytes()))).toBe(true);
    }
    expect(seen).toHaveLength(2);
    // The second place is the end of a ZIP inside, which looks like an end.
    const big = zipOf(zipOf(inner, true));
    for (const [one, place] of [
      [whole, 500],
      [whole, 30 + inner.length],
      [whole, whole.length - 1],
      [big, big.length - 68],
    ] as const) {
      [zip, sent, mark] = [one, place, MARK];
      expect(one.equals(await watched(load()).then((it) => it.bytes()))).toBe(true);
      mark = {};
      await expect(save(watched(load()), join(folder, "a.zip"))).rejects.toThrow("broke off");
    }
    expect(await readdir(folder)).toEqual([]);
  },
);

it("a ZIP that came packed has to be whole too", async () => {
  const zip = zipOf(content);
  const { novitora, url } = await setup((request, response) => {
    response.writeHead(200, { "content-type": "application/zip", "content-encoding": "gzip" });
    return response.end(gzipSync(request.path === "/whole" ? zip : zip.subarray(0, 500)));
  });
  const load = (path: string) =>
    novitora.download(job("succeeded", { output_count: 2, download_url: `${url}/${path}` }) as never);
  expect(zip.equals(await load("whole").then((it) => it.bytes()))).toBe(true);
  await expect(save(load("half"), join(folder, "a.zip"))).rejects.toThrow("broke off");
  expect(await readdir(folder)).toEqual([]);
});

it("a path that ends with / is a folder, and folders that are missing are made", async () => {
  const { novitora, url } = await setup((_, response) => {
    response.writeHead(200, { etag: etagOf(content), "content-length": String(content.length) }).end(content);
  });
  const load = () => novitora.download(result(url) as never);
  expect(await save(load(), `${folder}/new/results/`)).toBe(join(folder, "new", "results", "r.pdf"));
  expect(await save(load(), join(folder, "other", "x.pdf"))).toBe(join(folder, "other", "x.pdf"));
  expect((await readFile(join(folder, "new", "results", "r.pdf"))).equals(content)).toBe(true);
  // A file stands where the folder should be: an error, and the file stays as it is.
  await writeFile(join(folder, "taken"), "mine");
  await expect(save(load(), `${folder}/taken/`)).rejects.toThrow();
  expect(await readFile(join(folder, "taken"), "utf8")).toBe("mine");
  // And a folder where the file should be.
  await mkdir(join(folder, "all", "r.pdf"), { recursive: true });
  await expect(save(load(), join(folder, "all"))).rejects.toThrow("is not a file");
  expect(await readdir(join(folder, "all"))).toHaveLength(1);
});

it("without a link the result comes through the API, with the key", async () => {
  const { novitora, seen } = await setup((_, response) =>
    response
      .writeHead(200, { "content-disposition": "attachment; filename*=UTF-8''..%2F..%2Fb%C3%A4.pdf" })
      .end("bytes"),
  );
  const download = await novitora.download(job("succeeded", { output_count: 1 }) as never);
  expect(download.name).toBe("bä.pdf");
  expect(await download.text()).toBe("bytes");
  expect(seen[0]?.path).toBe("/v1/jobs/job_1/content");
  expect(seen[0]?.headers.authorization).toBe("Bearer nvt_live_eu_x");
});

it("a name is saved without the characters that no disk takes", async () => {
  const { novitora } = await setup((_, response) =>
    response.writeHead(200, { "content-disposition": "attachment; filename*=UTF-8''a%00b%0A.pdf" }).end("bytes"),
  );
  const path = await save(novitora.download(job("succeeded", { output_count: 1 }) as never), folder);
  expect(path).toBe(join(folder, "ab.pdf"));
  expect(await readFile(path, "utf8")).toBe("bytes");
});

it.each([
  ["another length", (r) => r.end("<html>Sign in</html>"), "not the result"],
  [
    "no length, and too little",
    (r) => {
      r.write("<html>");
      r.end("Sign in</html>");
    },
    "broke off",
  ],
  [
    "no length, and too much without an end",
    (r) => {
      r.write("x".repeat(6000));
    },
    "not the result",
  ],
] as [string, (response: ServerResponse) => void, string][])(
  "bytes that are not the result are not saved: %s",
  async (_, answer, message) => {
    let last: ServerResponse | undefined;
    const { novitora, url } = await setup((request, response) => {
      last = response;
      if (request.path === "/d/a.pdf") return answer(response);
      const outputs = [{ id: "file_1", name: "a.pdf", size: 5000, label: null }];
      json(response, 200, job("succeeded", { output_count: 1, outputs, download_url: `${url}/d/a.pdf` }));
    });
    await expect(save(novitora.download("job_1"), join(folder, "a.pdf"))).rejects.toThrow(message);
    expect(await readdir(folder)).toEqual([]);
    await vi.waitFor(() => expect(last?.closed).toBe(true), 20_000);
  },
);

it("saves under a name as long as a disk allows", async () => {
  const name = `${"ж".repeat(125)}.pdf`;
  const { novitora, url } = await setup((request, response) =>
    request.path === "/d"
      ? response.end("pdf")
      : json(response, 200, job("succeeded", { output_count: 1, download_url: `${url}/d` })),
  );
  await save(novitora.download("job_1"), join(folder, name));
  expect(await readdir(folder)).toEqual([name]);
});

it("a download that fails names its job or batch, so nobody pays for the work again, and shows no link", async () => {
  const { novitora, url } = await setup((request, response) => {
    if (request.path === "/v1/jobs/job_1") return json(response, 200, several);
    if (request.path === "/gone") return json(response, 410, failure("link_expired"));
    if (request.path.startsWith("/v1/")) return json(response, 500, failure("internal_error"));
    response.writeHead(200, { "content-length": "1000" }).write("x");
    return setTimeout(() => response.destroy(), 5);
  });
  const several = job("succeeded", { output_count: 2, download_url: `${url}/hidden` });
  const gone = { ...several, download_url: `${url}/gone` };
  const batch = { id: "batch_1", object: "batch", status: "finished", counts: {}, download_url: `${url}/hidden` };
  for (const [source, kind] of [
    [several, "job"],
    ["job_1", "job"],
    ["job_unread", "job"],
    ["batch_unread", "batch"],
    [gone, "job"],
    [batch, "batch"],
  ] as const) {
    const error = await save(novitora.download(source as never), `${folder}/`).then(null, (e) => e);
    expect(error).toBeInstanceOf(NovitoraError);
    expect(error[kind].id).toBe(typeof source === "string" ? source : `${kind}_1`);
    expect(inspect(error)).not.toContain("hidden");
  }
  await expect(novitora.wait("job_unread", { maxWait: 1 })).rejects.toMatchObject({ job: { id: "job_unread" } });
});

it("goes on with a job of which only the id is known, as an error may name it", async () => {
  const { novitora, url } = await setup((request, response) => {
    if (request.path === "/d") return response.end("pdf");
    if (request.path === "/v1/jobs/job_1")
      return json(response, 200, job("succeeded", { output_count: 1, download_url: `${url}/d` }));
    return json(response, 500, failure("internal_error"));
  });
  const unread = { id: "job_1" } as never;
  await save(novitora.download(unread), join(folder, "a.pdf"));
  expect(await readdir(folder)).toEqual(["a.pdf"]);
  expect((await novitora.wait(unread, { maxWait: 0 })).status).toBe("succeeded");
  for (const maxWait of [0, 1])
    await expect(novitora.batches.wait({ id: "batch_1" } as never, { maxWait })).rejects.toBeInstanceOf(APIError);
});

it("an answer without a body is not saved as an empty result", async () => {
  const { novitora } = await setup((_, response) => response.writeHead(204).end());
  const several = job("succeeded", { output_count: 2 }) as never;
  await expect(save(novitora.download(several), `${folder}/`)).rejects.toThrow("not the result");
  expect(await readdir(folder)).toEqual([]);
});

it("an answer that is not the result is closed, also for a program that reads the bytes itself", async () => {
  let last: ServerResponse | undefined;
  const { novitora, url } = await setup((_request, response) => {
    last = response;
    response.writeHead(200, { "content-type": "text/html" }).write("<html>and it never ends");
  });
  const several = job("succeeded", { output_count: 2, download_url: `${url}/d/a.zip` }) as never;
  await expect(novitora.download(several)).rejects.toThrow("web page");
  await vi.waitFor(() => expect(last?.closed).toBe(true), 5_000);
});

it.each([1, 2])("a web page is not saved as a ZIP, as answer %i", async (place) => {
  let asked = 0;
  const { novitora, url } = await setup((request, response) => {
    if (request.path !== "/d/a.zip")
      return json(response, 200, job("succeeded", { output_count: 2, download_url: `${url}/d/a.zip` }));
    if (++asked === place)
      return response.writeHead(200, { "content-type": "text/html" }).end("<html>Archives are blocked here</html>");
    response.writeHead(200).flushHeaders(); // and it breaks off before the first byte
    setTimeout(() => response.destroy(), 30);
  });
  await expect(save(novitora.download("job_1"), folder)).rejects.toThrow("web page");
  expect(await readdir(folder)).toEqual([]);
});

it("a ZIP of several files is not saved under the name of a single one", async () => {
  const named = { "content-disposition": 'attachment; filename="book.zip"' };
  const { novitora, url } = await setup((request, response) =>
    response
      .writeHead(200, { "content-type": "application/zip", ...(request.path === "/d" ? named : {}) })
      .end(zipOf(content)),
  );
  const several = job("succeeded", { output_count: 2, download_url: `${url}/d` });
  await expect(save(novitora.download(several as never), join(folder, "cover.jpg"))).rejects.toThrow("several files");
  expect(await readdir(folder)).toEqual([]);
  await save(novitora.download(several as never), join(folder, "all.ZIP"));
  await save(novitora.download(several as never), folder);
  await save(novitora.download({ ...several, download_url: `${url}/unnamed` } as never), folder);
  // A single file may have any name, also when it is a ZIP itself.
  await save(novitora.download(result(url) as never), join(folder, "book.cbz"));
  expect((await readdir(folder)).sort()).toEqual(["all.ZIP", "book.cbz", "book.zip", "result.zip"]);
});

it("a download that the caller stops says so, and leaves nothing", async () => {
  const stop = new AbortController();
  const { novitora, url } = await setup((request, response) => {
    if (request.path !== "/d/a.pdf")
      return json(response, 200, job("succeeded", { output_count: 1, download_url: `${url}/d/a.pdf` }));
    response.writeHead(200, { etag: '"1"' }).write("half");
    setTimeout(() => stop.abort(), 20);
  });
  const saved = save(novitora.download("job_1", { signal: stop.signal }), join(folder, "a.pdf"));
  await expect(saved).rejects.toBeInstanceOf(AbortError);
  expect(await readdir(folder)).toEqual([]);
});
