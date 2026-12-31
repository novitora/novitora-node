// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { contentDigest, hexOf, jsSha256, partsSha256, reprDigest } from "../src/checksum.js";
import { ConflictError, fromPath, Novitora, NovitoraError, type NovitoraEvent, save } from "../src/node.js";
import { type Answer, etagOf, failure, job, json, serve } from "./server.js";

const MB = 1024 * 1024;
let folder: string;
let close: (() => Promise<void>) | undefined;

beforeEach(async () => {
  const real = globalThis.setTimeout;
  vi.stubGlobal("setTimeout", ((run: () => void, ms = 0) =>
    real(run, ms > 500 && ms < 20_000 && ms !== 10_000 ? ms / 100 : ms)) as typeof setTimeout);
  folder = await mkdtemp(join(tmpdir(), "novitora-checksums-"));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await close?.();
  close = undefined;
  await rm(folder, { recursive: true, force: true });
});

const setup = async (answer: Answer, options: { retries?: boolean; onEvent?: (event: NovitoraEvent) => void } = {}) => {
  const server = await serve(answer);
  close = server.close;
  return { ...server, novitora: new Novitora({ apiKey: "nvt_live_eu_x", baseURL: server.url, ...options }) };
};

const sha = (bytes: Uint8Array): Uint8Array => new Uint8Array(createHash("sha256").update(bytes).digest());
const shaHex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

it("jsSha256 matches native SHA-256 across chunk boundaries and Repr-Digest parses multi-algorithm headers", () => {
  for (const size of [0, 1, 55, 56, 57, 63, 64, 65, 128, 1025]) {
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i++) bytes[i] = (i * 37 + 11) & 255;
    const hasher = jsSha256();
    for (let at = 0; at < size; at += 13) hasher.update(bytes.subarray(at, Math.min(size, at + 13)));
    expect(hexOf(hasher.digest())).toBe(shaHex(bytes));
  }
  const digest = sha(Buffer.from("hello"));
  const header = `md5=:XrY7u+Ae7tCTyyK7j1rNww==:, ${contentDigest(digest)};sf`;
  expect(reprDigest(header)).toBe(hexOf(digest));
  expect(reprDigest("sha-256=:not-valid:")).toBeNull();
  expect(reprDigest(null)).toBeNull();
});

it("every part PUT carries Content-Digest and retries a retryable 409 within the 3-try budget", async () => {
  const data = Buffer.alloc(21 * MB, 0x41);
  data[0] = 0x10;
  data[12 * MB] = 0x20;
  const part1 = data.subarray(0, 11 * MB);
  const part2 = data.subarray(11 * MB);
  const expectedParts = partsSha256([sha(part1), sha(part2)]);
  const filePath = join(folder, "big.bin");
  await writeFile(filePath, data);

  const seenDigests: { p1: string[]; p2: string[] } = { p1: [], p2: [] };
  let p2Calls = 0;
  const events: NovitoraEvent[] = [];
  const { novitora, url } = await setup(
    (req, res) => {
      if (req.method === "POST" && req.path === "/v1/files/start-upload") {
        return json(res, 201, {
          id: "file_big",
          name: "big.bin",
          size: data.length,
          status: "uploading",
          sha256: null,
          sha256_parts: null,
          upload: {
            headers: { "content-type": "application/octet-stream" },
            parts: [
              { offset: 0, size: part1.length, url: `${url}/up/p1`, received: false },
              { offset: part1.length, size: part2.length, url: `${url}/up/p2`, received: false },
            ],
          },
        });
      }
      if (req.method === "PUT" && req.path === "/up/p1") {
        seenDigests.p1.push(String(req.headers["content-digest"] ?? ""));
        return json(res, 200, {});
      }
      if (req.method === "PUT" && req.path === "/up/p2") {
        seenDigests.p2.push(String(req.headers["content-digest"] ?? ""));
        p2Calls++;
        if (p2Calls === 1) return json(res, 409, failure("file_not_uploaded", true));
        return json(res, 200, {});
      }
      if (req.method === "GET" && req.path === "/v1/files/file_big") {
        return json(res, 200, {
          id: "file_big",
          name: "big.bin",
          size: data.length,
          status: "ready",
          sha256: null,
          sha256_parts: expectedParts,
        });
      }
      return json(res, 500, failure("unexpected"));
    },
    { onEvent: (event) => events.push(event) },
  );

  const uploaded = await novitora.files.upload(fromPath(filePath));
  expect(uploaded.id).toBe("file_big");
  expect(seenDigests.p1).toEqual([contentDigest(sha(part1))]);
  expect(seenDigests.p2).toEqual([contentDigest(sha(part2)), contentDigest(sha(part2))]);
  if (process.env.NOVITORA_LOG !== "debug") {
    expect(events.some((event) => event.type === "retry" && event.reason === "damaged" && event.status === 409)).toBe(
      true,
    );
  }
});

it("a non-retryable 409 is not retried", async () => {
  let calls = 0;
  const { novitora } = await setup((_, res) => {
    calls++;
    return json(res, 409, failure("already_deleted", false));
  });
  await expect(novitora.files.upload(new Uint8Array([1, 2, 3]))).rejects.toBeInstanceOf(ConflictError);
  expect(calls).toBe(1);
});

it("swapped parts are caught before starting a job and re-uploaded with a fresh idempotency key", async () => {
  const data = Buffer.alloc(21 * MB, 0x33);
  data[0] = 0x01;
  data[11 * MB] = 0x02;
  const part1 = data.subarray(0, 11 * MB);
  const part2 = data.subarray(11 * MB);
  const goodParts = partsSha256([sha(part1), sha(part2)]);
  const swappedParts = partsSha256([sha(part2), sha(part1)]);
  const filePath = join(folder, "film.mov");
  await writeFile(filePath, data);

  const startKeys: string[] = [];
  let starts = 0;
  let toolStarts = 0;
  const { novitora, url } = await setup((req, res) => {
    if (req.method === "POST" && req.path === "/v1/files/start-upload") {
      starts++;
      startKeys.push(String(req.headers["idempotency-key"] ?? ""));
      return json(res, 201, {
        id: `file_${starts}`,
        name: "film.mov",
        size: data.length,
        status: "uploading",
        sha256: null,
        sha256_parts: null,
        upload: {
          headers: {},
          parts: [
            { offset: 0, size: part1.length, url: `${url}/up/${starts}/1`, received: false },
            { offset: part1.length, size: part2.length, url: `${url}/up/${starts}/2`, received: false },
          ],
        },
      });
    }
    if (req.method === "PUT" && req.path.startsWith("/up/")) return json(res, 200, {});
    if (req.method === "GET" && req.path === "/v1/files/file_1") {
      return json(res, 200, {
        id: "file_1",
        name: "film.mov",
        size: data.length,
        status: "ready",
        sha256: null,
        sha256_parts: swappedParts,
      });
    }
    if (req.method === "GET" && req.path === "/v1/files/file_2") {
      return json(res, 200, {
        id: "file_2",
        name: "film.mov",
        size: data.length,
        status: "ready",
        sha256: null,
        sha256_parts: goodParts,
      });
    }
    if (req.method === "POST" && req.path.startsWith("/v1/tools/convert")) {
      toolStarts++;
      expect(JSON.parse(String(req.body)).file).toBe("file_2");
      return json(res, 201, job("succeeded"));
    }
    return json(res, 500, failure("unexpected"));
  });

  const done = await novitora.run("convert", { file: fromPath(filePath), to: "mp4" });
  expect(done.status).toBe("succeeded");
  expect(starts).toBe(2);
  expect(toolStarts).toBe(1);
  expect(startKeys[0]).not.toBe(startKeys[1]);
});

it("a small upload whose returned sha256 mismatches re-uploads with a fresh key, and stops after 3 tries or with retries: false", async () => {
  const bytes = Buffer.from("small file content");
  const goodSha = shaHex(bytes);
  const badSha = "0".repeat(64);
  const keys: string[] = [];
  let calls = 0;

  const { novitora } = await setup((req, res) => {
    if (req.method === "POST" && req.path === "/v1/files") {
      calls++;
      keys.push(String(req.headers["idempotency-key"] ?? ""));
      return json(res, 201, {
        id: `file_${calls}`,
        name: "file",
        size: bytes.length,
        status: "ready",
        sha256: calls === 1 ? badSha : goodSha,
        sha256_parts: null,
      });
    }
    return json(res, 500, failure("unexpected"));
  });

  const uploaded = await novitora.files.upload(bytes);
  expect(uploaded.id).toBe("file_2");
  expect(calls).toBe(2);
  expect(keys[0]).not.toBe(keys[1]);

  let badCalls = 0;
  const alwaysBad = await setup((_, res) => {
    badCalls++;
    return json(res, 201, {
      id: `file_${badCalls}`,
      name: "file",
      size: bytes.length,
      status: "ready",
      sha256: badSha,
      sha256_parts: null,
    });
  });
  await expect(alwaysBad.novitora.files.upload(bytes)).rejects.toThrow("checksum");
  expect(badCalls).toBe(3);

  badCalls = 0;
  await expect(alwaysBad.novitora.files.upload(bytes, { retries: false })).rejects.toThrow("checksum");
  expect(badCalls).toBe(1);
});

it("save() restarts a damaged download from byte 0 using Repr-Digest and never saves bad bytes", async () => {
  const good = Buffer.from("exact result payload ".repeat(500));
  const damaged = Buffer.from(good);
  damaged[100] = (damaged[100] ?? 0) ^ 0xff;
  const digest = contentDigest(sha(good));
  let calls = 0;
  const events: NovitoraEvent[] = [];

  const { novitora, url } = await setup(
    (req, res) => {
      if (req.path === "/result.pdf") {
        calls++;
        res.writeHead(200, {
          "content-type": "application/pdf",
          "content-length": String(good.length),
          etag: etagOf(good),
          "repr-digest": `md5=:XrY7u+Ae7tCTyyK7j1rNww==:, ${digest}`,
        });
        res.end(calls === 1 ? damaged : good);
        return;
      }
      return json(res, 500, failure("unexpected"));
    },
    { onEvent: (event) => events.push(event) },
  );

  const done = job("succeeded", {
    output_count: 1,
    download_url: `${url}/result.pdf`,
    outputs: [{ id: "file_out", name: "result.pdf", size: good.length, label: null, sha256: null }],
  });
  const saved = await save(novitora.download(done as never), folder);
  expect(await readFile(saved)).toEqual(good);
  expect(calls).toBe(2);
  if (process.env.NOVITORA_LOG !== "debug") {
    expect(events.some((event) => event.type === "retry" && event.reason === "damaged")).toBe(true);
  }
});

it("save() and bytes() leave no target or temp file after 3 damaged downloads and attach job on error", async () => {
  const good = Buffer.from("good content ".repeat(100));
  const damaged = Buffer.from(good);
  damaged[10] = (damaged[10] ?? 0) ^ 0x01;
  let calls = 0;

  const { novitora, url } = await setup((req, res) => {
    if (req.path === "/result.pdf") {
      calls++;
      res.writeHead(200, {
        "content-type": "application/pdf",
        "content-length": String(damaged.length),
        etag: etagOf(good),
      });
      res.end(damaged);
      return;
    }
    return json(res, 500, failure("unexpected"));
  });

  const done = job("succeeded", {
    output_count: 1,
    download_url: `${url}/result.pdf`,
    outputs: [{ id: "file_out", name: "result.pdf", size: good.length, label: null, sha256: shaHex(good) }],
  });

  const saveError = await save(novitora.download(done as never), join(folder, "out.pdf")).then(null, (e) => e);
  expect(saveError).toBeInstanceOf(NovitoraError);
  expect(saveError.message).toContain("checksum");
  expect(saveError.job?.id).toBe("job_1");
  expect(calls).toBe(3);
  expect(await readdir(folder)).toEqual([]);

  calls = 0;
  const bytesError = await (await novitora.download(done as never)).bytes().then(null, (e) => e);
  expect(bytesError).toBeInstanceOf(NovitoraError);
  expect(bytesError.job?.id).toBe("job_1");
  expect(calls).toBe(3);
});

it("a resumed 206 download hashes all unpacked bytes across pieces and catches corruption", async () => {
  const good = Buffer.from("0123456789abcdef".repeat(200));
  const damagedSecondHalf = Buffer.from(good.subarray(1600));
  damagedSecondHalf[50] = (damagedSecondHalf[50] ?? 0) ^ 0x55;
  const tag = etagOf(good);
  let calls = 0;

  const { novitora, url } = await setup((req, res) => {
    if (req.path !== "/result.bin") return json(res, 500, failure("unexpected"));
    calls++;
    if (calls === 1) {
      res.writeHead(200, { "content-length": String(good.length), etag: tag });
      res.flushHeaders();
      res.write(good.subarray(0, 1600), () => setTimeout(() => res.destroy(), 20));
      return;
    }
    if (calls === 2) {
      res.writeHead(206, {
        "content-range": `bytes 1600-${good.length - 1}/${good.length}`,
        "content-length": String(damagedSecondHalf.length),
        etag: tag,
      });
      res.end(damagedSecondHalf);
      return;
    }
    res.writeHead(200, { "content-length": String(good.length), etag: tag });
    res.end(good);
  });

  const done = job("succeeded", {
    output_count: 1,
    download_url: `${url}/result.bin`,
    outputs: [{ id: "file_out", name: "result.bin", size: good.length, label: null, sha256: shaHex(good) }],
  });
  const got = await (await novitora.download(done as never)).bytes();
  expect(Buffer.from(got)).toEqual(good);
  expect(calls).toBe(3);
});

it("conflicting Repr-Digest fails at once and direct stream reading errors at EOF with job attached", async () => {
  const good = Buffer.from("hello world");
  const bad = Buffer.from("hello worlX");

  const conflict = await setup((req, res) => {
    if (req.path !== "/conflict.bin") return json(res, 500, failure("unexpected"));
    res.writeHead(200, { "content-length": String(good.length), "repr-digest": contentDigest(sha(bad)) });
    res.end(good);
  });
  const conflictJob = job("succeeded", {
    output_count: 1,
    download_url: `${conflict.url}/conflict.bin`,
    outputs: [{ id: "file_out", name: "conflict.bin", size: good.length, label: null, sha256: shaHex(good) }],
  });
  await expect(conflict.novitora.download(conflictJob as never)).rejects.toThrow("different checksum");
  expect(conflict.seen).toHaveLength(1);
  await conflict.close();

  const streaming = await setup((req, res) => {
    if (req.path !== "/stream.bin") return json(res, 500, failure("unexpected"));
    res.writeHead(200, { "content-length": String(bad.length) });
    res.end(bad);
  });
  const streamJob = job("succeeded", {
    output_count: 1,
    download_url: `${streaming.url}/stream.bin`,
    outputs: [{ id: "file_out", name: "stream.bin", size: good.length, label: null, sha256: shaHex(good) }],
  });
  const dl = await streaming.novitora.download(streamJob as never);
  const reader = dl.stream.getReader();
  const error = await (async () => {
    for (;;) {
      const { done } = await reader.read();
      if (done) return undefined;
    }
  })().then(null, (e) => e);
  expect(error).toBeInstanceOf(NovitoraError);
  expect(error.message).toContain("checksum");
  expect(error.job?.id).toBe("job_1");
});

it("uploads and downloads without checksum fields fall back to size comparison", async () => {
  const bytes = Buffer.from("legacy server payload");
  const { novitora, url } = await setup((req, res) => {
    if (req.path === "/legacy.bin") {
      res.writeHead(200, { "content-length": String(bytes.length) });
      res.end(bytes);
      return;
    }
    if (req.path === "/v1/files") {
      return json(res, 201, { id: "file_wrong_size", name: "file", size: 3, status: "ready", sha256: null });
    }
    return json(res, 500, failure("unexpected"));
  });
  const done = job("succeeded", {
    output_count: 1,
    download_url: `${url}/legacy.bin`,
    outputs: [{ id: "file_out", name: "legacy.bin", size: bytes.length, label: null }],
  });
  const got = await (await novitora.download(done as never)).bytes();
  expect(Buffer.from(got)).toEqual(bytes);
  await expect(novitora.files.upload(bytes, { retries: false })).rejects.toThrow("checksum");
});
