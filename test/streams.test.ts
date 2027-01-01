// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { inspect } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  AbortError,
  APITimeoutError,
  type ByteStream,
  fromStream,
  JobWarningError,
  type LazyFile,
  Novitora,
  NovitoraError,
  save,
} from "../src/node.js";
import { batch, failure, job, json, type Seen, serve, store } from "./server.js";

const MB = 1024 * 1024;
let folder: string;
let close: (() => Promise<void>) | undefined;
beforeEach(async () => {
  // Only the pauses between two tries get shorter.
  const real = globalThis.setTimeout;
  vi.stubGlobal("setTimeout", ((run: () => void, ms = 0) =>
    real(run, ms > 500 && ms < 6_000 ? ms / 100 : ms)) as typeof setTimeout);
  folder = await mkdtemp(join(tmpdir(), "novitora-test-"));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await close?.();
  close = undefined;
  await rm(folder, { recursive: true, force: true });
});
const client = (server: { url: string; close: () => Promise<void> }) => {
  close = server.close;
  return new Novitora({ apiKey: "nvt_live_eu_x", baseURL: server.url });
};
const bytes = (size: number): Buffer<ArrayBuffer> => {
  const all = Buffer.alloc(size);
  for (let i = 0; i + 4 <= size; i += 4096) all.writeUInt32LE(i, i);
  return all;
};
/** Pieces of an awkward size, so that no part begins where a piece does. They come in one and the same buffer. */
async function* pieces(all: Buffer, size = 700_001) {
  const same = Buffer.alloc(size);
  for (let i = 0; i < all.length; i += size) {
    const length = all.copy(same, 0, i, i + size);
    yield same.subarray(0, length);
  }
}
const isPart = ({ method }: Seen) => method === "PUT";

it.each<[string, (all: Buffer) => ByteStream]>([
  ["a generator", (all) => pieces(all)],
  [
    "a stream of Node.js",
    (all) =>
      Readable.from(
        (function* () {
          for (let i = 0; i < all.length; i += 65_536) yield all.subarray(i, i + 65_536);
        })(),
      ),
  ],
  ["a stream of the web", (all) => new Blob([new Uint8Array(all)]).stream()],
  ["the body of a Response", (all) => new Response(new Uint8Array(all)).body],
])("%s goes out in parts while it arrives, a few at a time", async (_, make) => {
  let now = 0;
  let most = 0;
  const server = await store(async (request) => {
    if (!isPart(request)) return false;
    most = Math.max(most, ++now);
    await new Promise((resolve) => setTimeout(resolve, 20));
    now--;
    return false;
  });
  const all = bytes(50 * MB + 7);
  const novitora = client(server);
  await novitora.run("convert", { file: fromStream(make(all), { name: "talk.mov", size: all.length }), to: "mp4" });
  expect(server.bytesOf("file_1").equals(all)).toBe(true);
  expect(JSON.parse(String(server.starts[0]?.body))).toEqual({ file: "file_1", to: "mp4" });
  expect(most).toBeGreaterThan(1);
  expect(most).toBeLessThanOrEqual(4);
});

it("a connection that breaks costs one part, an address that runs out is asked for again, and the job is paid once", async () => {
  const puts: string[] = [];
  let asked = 0;
  const server = await store((request, response) => {
    if (request.path === "/v1/files/start-upload") asked++;
    if (!isPart(request)) return false;
    const [, , round, , number] = request.path.split("/");
    puts.push(`${round}/${number}`);
    if (puts.length === 2) return response.destroy();
    // All addresses of the first round are over from here on.
    if (round === "1" && puts.length > 4) return json(response, 404, failure("not_found")) ?? true;
    return false;
  });
  const all = bytes(60 * MB);
  const novitora = client(server);
  const file = fromStream(pieces(all), { name: "talk.mov", size: all.length });
  await novitora.run("convert", { file, to: "mp4" });
  expect(server.bytesOf("file_1").equals(all)).toBe(true);
  expect(asked).toBe(2);
  // Eight parts, one that broke, and those that were on their way when the addresses ran out.
  expect(puts.length).toBeLessThanOrEqual(8 + 1 + 4);
  expect(server.jobs.size).toBe(1);
  expect(server.starts).toHaveLength(1);
});

it("a size that is wrong starts nothing, and the error names both numbers", async () => {
  const server = await store();
  const novitora = client(server);
  const all = bytes(30 * MB);
  for (const [size, words] of [
    [all.length + 5, `ended after ${all.length} bytes, but \`size\` says ${all.length + 5}`],
    [all.length - 5, `at least ${all.length} bytes, but \`size\` says ${all.length - 5}`],
    [10, "bytes, but `size` says 10"],
  ] as const) {
    const file = fromStream(pieces(all), { name: "talk.mov", size });
    await expect(novitora.run("convert", { file, to: "mp4" })).rejects.toThrow(words);
  }
  expect(server.starts).toHaveLength(0);
  // The last part never went, so no file is complete.
  for (const { id, size, part, parts } of server.files.values())
    expect(parts.size, id).toBeLessThan(Math.ceil(size / part));
});

it("without a size it is collected, up to a limit that the caller can set lower", async () => {
  const server = await store();
  const novitora = client(server);
  const small = bytes(3 * MB);
  await novitora.run("convert", { file: fromStream(pieces(small), { name: "a.mov" }), to: "mp4" });
  expect(server.files.size).toBe(0);
  expect(server.starts[0]?.body.includes(small)).toBe(true);
  const big = bytes(24 * MB);
  await novitora.run("convert", { file: fromStream(pieces(big), { name: "b.mov" }), to: "mp4" });
  expect(server.bytesOf("file_1").equals(big)).toBe(true);
  let read = 0;
  async function* endless() {
    for (;;) yield bytes(MB).fill(++read);
  }
  const file = fromStream(endless(), { name: "c.mov", maxInMemory: 5 * MB });
  await expect(novitora.run("convert", { file, to: "mp4" })).rejects.toThrow("Give `size`");
  expect(read).toBe(6);
  expect(server.starts).toHaveLength(2);
});

it("what was collected is let go as soon as it is sent", async () => {
  const server = await store();
  const novitora = client(server);
  // Whether the library still holds a file shows in `check()`: it fails as soon as its bytes are gone.
  const held: number[] = [];
  const files: LazyFile[] = [0, 1, 2, 3].map((place) =>
    fromStream(
      (async function* () {
        const before = files.slice(0, place) as unknown as { check(): Promise<void> }[];
        const there = await Promise.all(
          before.map((one) =>
            one.check().then(
              () => true,
              () => false,
            ),
          ),
        );
        held.push(there.filter(Boolean).length);
        yield Buffer.alloc(9 * MB);
      })(),
      { name: `${place}.pdf` },
    ),
  );
  await novitora.run("merge-pdf", { files });
  // The first three are read to see whether all of them fit into one request. From there on it is one at a time.
  expect(held[3]).toBe(0);
});

it("a result goes through a loop, and a loop that ends early lets go of it", async () => {
  const novitora = client(await store());
  const done = await novitora.run("convert", { file: new Blob(["a"]), to: "pdf" });
  const all: Uint8Array[] = [];
  for await (const piece of await novitora.download(done)) all.push(piece);
  expect(Buffer.concat(all).toString()).toBe("the result");
  const result = await novitora.download(done);
  for await (const _ of result) break;
  expect(result.stream.locked).toBe(true);
  await expect(result.text()).rejects.toThrow();
});

it("several streams of one job come in their order, and a batch takes them too", async () => {
  const server = await store((request, response) => {
    if (!request.path.startsWith("/v1/batches/")) return false;
    server.starts.push(request);
    return json(response, 201, { id: "batch_1", status: "finished", counts: {} }) ?? true;
  });
  const novitora = client(server);
  const all = [bytes(25 * MB), Buffer.from("small"), bytes(21 * MB).fill(1)];
  const files = () => all.map((one, i) => fromStream(pieces(one), { name: `${i}.pdf`, size: one.length }));
  await novitora.run("merge-pdf", { files: files() });
  await novitora.batches.run("compress-pdf", {
    files: [...files(), fromStream(pieces(Buffer.alloc(0)), { name: "e" })],
  });
  const [one, many] = server.starts.map((start) => JSON.parse(String(start.body)).files as string[]);
  for (const ids of [one, many]) {
    expect(server.bytesOf(ids?.[0] as string).equals(all[0] as Buffer)).toBe(true);
    expect(server.bytesOf(ids?.[1] as string).includes("small")).toBe(true);
    expect(server.bytesOf(ids?.[2] as string).equals(all[2] as Buffer)).toBe(true);
  }
  expect(many?.[3]).toMatch(/^data:/);
});

it("what is no stream, gives no bytes, was read already or breaks off is said in words", async () => {
  const server = await store();
  const novitora = client(server);
  const start = (file: ReturnType<typeof fromStream>) => novitora.start("convert", { file, to: "mp4" });
  expect(() => fromStream(undefined, { name: "a" })).toThrow("got no stream");
  expect(() => fromStream("a.mov" as never, { name: "a" })).toThrow("got no stream, but a string");
  expect(() => fromStream(new Uint8Array(3) as never, { name: "a" })).toThrow("takes a stream");
  expect(() => fromStream(Readable.from([]), {} as never)).toThrow("needs a `name`");
  expect(() => fromStream(Readable.from([]), { name: "a", size: Number.NaN })).toThrow("`size` is the whole number");
  expect(() => fromStream(Readable.from([]), { name: "a", length: 3 } as never)).toThrow("no option called length");
  await expect(start(fromStream(Readable.from(["text"]), { name: "a" }))).rejects.toThrow("gives text");
  const twice = fromStream(Readable.from([Buffer.from("once")]), { name: "a.mov" });
  await start(twice);
  await expect(start(twice)).rejects.toThrow("was read already");
  const locked = new Blob(["abc"]).stream();
  locked.getReader();
  await expect(start(fromStream(locked, { name: "a.mov" }))).rejects.toThrow("was read already");
  // It breaks while nobody reads it yet. Without somebody who hears that, the program would end.
  const broken = new PassThrough();
  const file = fromStream(broken, { name: "a.mov", size: 30 * MB });
  broken.destroy(new Error("the store hung up"));
  await new Promise((resolve) => setImmediate(resolve));
  const error = await start(file).catch((error) => error);
  expect(error).toBeInstanceOf(NovitoraError);
  expect(error.message).toContain("the store hung up");
  expect(server.starts).toHaveLength(1);
});

it.each(["signal", "maxTotal"])(
  "%s ends a call that waits for the next bytes of a stream, and lets go of it",
  async (by) => {
    const server = await store();
    const novitora = client(server);
    const silent = new PassThrough();
    silent.write(bytes(9 * MB));
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 300);
    const file = fromStream(silent, { name: "a.mov", size: 40 * MB });
    const began = performance.now();
    const options = by === "signal" ? { signal: stop.signal } : { maxTotal: 300 };
    const error = await novitora.run("convert", { file, to: "mp4" }, options).catch((error) => error);
    expect(error).toBeInstanceOf(by === "signal" ? AbortError : APITimeoutError);
    expect(error.idempotencyKey).toMatch(/^sdk-/);
    expect(performance.now() - began).toBeLessThan(1500);
    expect(silent.destroyed).toBe(true);
    expect(server.starts).toHaveLength(0);
  },
);

it.each(["the upload", "the start", "the wait", "the key", "the link of the result", "the bytes of the result"])(
  "with maxTotal the call ends in time when the server goes silent at %s",
  async (where) => {
    const server = await serve((request, response) => {
      const { path } = request;
      const isUpload = path === "/v1/files";
      const isStart = path.startsWith("/v1/tools/");
      if (isUpload && where !== "the upload") return json(response, 201, { id: "file_1" });
      if (isStart && where !== "the start") return json(response, 201, job("running"));
      if (path === "/v1/jobs/job_2" && where === "the bytes of the result")
        return json(
          response,
          200,
          job("succeeded", { id: "job_2", output_count: 1, download_url: `${server.url}/d/r` }),
        );
      if (path.startsWith("/d/")) response.writeHead(200, { "content-length": 10 }).write("half");
      // Nothing more ever comes.
    });
    close = server.close;
    const apiKey = where === "the key" ? () => new Promise<string>(() => {}) : "nvt_live_eu_x";
    const novitora = new Novitora({ apiKey, baseURL: server.url });
    const isResult = where.includes("result");
    const began = performance.now();
    const work = isResult
      ? save(novitora.download("job_2", { maxTotal: 400 }), join(folder, "r.pdf"))
      : novitora.run("merge-pdf", { files: ["file_0", new Blob(["a"])] }, { maxTotal: 400 });
    const error = await work.catch((error) => error);
    expect(error).toBeInstanceOf(APITimeoutError);
    expect(error.message).toContain("0.4 seconds of `maxTotal`");
    expect(performance.now() - began).toBeLessThan(1500);
    if (!isResult) expect(error.idempotencyKey).toMatch(/^sdk-/);
    expect(error.job?.id).toBe(isResult ? "job_2" : where === "the wait" ? "job_1" : undefined);
    expect(await readdir(folder)).toEqual([]);
  },
);

it("maxTotal of save counts for the fetching too, and a call in time is not touched by it", async () => {
  const server = await store();
  const novitora = client(server);
  const file = new Blob(["a"]);
  const done = await novitora.run("convert", { file, to: "pdf" }, { maxTotal: 60_000, maxWait: 50_000 });
  await save(novitora.download(done, { maxTotal: 60_000 }), join(folder, "a.pdf"), { maxTotal: 60_000 });
  const never = new Promise<never>(() => {});
  await expect(save(never, join(folder, "b.pdf"), { maxTotal: 100 })).rejects.toBeInstanceOf(APITimeoutError);
  await expect(novitora.jobs.get("job_1", {}, { maxTotal: 0 })).rejects.toThrow("maxTotal is a number");
  expect(await readdir(folder)).toEqual(["a.pdf"]);
});

it("thenDelete leaves nothing on the server: neither the job, nor what the library sent for it", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const server = await store();
  const novitora = client(server);
  const own = await novitora.files.upload(new Blob(["mine"]));
  const film = bytes(30 * MB);
  const stream = fromStream(pieces(film), { name: "a.pdf", size: film.length });
  const done = await novitora.run("merge-pdf", { files: [stream, own, new Blob(["b"])] });
  expect(server.files.size).toBe(3);
  await save(novitora.download(done), join(folder, "r.pdf"), { thenDelete: true });
  expect(await readFile(join(folder, "r.pdf"), "utf8")).toBe("the result");
  expect([...server.jobs]).toEqual([]);
  expect([...server.files.keys()]).toEqual([own.id]);
  expect(warn).not.toHaveBeenCalled();
});

it("a file that can only be read is replaced by one like it, and on Windows it stays, as the system wants it", async () => {
  const server = await store();
  const novitora = client(server);
  const done = await novitora.run("convert", { file: new Blob(["a"]), to: "pdf" });
  const target = join(folder, "r.pdf");
  await writeFile(target, "an older one", { mode: 0o444 });
  for (const thenDelete of [false, true]) {
    const saved = save(novitora.download(done), target, { thenDelete });
    if (process.platform === "win32") {
      await expect(saved).rejects.toThrow("permission denied");
      expect(server.jobs.size).toBe(1);
    } else {
      await saved;
      expect(server.jobs.size).toBe(thenDelete ? 0 : 1);
    }
    expect(await readFile(target, "utf8")).toBe(process.platform === "win32" ? "an older one" : "the result");
    expect((await stat(target)).mode & 0o222).toBe(0);
    expect(await readdir(folder)).toEqual(["r.pdf"]);
  }
});

it("thenDelete deletes nothing when the save failed, and says it when only the deleting did", async () => {
  let isBroken = true;
  const server = await store((request, response) => {
    if (request.path.startsWith("/d/") && isBroken) {
      response.writeHead(200, { "content-length": 10 }).write("half");
      return setTimeout(() => response.destroy(), 20);
    }
    return request.method === "DELETE" && (json(response, 403, failure("not_allowed")) ?? true);
  });
  const novitora = client(server);
  const done = await novitora.run("convert", { file: new Blob(["a"]), to: "pdf" });
  const target = join(folder, "r.pdf");
  await expect(save(novitora.download(done), target, { thenDelete: true })).rejects.toThrow("broke off");
  expect(server.seen.filter((one) => one.method === "DELETE")).toEqual([]);
  expect(await readdir(folder)).toEqual([]);
  isBroken = false;
  const error = await save(novitora.download(done), target, { thenDelete: true }).catch((error) => error);
  expect(error.message).toMatch(/is saved as .*r\.pdf, but .*job_1 is not deleted: about not_allowed/);
  expect(error.job.id).toBe("job_1");
  expect(await readFile(target, "utf8")).toBe("the result");
});

it("in a batch a part that is refused stops another one that waits for a new address", async () => {
  let asked = 0;
  const server = await serve((request, response) => {
    if (request.path === "/v1/files/start-upload") {
      if (asked++) return json(response, 429, failure("rate_limited", true), { "retry-after": "200" });
      const parts = [0, 1].map((number) => {
        return { number, offset: number * 11 * MB, size: 11 * MB, url: `${server.url}/part${number}`, received: false };
      });
      return json(response, 200, { id: "file_big", upload: { method: "PUT", headers: {}, parts, expires_at: "" } });
    }
    if (request.path === "/part1") return json(response, 404, failure("not_found"));
    return setTimeout(() => json(response, 413, failure("file_too_large")), 300);
  });
  const film = fromStream(new Blob([bytes(22 * MB)]).stream(), { name: "a.pdf", size: 22 * MB });
  const work = client(server).batches.start("convert", { files: [film], to: "pdf" });
  await expect(work).rejects.toThrow("file_too_large");
  expect(asked).toBe(2);
});

it.each([true, false])("thenDelete goes by the size that a repair on the way found: %s", async (isNamed) => {
  // A ZIP without files is only its last record, here with a remark of 100 bytes.
  const zip = Buffer.alloc(122, " ");
  zip.fill(0, 0, 22).write("PK\x05\x06", "latin1");
  zip.writeUInt16LE(100, 20);
  const server = await store((request, response) => {
    if (!request.path.startsWith("/d/")) return false;
    const headers = { "content-type": "application/zip", etag: '"1"' };
    if (request.headers.range)
      return response.writeHead(206, { ...headers, "content-range": "bytes 50-121/122" }).end(zip.subarray(50));
    response.useChunkedEncodingByDefault = false; // then nothing says that it was cut
    return response
      .writeHead(200, { ...headers, ...(isNamed ? { "content-length": 50 } : {}) })
      .end(zip.subarray(0, 50));
  });
  const novitora = client(server);
  const done = await novitora.run("convert", { file: new Blob(["a"]), to: "pdf" });
  const several = { ...done, outputs: [...done.outputs, { ...done.outputs[0], id: "file_x" }], output_count: 2 };
  const target = await save(novitora.download(several as never), join(folder, "a.zip"), { thenDelete: true });
  expect(zip.equals(await readFile(target))).toBe(true);
  expect([...server.jobs]).toEqual([]);
});

it("an error of a download has the job, so that nobody pays for it again", async () => {
  const empty = job("succeeded", { id: "job_empty", data: { note: "x" } });
  let isBroken = true;
  const server = await store((request, response) => {
    if (request.path === "/v1/jobs/job_empty") return json(response, 200, empty) ?? true;
    if (!request.path.startsWith("/d/") || !isBroken) return false;
    response.writeHead(200, { "content-length": 10 }).write("half");
    return setTimeout(() => response.destroy(), 20);
  });
  const novitora = client(server);
  const done = await novitora.run("convert", { file: new Blob(["a"]), to: "pdf" });
  await writeFile(join(folder, "folder"), "");
  const failing = async (work: Promise<unknown>, words: string) => {
    const error = (await work.catch((error: unknown) => error)) as NovitoraError;
    expect(error.message).toContain(words);
    expect(inspect(error)).not.toContain("/d/"); // the link opens without a key
    return error.job;
  };
  for (const source of [done, done.id]) {
    isBroken = true;
    const read = novitora.download(source).then((result) => result.bytes());
    expect(await failing(read, "broke off")).toEqual(done);
    expect(await failing(save(novitora.download(source), join(folder, "r.pdf")), "broke off")).toEqual(done);
    isBroken = false;
    const saved = save(novitora.download(source), join(folder, "folder", "r.pdf"));
    expect(await failing(saved, "cannot be saved as")).toEqual(done);
  }
  for (const source of [empty as never, "job_empty"])
    for (const options of [{}, { maxTotal: 5000 }])
      expect(await failing(novitora.download(source, options), "made no file")).toEqual(empty);
  expect(await failing(novitora.download(42 as never), "download() takes a job")).toBeUndefined();
});

it("a job with a file that was not saved stays, and one line says so", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const server = await store(undefined, [
    { name: "r.pdf", label: null },
    { name: "r.txt", label: "text" },
  ]);
  const novitora = client(server);
  const done = await novitora.run("ocr-pdf", { file: new Blob(["a"]) });
  const deleted = () => server.seen.filter((one) => one.method === "DELETE").map((one) => one.path);
  await save(novitora.download(done), join(folder, "r.pdf"), { thenDelete: true });
  expect(deleted()).toEqual(["/v1/files/file_1out0"]);
  expect(server.jobs.size).toBe(1);
  expect(warn).toHaveBeenCalledOnce();
  expect(warn.mock.calls[0]?.[0]).toContain("job_1 stays, because it has 1 more file");
  await save(
    novitora.download({ ...(done.outputs[1] as object), url: `${server.url}/d/r`, size: 10 } as never),
    folder,
    {
      thenDelete: true,
    },
  );
  expect(deleted().at(-1)).toBe("/v1/files/file_1out1");
  expect(server.jobs.size).toBe(1);
});

it("a file that several jobs of a batch take goes with the last of them", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const server = await store((request, response) => {
    if (!request.path.startsWith("/v1/batches/")) return false;
    return json(response, 201, { id: "batch_1", status: "finished", counts: {} }) ?? true;
  });
  const novitora = client(server);
  const film = new Blob(["film"]);
  await novitora.batches.run("convert", {
    jobs: [
      { file: film, to: "mp4" },
      { file: film, to: "mp3" },
    ],
  });
  expect(server.files.size).toBe(1);
  const one = (id: string) =>
    job("succeeded", {
      id,
      batch_id: "batch_1",
      input_count: 1,
      inputs: [{ id: "file_1" }],
      outputs: [{ id: `file_of${id}`, name: "r.mp4", label: null }],
      output_count: 1,
      download_url: `${server.url}/d/r`,
    }) as never;
  await save(novitora.download(one("job_a")), `${folder}/a.mp4`, { thenDelete: true });
  expect(server.files.size).toBe(1);
  await save(novitora.download(one("job_b")), `${folder}/b.mp4`, { thenDelete: true });
  expect(server.files.size).toBe(0);
});

it("thenDelete deletes nothing when a part of the result was read before", async () => {
  const server = await store();
  const novitora = client(server);
  const done = await novitora.run("convert", { file: new Blob(["a"]), to: "pdf" });
  const result = await novitora.download(done);
  const reader = result.stream.getReader();
  await reader.read();
  reader.releaseLock();
  const target = join(folder, "r.pdf");
  await expect(save(result, target, { thenDelete: true })).rejects.toThrow("0 of its 10 bytes");
  for (const wrong of ["yes", 1])
    await expect(save(novitora.download(done), target, { thenDelete: wrong as never })).rejects.toThrow("thenDelete");
  expect(server.seen.filter((one) => one.method === "DELETE")).toEqual([]);
  expect(await readdir(folder)).toEqual([]);
});

it("thenDelete asks for the files of a job that was not done yet when the caller got it", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const results = ["r.pdf", "r.txt"].map((name, i) => ({ name, label: i ? "text" : null }));
  const server = await store(undefined, results);
  const novitora = client(server);
  const done = await novitora.start("ocr-pdf", { file: new Blob(["a"]) });
  const early = { ...done, status: "running", outputs: [], output_count: 0 } as never;
  await save(novitora.download(early), join(folder, "r.pdf"), { thenDelete: true });
  expect(server.jobs.size).toBe(1);
});

it("a job of a batch that is saved twice gives its share of a file back once", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const server = await store((request, response) => {
    if (!request.path.startsWith("/v1/batches/")) return false;
    return json(response, 201, { id: "batch_1", status: "finished", counts: {} }) ?? true;
  });
  const novitora = client(server);
  const film = new Blob(["film"]);
  await novitora.batches.run("convert", { jobs: ["mp4", "mp3"].map((to) => ({ file: film, to })) });
  const one = job("succeeded", {
    id: "job_a",
    batch_id: "batch_1",
    inputs: [{ id: "file_1" }],
    outputs: [{ id: "file_o", name: "r.mp4", label: null }],
    output_count: 1,
    download_url: `${server.url}/d/r`,
  }) as never;
  const both = await Promise.all([novitora.download(one), novitora.download(one)]);
  for (const result of both) await save(result, `${folder}/a.mp4`, { thenDelete: true });
  expect(server.files.size).toBe(1);
});

it("a save that ran out of time knows the job, and asks for nothing more", async () => {
  let isSilent = true;
  const server = await store((request, response) => {
    if (!request.path.startsWith("/d/")) return false;
    if (isSilent) return true;
    response.writeHead(200, { "content-length": 10, etag: '"a"' }).write("half");
    return true;
  });
  const novitora = client(server);
  const done = await novitora.run("convert", { file: new Blob(["a"]), to: "pdf" });
  for (const silent of [true, false]) {
    isSilent = silent;
    for (const [source, calls] of [
      [done, 1],
      ["job_1", 2],
    ] as const) {
      const before = server.seen.length;
      const error = await save(novitora.download(source), folder, { maxTotal: 300 }).catch((error) => error);
      expect(error).toBeInstanceOf(APITimeoutError);
      expect(error.job?.id).toBe("job_1");
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(server.seen.length).toBe(before + calls);
    }
  }
});

it.each([11, 30])("one stream of %i MB in two places is sent once, and never again after that", async (megabytes) => {
  const server = await store();
  const novitora = client(server);
  const all = bytes(megabytes * MB);
  const film = fromStream(pieces(all), { name: "a.pdf", size: all.length });
  await novitora.run("merge-pdf", { files: [film, film] });
  expect([...server.files.keys()]).toEqual(["file_1"]);
  expect(server.bytesOf("file_1").includes(all)).toBe(true); // a small one stands in a form
  expect(JSON.parse(String(server.starts[0]?.body))).toEqual({ files: ["file_1", "file_1"] });
  const before = server.seen.length;
  await expect(novitora.files.upload(film)).rejects.toThrow("was read already");
  const other = fromStream(pieces(all), { name: "a.pdf", size: all.length });
  await novitora.files.upload(other);
  const after = server.seen.length;
  await expect(novitora.files.upload(other)).rejects.toThrow("was read already");
  expect(server.seen.length).toBe(after);
  expect(after).toBeGreaterThan(before);
});

it.each([8, 30])("a stream of %i MB that two calls take at once belongs to the first one", async (megabytes) => {
  const server = await store();
  const novitora = client(server);
  const all = bytes(megabytes * MB);
  const film = fromStream(pieces(all), { name: "a.pdf", size: all.length });
  const calls = [
    novitora.files.upload(film),
    novitora.files.upload(film),
    novitora.run("merge-pdf", { files: ["file_0", film] }),
    novitora.batches.start("convert", { files: [film], to: "pdf" }),
  ];
  const ends = await Promise.allSettled(calls);
  expect(ends.map(({ status }) => status)).toEqual(["fulfilled", "rejected", "rejected", "rejected"]);
  for (const end of ends.slice(1)) expect(String((end as PromiseRejectedResult).reason)).toContain("was read already");
  expect([...server.files.keys()]).toEqual(["file_1"]);
  expect(server.bytesOf("file_1").includes(all)).toBe(true);
  expect(server.starts).toEqual([]);
});

it.each([
  ["a batch", false],
  ["a run", false],
  ["a run", true],
] as const)(
  "in %s the files of a form are read one after the other (the first has a size: %s)",
  async (where, hasSize) => {
    const server = await store((request, response) => {
      if (!request.path.startsWith("/v1/batches/")) return false;
      json(response, 201, batch("finished"));
      return true;
    });
    let isRead = () => {};
    const first = new Promise<void>((resolve) => {
      isRead = resolve;
    });
    async function* one() {
      await new Promise((resolve) => setTimeout(resolve, 20));
      yield bytes(MB);
      yield bytes(MB);
      isRead();
    }
    async function* two() {
      await first; // as in a form, where the second file stands behind the first
      yield bytes(21 * MB);
    }
    const files = [
      fromStream(one(), hasSize ? { name: "a.mov", size: 2 * MB } : { name: "a.mov" }),
      fromStream(two(), hasSize ? { name: "b.mov" } : { name: "b.mov", size: 21 * MB }),
    ];
    const novitora = client(server);
    const options = { signal: AbortSignal.timeout(5000) };
    if (where === "a batch") await novitora.batches.start("convert", { files, to: "mp4" }, options);
    else await novitora.start("merge-pdf", { files }, options);
    expect([...server.files.values()].map(({ size }) => size > 20 * MB)).toEqual([false, true]);
  },
);

it("in a batch a size of 0 is looked at too", async () => {
  const server = await store();
  const file = fromStream(pieces(Buffer.from("x")), { name: "a.pdf", size: 0 });
  await expect(client(server).batches.start("convert", { files: [file], to: "pdf" })).rejects.toThrow(
    "at least 1 bytes",
  );
  expect(server.seen).toEqual([]);
});

it("failOnWarnings makes chosen warnings an error that has the job", async () => {
  const warnings = [
    { code: "font_replaced", message: "We used Montserrat." },
    { code: "new_one", message: "Something new." },
  ];
  const server = await store(undefined, undefined, { warnings });
  const novitora = client(server);
  const run = (failOnWarnings: never | boolean | string[]) =>
    novitora.run("convert", { file: new Blob(["a"]), to: "pdf" }, { failOnWarnings });
  for (const [chosen, codes] of [
    [true, ["font_replaced", "new_one"]],
    [["signature_broken", "font_replaced"], ["font_replaced"]],
  ] as const) {
    const error = await run(chosen as never).catch((error) => error);
    expect(error).toBeInstanceOf(JobWarningError);
    expect(error.warnings.map((one: { code: string }) => one.code)).toEqual(codes);
    expect(error.message).toContain("We used Montserrat. (font_replaced)");
    expect(inspect(error)).not.toContain("/d/");
    expect(await (await novitora.download(error.job)).text()).toBe("the result");
  }
  for (const chosen of [false, [], ["signature_broken"]]) expect((await run(chosen)).status).toBe("succeeded");
  const before = server.seen.length;
  await expect(run("font_replaced" as never)).rejects.toThrow("failOnWarnings is true, or a list");
  expect(server.seen).toHaveLength(before);
  await expect(
    novitora.batches.run("convert", { files: ["file_1"], to: "pdf" }, { failOnWarnings: true } as never),
  ).rejects.toThrow("no option called failOnWarnings");
});
